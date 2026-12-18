import { execFile } from 'node:child_process';
import { access, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { editorResourcesDirectory } from './lvgl';

export interface Toolchain {
  /** Where the toolchain was found, for the output log. */
  source: string;
  /** emsdk root, when the toolchain is a full SDK rather than a bare Emscripten install. */
  emsdk?: string;
  emscripten: string;
  toolchainFile: string;
  /** CMake generator for managed builds. */
  generator: string;
  /** Variables to add to every build command. */
  env: Record<string, string>;
}

export type MissingTool = 'cmake' | 'ninja' | 'python';

export class ToolchainError extends Error {
  constructor(message: string, readonly kind: 'emsdk' | 'tools', readonly missing: MissingTool[] = [], readonly searched: string[] = []) { super(message); }
}

interface Options {
  /** The lvglGo.emsdkPath setting. */
  explicit?: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Runs `<tool> --version`; resolves false when the tool cannot run. */
  probe?: (command: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
}

/** LVGL Pro installs its emsdk next to its resources and uses it for its own previews. */
export function editorEmsdkDirectory(platform = process.platform, home = os.homedir(), env = process.env): string {
  return path.join(path.dirname(editorResourcesDirectory(platform, home, env)), 'emsdk');
}

export function pathKey(env: NodeJS.ProcessEnv, platform = process.platform): string {
  return platform === 'win32' ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
}

const exists = (file: string) => access(file).then(() => true, () => false);
const toolchainFileIn = (emscripten: string) => path.join(emscripten, 'cmake', 'Modules', 'Platform', 'Emscripten.cmake');

/** The newest `<root>/<version>/<binary>` emsdk installed, such as python/3.13.3_64bit/python.exe. */
async function bundled(root: string, binary: string): Promise<string | undefined> {
  const versions = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const version of versions.filter(item => item.isDirectory()).map(item => item.name).sort().reverse()) {
    const file = path.join(root, version, binary);
    if (await exists(file)) return file;
  }
  return undefined;
}

async function onPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string | undefined> {
  const extensions = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const directory of (env[pathKey(env, platform)] ?? '').split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = path.join(directory, command + extension.toLowerCase());
      if (await exists(file)) return file;
    }
  }
  return undefined;
}

/** Accept an emsdk root, an Emscripten directory or a parent of either. */
async function inspect(directory: string, source: string, platform: NodeJS.Platform, home: string): Promise<Omit<Toolchain, 'generator'> | undefined> {
  if (directory === '~' || directory.startsWith('~/') || directory.startsWith('~\\')) directory = path.join(home, directory.slice(1));
  const root = path.resolve(directory);
  const emscripten = path.join(root, 'upstream', 'emscripten');
  if (await exists(toolchainFileIn(emscripten))) {
    const env: Record<string, string> = { EMSDK: root };
    const config = path.join(root, '.emscripten');
    if (await exists(config)) env.EM_CONFIG = config;
    const python = await bundled(path.join(root, 'python'), platform === 'win32' ? 'python.exe' : path.join('bin', 'python3'));
    const node = await bundled(path.join(root, 'node'), path.join('bin', platform === 'win32' ? 'node.exe' : 'node'));
    if (python) env.EMSDK_PYTHON = python;
    if (node) env.EMSDK_NODE = node;
    const paths = [root, emscripten, path.join(root, 'upstream', 'bin'), python && path.dirname(python), node && path.dirname(node)].filter((item): item is string => !!item);
    return { source, emsdk: root, emscripten, toolchainFile: toolchainFileIn(emscripten), env: { ...env, __paths: paths.join(path.delimiter) } };
  }
  if (await exists(toolchainFileIn(root))) {
    return { source, emscripten: root, toolchainFile: toolchainFileIn(root), env: { __paths: root } };
  }
  return undefined;
}

const defaultProbe = (command: string, env: NodeJS.ProcessEnv) => promisify(execFile)(command, ['--version'], { env, timeout: 15000, windowsHide: true }).then(() => true, () => false);

/**
 * Find Emscripten, preferring the emsdk LVGL Pro installed for its own previews:
 * LVGL Pro's prebuilt LVGL archives are compiled with that version.
 */
export async function findToolchain(options: Options = {}): Promise<Toolchain> {
  const platform = options.platform ?? process.platform, home = options.home ?? os.homedir(), env = options.env ?? process.env;
  const probe = options.probe ?? defaultProbe;
  const editor = editorEmsdkDirectory(platform, home, env);
  const candidates: [string | undefined, string][] = options.explicit
    ? [[options.explicit, 'lvglGo.emsdkPath setting']]
    : [[editor, 'LVGL Pro'], [env.EMSDK, 'EMSDK environment variable']];
  let found: Omit<Toolchain, 'generator'> | undefined;
  for (const [directory, source] of candidates) {
    if (directory && (found = await inspect(directory, source, platform, home))) break;
  }
  if (!found && !options.explicit) {
    const emcc = await onPath('emcc', env, platform);
    if (emcc) found = await inspect(path.dirname(await realpath(emcc).catch(() => emcc)), 'emcc on PATH', platform, home);
  }
  if (!found) {
    const searched = options.explicit ? [options.explicit] : [editor, ...(env.EMSDK ? [env.EMSDK] : []), 'emcc on PATH'];
    throw new ToolchainError(options.explicit
      ? `No Emscripten SDK at ${options.explicit} (the lvglGo.emsdkPath setting). Choose the emsdk folder, the one containing upstream/emscripten.`
      : `Emscripten was not found. LVGL Go uses the Emscripten SDK that LVGL Pro installs in ${editor}. Build the project once in LVGL Pro so it installs Emscripten, or choose an existing emsdk folder.`,
    'emsdk', [], searched);
  }

  const key = pathKey(env, platform);
  const { __paths, ...variables } = found.env;
  const buildEnv: Record<string, string> = { ...variables, [key]: [__paths, env[key]].filter(Boolean).join(path.delimiter) };
  const child = { ...env, ...buildEnv };
  const [cmake, ninja, make, python] = await Promise.all([
    probe('cmake', child), probe('ninja', child),
    platform === 'win32' ? Promise.resolve(false) : probe('make', child),
    buildEnv.EMSDK_PYTHON ? Promise.resolve(true) : probe(platform === 'win32' ? 'python' : 'python3', child)
  ]);
  const missing: MissingTool[] = [];
  if (!cmake) missing.push('cmake');
  // LVGL Pro itself builds with Ninja. Make works too on POSIX; Windows has none.
  if (!ninja && !make) missing.push('ninja');
  if (!python) missing.push('python');
  if (missing.length) {
    throw new ToolchainError(`LVGL Go found Emscripten (${found.source}) but needs ${listTools(missing)} on PATH to build the preview. Install ${missing.length > 1 ? 'them' : 'it'}, then restart the editor so it sees the new PATH.`, 'tools', missing);
  }
  return { ...found, env: buildEnv, generator: ninja ? 'Ninja' : 'Unix Makefiles' };
}

export function listTools(missing: MissingTool[]): string {
  const names = missing.map(tool => ({ cmake: 'CMake', ninja: 'Ninja', python: 'Python 3' })[tool]);
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
}

/** A one-line install command for the missing tools, for the user to copy. */
export function installCommand(missing: MissingTool[], platform = process.platform): string {
  if (platform === 'win32') {
    const ids = { cmake: 'Kitware.CMake', ninja: 'Ninja-build.Ninja', python: 'Python.Python.3.13' };
    return missing.map(tool => `winget install -e --id ${ids[tool]}`).join('; ');
  }
  if (platform === 'darwin') return 'brew install ' + missing.map(tool => ({ cmake: 'cmake', ninja: 'ninja', python: 'python' })[tool]).join(' ');
  return 'sudo apt install ' + missing.map(tool => ({ cmake: 'cmake', ninja: 'ninja-build', python: 'python3' })[tool]).join(' ');
}

const cacheValue = (cache: string, name: string) => cache.match(new RegExp(`^${name}:[A-Z]+=(.*)$`, 'm'))?.[1]?.trim();

/**
 * CMake refuses to reuse a build directory configured with another generator,
 * as earlier releases did through emcmake, or with another Emscripten.
 * Start such a directory over: one full rebuild, then incremental again.
 */
export async function resetStaleBuild(buildDir: string, toolchain: Pick<Toolchain, 'generator' | 'toolchainFile'>, platform = process.platform): Promise<boolean> {
  const cache = await readFile(path.join(buildDir, 'CMakeCache.txt'), 'utf8').catch(() => undefined);
  if (cache === undefined) return false;
  const same = (a = '', b = '') => {
    const normalize = (value: string) => { const resolved = path.resolve(value.replace(/\//g, path.sep)); return platform === 'win32' ? resolved.toLowerCase() : resolved; };
    return !!a && normalize(a) === normalize(b);
  };
  if (cacheValue(cache, 'CMAKE_GENERATOR') === toolchain.generator && same(cacheValue(cache, 'CMAKE_TOOLCHAIN_FILE'), toolchain.toolchainFile)) return false;
  await rm(buildDir, { recursive: true, force: true });
  return true;
}
