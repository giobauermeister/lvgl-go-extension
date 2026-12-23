import { access, mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config';
import { resolveLvglLibrary } from './lvgl';
import { validateAssets } from './assets';
import { prepareOverlays, readDisplayTargets } from './overlays';
import { resetStaleBuild } from './toolchain';

export async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

/** Locate the project owning an open XML/C file, including files outside a workspace root. */
export async function nearestProject(fileOrDirectory: string): Promise<string | undefined> {
  let directory = fileOrDirectory;
  for (;;) {
    if (await exists(path.join(directory, 'project.xml'))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

export interface ProjectInfo {
  directory: string;
  name: string;
  lvglVersion: string;
  width: number;
  height: number;
  initialScreen?: string;
  screens: string[];
  permanentScreens: string[];
  /** Display targets the export can select with `<name>_set_target()`, in project.xml order. */
  targets: { name: string; width: number; height: number; macro: string }[];
  /** Generated code checks a specific target, so a target's sizes and assets differ. */
  targetSpecific: boolean;
}

export async function inspectProject(directory: string): Promise<ProjectInfo> {
  const xml = await readFile(path.join(directory, 'project.xml'), 'utf8');
  const project = xml.match(/<project\b[^>]*>/)?.[0] ?? '';
  const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`))?.[1];
  let name = (attribute(project, 'name') ?? path.basename(directory)).replace(/[^A-Za-z0-9_]/g, '_');
  if (!await exists(path.join(directory, `${name}_gen.c`))) {
    const candidates = (await readdir(directory)).filter(file => file.endsWith('_gen.c'));
    if (candidates.length === 1) name = candidates[0].slice(0, -6);
  }
  for (const file of ['CMakeLists.txt', 'file_list_gen.cmake', `${name}.h`, `${name}_gen.c`]) {
    if (!await exists(path.join(directory, file))) throw new Error(`Generate C in LVGL Pro first: ${file} is missing from ${directory}.`);
  }
  if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error('The exported UI prefix is not a valid C identifier.');
  const display = xml.match(/<display\b[^>]*>/)?.[0] ?? '';
  const generated = await readFile(path.join(directory, `${name}_gen.c`), 'utf8');
  // Editor exports allocate permanent screens as globals before their create calls.
  // Use the first as a fallback only if custom UI init leaves LVGL's default screen active.
  const permanentScreens = [...new Set([...generated.matchAll(/\b([A-Za-z_]\w*)\s*=\s*lv_obj_create\s*\(\s*NULL\s*\)/g)].map(match => match[1]))];
  const initialScreen = permanentScreens[0];
  // Only inspect exported screen translation units listed by the project.
  // Constructors for components/widgets require a parent and are not screens.
  const sources = await readFile(path.join(directory, 'file_list_gen.cmake'), 'utf8');
  const screenFiles = [...new Set([...sources.matchAll(/\$\{CMAKE_CURRENT_LIST_DIR\}\/([^\s;"()]+_gen\.c)/g)]
    .map(match => match[1]).filter(file => file.startsWith('screens/') && !file.split('/').includes('..')))];
  const screens = (await Promise.all(screenFiles.map(async file => {
    const source = await readFile(path.join(directory, file), 'utf8');
    const constructor = path.basename(file, '_gen.c') + '_create';
    if (!/^[A-Za-z_]\w*$/.test(constructor)) return undefined;
    return new RegExp(`\\blv_obj_t\\s*\\*\\s*${constructor}\\s*\\(\\s*(?:void\\s*)?\\)`).test(source)
      && /\blv_obj_create\s*\(\s*NULL\s*\)/.test(source) ? constructor : undefined;
  }))).filter((name): name is string => !!name).sort();
  const { targets, targetSpecific } = await inspectTargets(directory, name, xml, sources);
  return {
    directory, name, lvglVersion: (attribute(project, 'lvgl_version') ?? '9.5.0').replace(/^v/, ''),
    width: Number(attribute(display, 'width')) || 800,
    height: Number(attribute(display, 'height')) || 480,
    initialScreen, screens, permanentScreens, targets, targetSpecific
  };
}

/** Map project.xml's targets to the target macros of the generated header. Exports
 * from Editor versions without `<name>_set_target()` have none to select. */
async function inspectTargets(directory: string, name: string, xml: string, sources: string): Promise<Pick<ProjectInfo, 'targets' | 'targetSpecific'>> {
  const none = { targets: [], targetSpecific: false };
  const header = await readFile(path.join(directory, `${name}_gen.h`), 'utf8').catch(() => '');
  if (!new RegExp(`\\bvoid\\s+${name}_set_target\\s*\\(\\s*uint32_t\\b`).test(header)) return none;
  const prefix = name.toUpperCase() + '_TARGET_';
  const macros = [...header.matchAll(new RegExp(`^#define\\s+(${prefix}\\w+)\\s+\\(\\s*1\\s*<<\\s*\\d+\\s*\\)`, 'gm'))].map(match => match[1]);
  let declared;
  try { declared = readDisplayTargets(xml); } catch { return none; }
  const named = declared.map(target => macros.find(macro => macro === prefix + target.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')));
  // The generator numbers the targets in project.xml order; use that if a name maps differently.
  const chosen = named.every(Boolean) ? named as string[] : macros.length === declared.length ? macros : undefined;
  if (!chosen || !declared.length) return none;
  const targets = declared.map((target, index) => ({ name: target.name, width: target.width, height: target.height, macro: chosen[index] }));
  // Blocks with if_target compile to <name>_check_target(<one target>); without any,
  // every check names <NAME>_TARGET_ALL and all targets share the same UI.
  const files = [`${name}_gen.h`, ...new Set([...sources.matchAll(/\$\{CMAKE_CURRENT_LIST_DIR\}\/([^\s;"()]+_gen\.c)/g)]
    .map(match => match[1]).filter(file => !file.split('/').includes('..')))];
  const check = new RegExp(`\\b${name}_check_target\\s*\\(\\s*(?!${prefix}ALL\\b)${prefix}\\w+\\s*\\)`);
  let targetSpecific = false;
  for (const file of files) {
    if (check.test(await readFile(path.join(directory, file), 'utf8').catch(() => ''))) { targetSpecific = true; break; }
  }
  return { targets, targetSpecific };
}

async function writeTargetRegistry(project: ProjectInfo, file: string): Promise<void> {
  const content = [
    '/* LVGL Go target registry: project.xml targets and their generated macros. */',
    `#define LVGL_GO_SET_TARGET ${project.name}_set_target`,
    'static const lvgl_go_target_t lvgl_go_targets[] = {',
    ...project.targets.map(target => `    { ${JSON.stringify(target.name)}, ${target.width}, ${target.height}, ${target.macro} },`),
    '};',
    `static const int lvgl_go_target_count = ${project.targets.length};`,
    `static const char lvgl_go_target_names[] = ${JSON.stringify(JSON.stringify(project.targets.map(target => target.name)))};`,
    ''
  ].join('\n');
  await mkdir(path.dirname(file), { recursive: true });
  if (await readFile(file, 'utf8').catch(() => '') !== content) await writeFile(file, content);
}

async function writeScreenRegistry(project: ProjectInfo, file: string): Promise<void> {
  const entries = [
    ...project.permanentScreens.map(name => ({ name, create: '', global: name })),
    ...project.screens.map(create => ({ name: create.replace(/_create$/, ''), create, global: '' }))
  ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const labels = entries.map(entry => entry.name);
  const content = [
    '/* LVGL Go build registry. Project exports remain unchanged. */',
    ...entries.map(entry => entry.create ? `extern lv_obj_t * ${entry.create}(void);` : `extern lv_obj_t * ${entry.global};`),
    'static lvgl_go_screen_entry_t lvgl_go_screen_entries[] = {',
    ...(entries.length ? entries.map(entry => `    { ${entry.create || 'NULL'}, ${entry.global ? '&' + entry.global : 'NULL'}, NULL },`) : ['    { NULL, NULL, NULL },']),
    '};',
    `static const int lvgl_go_screen_count = ${entries.length};`,
    `static const char lvgl_go_screen_labels[] = ${JSON.stringify(JSON.stringify(labels))};`,
    ...project.screens.flatMap(create => [
      `extern lv_obj_t * __real_${create}(void);`,
      `lv_obj_t * __wrap_${create}(void) {`,
      `    lv_obj_t * screen = __real_${create}();`,
      `    lvgl_go_observe_screen(screen, ${create});`,
      '    return screen;',
      '}'
    ]), ''
  ].join('\n');
  await mkdir(path.dirname(file), { recursive: true });
  if (await readFile(file, 'utf8').catch(() => '') !== content) await writeFile(file, content);
}

/**
 * Re-dates files whose modification time is in the future to now, and returns
 * how many it changed. A VSIX is a ZIP, which stores local times without a time
 * zone: a package built in UTC unpacks hours ahead west of UTC. CMake's inputs
 * would then stay newer than the build.ninja it writes, and Ninja would keep
 * regenerating it until it gives up ("still dirty after 100 tries").
 */
export async function settleFutureTimes(directories: string[], now = Date.now()): Promise<number> {
  let changed = 0;
  async function visit(directory: string): Promise<void> {
    const items = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) { await visit(file); continue; }
      if (!item.isFile()) continue;
      const info = await stat(file);
      if (info.mtimeMs <= now + 1000) continue;
      await utimes(file, info.atime, new Date(now));
      changed++;
    }
  }
  for (const directory of directories) await visit(directory);
  return changed;
}

export async function prepareManagedBuild(config: Config, log: (line: string) => void = () => {}): Promise<void> {
  if (!config.managedBuild) return;
  if (config.runtime.assetsDir) await validateAssets(config.runtime.assetsDir);
  const project = await inspectProject(config.projectDir);
  const values: Record<string, string> = {
    UI_NAME: project.name,
    UI_WIDTH: String(config.runtime.width ?? project.width),
    UI_HEIGHT: String(config.runtime.height ?? project.height),
    LVGL_VERSION: `v${project.lvglVersion}`,
    UI_INITIAL_SCREEN: config.runtime.initialScreen ?? project.initialScreen ?? '',
    UI_SCREEN_CONSTRUCTORS: project.screens.join(';'),
    UI_START_SCREEN: config.runtime.startScreen ?? (!project.initialScreen && project.screens.length === 1 ? project.screens[0] : '')
  };
  if (values.UI_START_SCREEN && !project.screens.includes(values.UI_START_SCREEN)) throw new Error('runtime.startScreen must name an exported screen constructor: ' + project.screens.join(', '));
  if (!config.runtime.lvglSourceDir) {
    if (config.runtime.defaults) throw new Error('runtime.defaults requires runtime.lvglSourceDir; precompiled LVGL uses its supplied lv_conf.h.');
    values.LVGL_LIBRARY_DIR = await resolveLvglLibrary(project.lvglVersion, config.runtime.lvglLibraryDir);
    // Clear a cached source override when switching to the precompiled library.
    values.LVGL_SOURCE_DIR = '';
  } else {
    values.LVGL_LIBRARY_DIR = '';
  }
  if (values.UI_INITIAL_SCREEN && !/^[A-Za-z_]\w*$/.test(values.UI_INITIAL_SCREEN)) throw new Error('runtime.initialScreen must be a generated screen variable name.');
  const configure = config.build[0].args;
  const buildDir = configure[configure.indexOf('-B') + 1];
  // The runtime's CMakeLists.txt and the media files it copies are CMake inputs.
  const sourceDir = configure.includes('-S') ? configure[configure.indexOf('-S') + 1] : undefined;
  if (sourceDir) try {
    const settled = await settleFutureTimes([sourceDir, path.join(sourceDir, '..', 'media')]);
    if (settled) log(`Re-dated ${settled} extension files whose time was in the future, so CMake does not regenerate forever.`);
  } catch (error) {
    log(`Could not re-date extension files dated in the future (${(error as Error).message}); if Ninja reports "still dirty", reinstall the extension or wait until that time has passed.`);
  }
  if (config.toolchain && await resetStaleBuild(buildDir, config.toolchain)) {
    log('Rebuilding from scratch: the build folder was configured with another generator or Emscripten.');
  }
  if (config.toolchain) {
    values.CMAKE_TOOLCHAIN_FILE = config.toolchain.toolchainFile.replace(/\\/g, '/');
  }
  const registry = path.join(buildDir, 'lvgl_go_screens.h');
  await writeScreenRegistry(project, registry);
  values.UI_SCREEN_REGISTRY = registry.replace(/\\/g, '/');
  // Select the displayed target before UI init, as firmware does. Without it every
  // target is selected and the first target's sizes and assets win on all displays.
  values.UI_TARGET_REGISTRY = '';
  if (project.targets.length && config.runtime.width === undefined && config.runtime.height === undefined) {
    const targets = path.join(buildDir, 'lvgl_go_targets.h');
    await writeTargetRegistry(project, targets);
    values.UI_TARGET_REGISTRY = targets.replace(/\\/g, '/');
  }
  const args = config.build[0].args.filter(arg => !arg.startsWith('-G') && !Object.keys(values).some(key => arg.startsWith(`-D${key}=`)));
  config.build[0].args = [...args, ...(config.toolchain ? ['-G' + config.toolchain.generator] : []), ...Object.entries(values).map(([key, value]) => `-D${key}=${value}`)];
  await prepareOverlays(config.projectDir, config.outputDir, config.entry, { width: Number(values.UI_WIDTH), height: Number(values.UI_HEIGHT) },
    { restart: !!values.UI_TARGET_REGISTRY && project.targetSpecific && project.targets.length > 1 });
}
