/**
 * Prebuilt libraries carry the absolute source paths of the machine that
 * compiled them: C's __FILE__ names the file in LVGL's log and assert
 * messages. A published preview must not reveal those folders, so blank them
 * in the module's data segments and keep the file name.
 *
 * Each path keeps its length and position, so every pointer into the string,
 * including pointers the linker shares between strings with the same ending,
 * stays valid. LVGL prints only the part after the last separator anyway.
 */

const SOURCE = /^(?:\/|[A-Za-z]:[\\/])(?:[^\\/]+[\\/])+[^\\/]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inc|inl|S)$/;

function leb(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0, shift = 0, byte: number;
  do {
    if (offset >= bytes.length || shift > 35) throw new Error('Malformed LEB128');
    byte = bytes[offset++];
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  } while (byte & 0x80);
  return [value, offset];
}

/** Skip a data offset: constants, globals and (extended-const) add/sub/mul, then `end`. */
function skipExpression(bytes: Uint8Array, offset: number): number {
  for (;;) {
    const opcode = bytes[offset++];
    if (opcode === 0x0b) return offset;
    if (opcode === 0x41 || opcode === 0x42 || opcode === 0x23) [, offset] = leb(bytes, offset);
    else if (![0x6a, 0x6b, 0x6c, 0x7c, 0x7d, 0x7e].includes(opcode)) throw new Error('Unsupported data offset');
  }
}

const printable = (byte: number) => byte >= 0x20 && byte <= 0x7e;

function scrubRange(bytes: Uint8Array, start: number, end: number): number {
  let count = 0;
  for (let p = start; p < end; p++) {
    const byte = bytes[p];
    const drive = /[A-Za-z]/.test(String.fromCharCode(byte)) && bytes[p + 1] === 0x3a && (bytes[p + 2] === 0x2f || bytes[p + 2] === 0x5c);
    if ((byte !== 0x2f && !drive) || (p > start && printable(bytes[p - 1]))) continue;
    let q = p;
    while (q < end && printable(bytes[q])) q++;
    if (q >= end || bytes[q] !== 0) { p = q; continue; }
    const text = Buffer.from(bytes.subarray(p, q)).toString('latin1');
    if (SOURCE.test(text)) {
      const folder = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
      bytes.fill(0x2e, p, p + folder);   // '.' up to the last separator
      count++;
    }
    p = q;
  }
  return count;
}

/**
 * Returns the module with its build paths blanked. Throws for a file that is
 * not a WebAssembly module this can read, rather than publish it unchecked.
 */
export function scrubSourcePaths(wasm: Uint8Array): { wasm: Uint8Array; count: number } {
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) throw new Error('Not a WebAssembly module.');
  const bytes = Uint8Array.from(wasm);
  let count = 0;
  try {
    for (let offset = 8; offset < bytes.length;) {
      const id = bytes[offset];
      const [size, payload] = leb(bytes, offset + 1);
      const end = payload + size;
      if (end > bytes.length) throw new Error('Truncated section');
      if (id === 11) {
        let [segments, cursor] = leb(bytes, payload);
        for (let i = 0; i < segments; i++) {
          let flags: number;
          [flags, cursor] = leb(bytes, cursor);
          if (flags === 2) [, cursor] = leb(bytes, cursor);
          if (flags === 0 || flags === 2) cursor = skipExpression(bytes, cursor);
          else if (flags !== 1) throw new Error('Unsupported data segment');
          let length: number;
          [length, cursor] = leb(bytes, cursor);
          if (cursor + length > end) throw new Error('Truncated data segment');
          count += scrubRange(bytes, cursor, cursor + length);
          cursor += length;
        }
      }
      offset = end;
    }
  } catch (error) { throw new Error(`Cannot check the WebAssembly module for build paths: ${(error as Error).message}.`); }
  return { wasm: bytes, count };
}
