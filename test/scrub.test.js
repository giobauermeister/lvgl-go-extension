const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scrubSourcePaths } = require('../dist/scrub');

const leb = value => { const out = []; do { let byte = value & 0x7f; value >>>= 7; if (value) byte |= 0x80; out.push(byte); } while (value); return out; };
const section = (id, payload) => [id, ...leb(payload.length), ...payload];
const strings = list => [...Buffer.from(list.join('\0') + '\0', 'latin1')];

function module() {
  const active = strings([
    '/home/ci-builder/work/vendor-sdk/packages/sdk-private/lvgl/src/core/lv_obj.c',
    'C:\\Users\\someone\\project\\custom\\widget.cpp',
    '/arm3d/Rmk3.glb', 'lvgl/src/core/lv_refr.c', 'see /home/me/notes.c', '/usr/include/stdio.h']);
  const passive = strings(['/Users/someone/lib/thing.h']);
  const data = [2, 0, 0x41, ...leb(1024), 0x0b, ...leb(active.length), ...active, 1, ...leb(passive.length), ...passive];
  // A code section whose bytes happen to look like a path must not change.
  const code = [0, ...Buffer.from('/home/x/y.c\0', 'latin1')];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(10, code), ...section(11, data)]);
}

test('absolute source paths in data segments lose their folders but keep their length and file name', () => {
  const input = module();
  const { wasm, count } = scrubSourcePaths(input);
  assert.equal(count, 4);
  assert.equal(wasm.length, input.length);
  const text = Buffer.from(wasm).toString('latin1');
  for (const hidden of ['ci-builder', 'vendor-sdk', 'sdk-private', 'someone', 'Users']) assert(!text.includes(hidden), hidden);
  const blanked = source => { const cut = Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\')); return '.'.repeat(cut) + source.slice(cut) + '\0'; };
  assert(text.includes(blanked('/home/ci-builder/work/vendor-sdk/packages/sdk-private/lvgl/src/core/lv_obj.c')));
  assert(text.includes(blanked('C:\\Users\\someone\\project\\custom\\widget.cpp')));
  assert(text.includes(blanked('/Users/someone/lib/thing.h')));
  // Runtime files, already relative names, text that merely contains a path,
  // and the code section stay as they were.
  for (const kept of ['/arm3d/Rmk3.glb\0', 'lvgl/src/core/lv_refr.c\0', 'see /home/me/notes.c\0', '/home/x/y.c\0']) assert(text.includes(kept), kept);
  // System headers are absolute paths too; they name no private folder but are blanked alike.
  assert(text.includes(blanked('/usr/include/stdio.h')));
  assert.equal(Buffer.from(input).toString('latin1').length, text.length);
});

test('a file that cannot be checked is refused rather than published unchecked', () => {
  assert.throws(() => scrubSourcePaths(Buffer.from('not wasm')), /Not a WebAssembly module/);
  const truncated = module().slice(0, -5);
  assert.throws(() => scrubSourcePaths(truncated), /Cannot check the WebAssembly module/);
  assert.deepEqual(scrubSourcePaths(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])).count, 0);
});
