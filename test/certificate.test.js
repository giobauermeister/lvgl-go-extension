const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, writeFile, rm, stat } = require('node:fs/promises');
const { X509Certificate } = require('node:crypto');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { localCertificate } = require('../dist/certificate');
const { PreviewServer } = require('../dist/server');
const { parseSession } = require('../media/session');

const DAY = 24 * 60 * 60 * 1000;

test('local sessions keep one self-signed server certificate for every local address', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-cert-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = new Date('2026-12-18T12:00:00Z');
  const first = await localCertificate(directory, ['192.168.1.20', '10.0.0.30', 'My-PC.local'], now);
  assert.equal(first.created, true);
  const x509 = new X509Certificate(first.cert);
  assert(x509.verify(x509.publicKey), 'self-signed');
  assert(x509.checkIP('192.168.1.20') && x509.checkIP('10.0.0.30') && x509.checkHost('my-pc.local'));
  assert.equal(x509.ca, false);
  assert.match(x509.keyUsage?.join(',') ?? '', /1\.3\.6\.1\.5\.5\.7\.3\.1/, 'server authentication');
  const days = (Date.parse(x509.validTo) - Date.parse(x509.validFrom)) / DAY;
  assert(days <= 398, 'Apple refuses longer server certificates');
  if (process.platform !== 'win32') assert.equal((await stat(path.join(directory, 'key.pem'))).mode & 0o777, 0o600);

  // Kept while it names every host, so the device's browser keeps accepting it.
  const again = await localCertificate(directory, ['10.0.0.30'], new Date(now.getTime() + 300 * DAY));
  assert.equal(again.created, false);
  assert.equal(again.fingerprint, first.fingerprint);

  // A new network adds its address and keeps the earlier ones.
  const moved = await localCertificate(directory, ['172.16.5.9'], now);
  assert.equal(moved.created, true);
  const extended = new X509Certificate(moved.cert);
  assert(extended.checkIP('172.16.5.9') && extended.checkIP('192.168.1.20') && extended.checkHost('my-pc.local'));

  // Renewed a month before it expires, and replaced when unreadable.
  assert.equal((await localCertificate(directory, ['172.16.5.9'], new Date(now.getTime() + 380 * DAY))).created, true);
  await writeFile(path.join(directory, 'cert.pem'), 'damaged');
  assert.equal((await localCertificate(directory, ['172.16.5.9'], now)).created, true);
  await assert.rejects(localCertificate(directory, ['bad host'], now), /Invalid certificate host/);
});

test('a local HTTPS session serves its own app page at the pairing address', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'lvgl-go-local-https-'));
  const certificate = await localCertificate(path.join(directory, 'certificate'), ['127.0.0.1']);
  const server = new PreviewServer(await readFile(path.join(__dirname, '../media/preview.html'), 'utf8'), 'index.html', { tls: { cert: certificate.cert, key: certificate.key } });
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  await server.start(path.join(directory, 'published'), '127.0.0.1', 0, '127.0.0.1');
  assert.equal(server.pairingUrl, server.url);
  assert.equal(server.pairingUrl, `https://127.0.0.1:${server.port}/s/${new URL(server.url).pathname.split('/')[2]}/`);
  // A client that accepted the certificate (here: trusts it) gets the page itself, not a redirect.
  const page = await new Promise((resolve, reject) => https.get(server.pairingUrl, { ca: certificate.cert }, response => {
    let body = ''; response.on('data', chunk => body += chunk); response.on('end', () => resolve({ status: response.statusCode, body }));
  }).on('error', reject));
  assert.equal(page.status, 200);
  assert.match(page.body, /src="\/app\/app.js"/);
  const parsed = parseSession(server.pairingUrl, new URL(server.url).origin);
  assert.equal(parsed.sameOrigin, true);
  // The installed app cannot load a session that only the browser's own page trusts.
  assert.throws(() => parseSession(server.pairingUrl, 'https://go.bauertronix.com.br'), /local network preview/);
  assert.throws(() => parseSession('https://192.168.1.20:5000/s/' + 'a'.repeat(48) + '/', 'https://go.bauertronix.com.br'), /local network preview/);
  assert.equal(parseSession('https://example.trycloudflare.com/s/' + 'a'.repeat(48) + '/', 'https://go.bauertronix.com.br').sameOrigin, false);
});
