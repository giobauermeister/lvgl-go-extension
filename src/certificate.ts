import { createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import path from 'node:path';

/**
 * The certificate of local network sessions. Browsers only run the preview at
 * full speed on HTTPS pages (Safari on iOS 27 turns its JavaScript and
 * WebAssembly JIT off on plain HTTP), but no public authority certifies an
 * address on a private network: the computer signs its own certificate, and
 * the device's browser asks once whether to continue.
 */
export interface LocalCertificate { cert: Buffer; key: Buffer; fingerprint: string; created: boolean }

const DAY = 24 * 60 * 60 * 1000;
/** Apple refuses TLS server certificates valid for more than 398 days. */
const VALID_DAYS = 397;
const RENEW_DAYS = 30;
const MAX_NAMES = 32;

/**
 * Load the certificate kept in `directory`, or replace it with a new one for
 * `hosts` (IPv4 addresses and DNS names). A kept certificate is reused while it
 * names every host and stays valid for another month, so the device's browser
 * keeps accepting it. A new one also names the hosts of the one it replaces.
 */
export async function localCertificate(directory: string, hosts: string[], now = new Date()): Promise<LocalCertificate> {
  const wanted = [...new Set(hosts.map(host => host.toLowerCase()))];
  for (const host of wanted) if (!validHost(host)) throw new Error(`Invalid certificate host: ${host}`);
  const certFile = path.join(directory, 'cert.pem'), keyFile = path.join(directory, 'key.pem');
  let previous: string[] = [];
  try {
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    const x509 = new X509Certificate(cert);
    previous = altNames(x509);
    const fresh = Date.parse(x509.validTo) - now.getTime() > RENEW_DAYS * DAY && Date.parse(x509.validFrom) <= now.getTime();
    if (fresh && x509.checkPrivateKey(createPrivateKey(key)) && wanted.every(host => previous.includes(host))) {
      return { cert, key, fingerprint: x509.fingerprint256, created: false };
    }
  } catch { /* Missing or unreadable: create a new one. */ }
  const names = [...new Set([...wanted, ...previous.filter(validHost)])].slice(0, MAX_NAMES);
  const { cert, key } = createCertificate(names, now);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Write both before either replaces the kept pair.
  await writeFile(keyFile + '.new', key, { mode: 0o600 });
  await writeFile(certFile + '.new', cert);
  await rename(keyFile + '.new', keyFile);
  await rename(certFile + '.new', certFile);
  if (process.platform !== 'win32') await chmod(keyFile, 0o600);
  return { cert, key, fingerprint: new X509Certificate(cert).fingerprint256, created: true };
}

function validHost(host: string): boolean {
  return isIPv4(host) || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host);
}

function altNames(x509: X509Certificate): string[] {
  return (x509.subjectAltName ?? '').split(', ').map(entry => entry.replace(/^(?:DNS:|IP Address:)/, '').toLowerCase()).filter(Boolean);
}

/** A self-signed X.509 v3 server certificate (RSA 2048, SHA-256), in PEM. */
export function createCertificate(names: string[], now = new Date()): { cert: Buffer; key: Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('LVGL Go local preview')))));
  const serial = randomBytes(16); serial[0] &= 0x7f; serial[0] |= 0x01;
  const extensions = seq(
    extension('2.5.29.19', true, seq()),                                        // basicConstraints: not a CA
    extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x05, 0xa0]))),          // keyUsage: digitalSignature, keyEncipherment
    extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),                // extKeyUsage: serverAuth
    extension('2.5.29.17', false, seq(...names.map(host => isIPv4(host)
      ? tlv(0x87, Buffer.from(host.split('.').map(Number)))
      : tlv(0x82, Buffer.from(host, 'ascii'))))));                               // subjectAltName
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(serial), algorithm, name,
    seq(time(new Date(now.getTime() - DAY)), time(new Date(now.getTime() + VALID_DAYS * DAY))),
    name, spki, tlv(0xa3, extensions));
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const pem = '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').replace(/.{1,64}/g, '$&\n') + '-----END CERTIFICATE-----\n';
  return { cert: Buffer.from(pem), key: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })) };
}

function tlv(tag: number, content: Buffer): Buffer {
  const n = content.length;
  const length = n < 0x80 ? Buffer.from([n]) : (() => {
    const bytes: number[] = [];
    for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  })();
  return Buffer.concat([Buffer.from([tag]), length, content]);
}
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
function integer(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0 && !(value[start + 1] & 0x80)) start++;
  const trimmed = value.subarray(start);
  return tlv(0x02, trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}
function oid(text: string): Buffer {
  const [first, second, ...rest] = text.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const chunk = [part & 0x7f];
    for (let value = Math.floor(part / 128); value > 0; value = Math.floor(value / 128)) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(id), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), tlv(0x04, value));
}
function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';  // YYYYMMDDHHMMSSZ
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso));
}
