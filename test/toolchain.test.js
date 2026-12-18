const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm, readFile, access } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { findToolchain, editorEmsdkDirectory, installCommand, resetStaleBuild, ToolchainError } = require('../dist/toolchain');
const { escapeBatchArgument, resolveWindowsCommand, windowsInvocation } = require('../dist/spawn');

async function emsdk(root, { python = false } = {}) {
  const emscripten = path.join(root, 'upstream', 'emscripten');
  await mkdir(path.join(emscripten, 'cmake', 'Modules', 'Platform'), { recursive: true });
  await writeFile(path.join(emscripten, 'cmake', 'Modules', 'Platform', 'Emscripten.cmake'), '');
  await writeFile(path.join(root, '.emscripten'), '');
  await mkdir(path.join(root, 'node', '24.19.0_64bit', 'bin'), { recursive: true });
  await writeFile(path.join(root, 'node', '24.19.0_64bit', 'bin', 'node'), '');
  if (python) {
    await mkdir(path.join(root, 'python', '3.13.3_64bit', 'bin'), { recursive: true });
    await writeFile(path.join(root, 'python', '3.13.3_64bit', 'bin', 'python3'), '');
  }
  return root;
}

const all = async () => true;

test('the emsdk LVGL Pro installs is preferred and set up like LVGL Pro does', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-toolchain-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const editor = await emsdk(path.join(home, '.config', 'lvgl-editor', 'emsdk'));
  const other = await emsdk(path.join(home, 'other-emsdk'));
  assert.equal(editorEmsdkDirectory('linux', home, {}), editor);
  assert.equal(editorEmsdkDirectory('win32', 'C:\\Users\\me', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }), path.join('C:\\Users\\me\\AppData\\Roaming', 'lvgl-editor', 'emsdk'));
  const probed = [];
  const toolchain = await findToolchain({ platform: 'linux', home, env: { PATH: '/usr/bin', EMSDK: other }, probe: async (command, env) => { probed.push(command); assert(env.PATH.startsWith(editor)); return true; } });
  assert.equal(toolchain.source, 'LVGL Pro');
  assert.equal(toolchain.emsdk, editor);
  assert.equal(toolchain.generator, 'Ninja');
  assert.equal(toolchain.toolchainFile, path.join(editor, 'upstream', 'emscripten', 'cmake', 'Modules', 'Platform', 'Emscripten.cmake'));
  assert.equal(toolchain.env.EMSDK, editor);
  assert.equal(toolchain.env.EM_CONFIG, path.join(editor, '.emscripten'));
  assert.equal(toolchain.env.EMSDK_NODE, path.join(editor, 'node', '24.19.0_64bit', 'bin', 'node'));
  assert.deepEqual(toolchain.env.PATH.split(path.delimiter), [editor, path.join(editor, 'upstream', 'emscripten'), path.join(editor, 'upstream', 'bin'), path.join(editor, 'node', '24.19.0_64bit', 'bin'), '/usr/bin']);
  assert(!('__paths' in toolchain.env));
  assert(probed.includes('python3'));

  // The setting wins, and a wrong setting is reported rather than silently replaced.
  assert.equal((await findToolchain({ explicit: other, platform: 'linux', home, env: {}, probe: all })).source, 'lvglGo.emsdkPath setting');
  assert.equal((await findToolchain({ explicit: '~/other-emsdk', platform: 'linux', home, env: {}, probe: all })).emsdk, other);
  await assert.rejects(findToolchain({ explicit: path.join(home, 'missing'), platform: 'linux', home, env: {}, probe: all }), error => error instanceof ToolchainError && error.kind === 'emsdk' && /lvglGo.emsdkPath/.test(error.message));
});

test('EMSDK and emcc on PATH are fallbacks, and a missing Emscripten names where LVGL Pro installs it', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-toolchain-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fromEnv = await emsdk(path.join(home, 'env-emsdk'), { python: true });
  const probed = [];
  const env = await findToolchain({ platform: 'linux', home, env: { EMSDK: fromEnv }, probe: async command => { probed.push(command); return true; } });
  assert.equal(env.source, 'EMSDK environment variable');
  assert.equal(env.env.EMSDK_PYTHON, path.join(fromEnv, 'python', '3.13.3_64bit', 'bin', 'python3'));
  assert(!probed.includes('python3'));

  // A distribution package: emcc on PATH inside a bare Emscripten directory.
  const bare = path.join(home, 'usr', 'share', 'emscripten');
  await mkdir(path.join(bare, 'cmake', 'Modules', 'Platform'), { recursive: true });
  await writeFile(path.join(bare, 'cmake', 'Modules', 'Platform', 'Emscripten.cmake'), '');
  await writeFile(path.join(bare, 'emcc'), '');
  const onPath = await findToolchain({ platform: 'linux', home, env: { PATH: bare }, probe: all });
  assert.equal(onPath.source, 'emcc on PATH');
  assert.equal(onPath.emsdk, undefined);
  assert.equal(onPath.emscripten, bare);

  await assert.rejects(findToolchain({ platform: 'linux', home, env: { PATH: '/nowhere' }, probe: all }), error => error instanceof ToolchainError
    && error.kind === 'emsdk' && error.message.includes(path.join(home, '.config', 'lvgl-editor', 'emsdk')) && /Build the project once in LVGL Pro/.test(error.message));
});

test('missing build tools are listed with an install command for the platform', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-toolchain-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await emsdk(path.join(home, '.config', 'lvgl-editor', 'emsdk'));
  const without = (...missing) => async command => !missing.includes(command);
  // Make is enough on POSIX, but not on Windows.
  assert.equal((await findToolchain({ platform: 'linux', home, env: {}, probe: without('ninja') })).generator, 'Unix Makefiles');
  await assert.rejects(findToolchain({ platform: 'linux', home, env: {}, probe: without('ninja', 'make', 'cmake', 'python3') }), error => {
    assert(error instanceof ToolchainError); assert.equal(error.kind, 'tools');
    assert.deepEqual(error.missing, ['cmake', 'ninja', 'python']);
    assert.match(error.message, /CMake, Ninja and Python 3 on PATH/);
    return true;
  });
  await assert.rejects(findToolchain({ platform: 'win32', home, env: { APPDATA: path.join(home, '.config') }, probe: without('ninja') }), error => error.missing.join() === 'ninja');
  assert.equal(installCommand(['cmake', 'ninja'], 'win32'), 'winget install -e --id Kitware.CMake; winget install -e --id Ninja-build.Ninja');
  assert.equal(installCommand(['ninja', 'python'], 'linux'), 'sudo apt install ninja-build python3');
  assert.equal(installCommand(['cmake'], 'darwin'), 'brew install cmake');
});

test('a build folder configured through emcmake or another Emscripten starts over', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-toolchain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const toolchain = { generator: 'Ninja', toolchainFile: '/emsdk/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake' };
  const build = path.join(dir, 'build');
  assert.equal(await resetStaleBuild(build, toolchain), false);
  const cache = (generator, file) => mkdir(build, { recursive: true }).then(() => writeFile(path.join(build, 'CMakeCache.txt'), `CMAKE_GENERATOR:INTERNAL=${generator}\nCMAKE_TOOLCHAIN_FILE:FILEPATH=${file}\n`));
  await cache('Ninja', toolchain.toolchainFile);
  assert.equal(await resetStaleBuild(build, toolchain), false);
  await cache('Unix Makefiles', toolchain.toolchainFile);
  assert.equal(await resetStaleBuild(build, toolchain), true);
  await assert.rejects(access(build));
  await cache('Ninja', '/other/Emscripten.cmake');
  assert.equal(await resetStaleBuild(build, toolchain), true);
  // CMake writes forward slashes; Windows paths compare case-insensitively.
  await cache('Ninja', 'C:/Users/Me/emsdk/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake');
  assert.equal(await resetStaleBuild(build, { generator: 'Ninja', toolchainFile: 'C:/users/me/emsdk/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake' }, 'win32'), false);
});

test('Windows batch files run through cmd.exe with escaped arguments', () => {
  const files = new Set(['C:\\emsdk\\upstream\\emscripten\\emcmake.bat', 'C:\\Program Files\\CMake\\bin\\cmake.exe']);
  const env = { Path: 'C:\\Windows;C:\\emsdk\\upstream\\emscripten;"C:\\Program Files\\CMake\\bin"', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
  const isFile = file => [...files].some(item => item.toLowerCase() === file.toLowerCase());
  assert.equal(resolveWindowsCommand('emcmake', env, isFile), 'C:\\emsdk\\upstream\\emscripten\\emcmake.bat');
  assert.equal(resolveWindowsCommand('cmake', env, isFile), 'C:\\Program Files\\CMake\\bin\\cmake.exe');
  assert.equal(resolveWindowsCommand('missing', env, isFile), undefined);
  assert.deepEqual(windowsInvocation('cmake', ['--build', 'C:\\b'], env, isFile), { command: 'C:\\Program Files\\CMake\\bin\\cmake.exe', args: ['--build', 'C:\\b'] });
  const batch = windowsInvocation('emcmake', ['cmake', '-S', 'C:\\My Projects\\a&b', '-DX=say "hi"'], env, isFile);
  assert.equal(batch.command, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(batch.windowsVerbatimArguments, true);
  assert.deepEqual(batch.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(batch.args[3], '"C:\\emsdk\\upstream\\emscripten\\emcmake.bat ^"cmake^" ^"-S^" ^"C:\\My^ Projects\\a^&b^" ^"-DX=say^ \\^"hi\\^"^""');
  assert.equal(escapeBatchArgument('C:\\dir\\'), '^"C:\\dir\\\\^"');
  assert.equal(escapeBatchArgument('100%'), '^"100^%^"');
});
