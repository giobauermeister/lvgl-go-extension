import { accessSync } from 'node:fs';
import path from 'node:path';
import { pathKey } from './toolchain';

export interface Invocation { command: string; args: string[]; windowsVerbatimArguments?: boolean }

const exists = (file: string) => { try { accessSync(file); return true; } catch { return false; } };

/** Resolve a command the way cmd.exe would: PATH directories and PATHEXT extensions. */
export function resolveWindowsCommand(command: string, env: NodeJS.ProcessEnv, isFile: (file: string) => boolean = exists): string | undefined {
  const win = path.win32;
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => ext.toLowerCase());
  const named = win.extname(command) ? [command, ...extensions.map(ext => command + ext)] : extensions.map(ext => command + ext);
  const directories = /[\\/]/.test(command) ? [''] : (env[pathKey(env, 'win32')] ?? '').split(';').filter(Boolean).map(dir => dir.replace(/^"(.*)"$/, '$1'));
  for (const directory of directories) {
    for (const name of named) {
      const file = directory ? win.join(directory, name) : name;
      if (isFile(file)) return file;
    }
  }
  return undefined;
}

// cmd.exe metacharacters, escaped with ^ (the approach of the cross-spawn package).
const meta = /([()\][%!^"`<>&|;, *?])/g;

/** Quote for the C runtime's argv parsing, then escape for cmd.exe. */
export function escapeBatchArgument(arg: string): string {
  const quoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"';
  return quoted.replace(meta, '^$1');
}

/**
 * Node cannot start .bat/.cmd files without a shell (spawn fails with ENOENT
 * for `emcmake`, or EINVAL for `emcmake.bat`). Run them through cmd.exe with
 * every argument escaped, so paths with spaces or & still arrive intact.
 */
export function windowsInvocation(command: string, args: string[], env: NodeJS.ProcessEnv, isFile?: (file: string) => boolean): Invocation {
  const resolved = resolveWindowsCommand(command, env, isFile);
  if (!resolved || !/\.(bat|cmd)$/i.test(resolved)) return { command: resolved ?? command, args };
  const line = [resolved.replace(meta, '^$1'), ...args.map(escapeBatchArgument)].join(' ');
  return { command: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}
