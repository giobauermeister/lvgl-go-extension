(function (root) {
  'use strict';
  function parseSession(value, currentOrigin) {
    let url = new URL(value, currentOrigin);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search) throw new Error('Use an LVGL Go pairing link from the extension.');
    if (url.pathname === '/app/' || url.pathname === '/app/index.html') {
      const params = new URLSearchParams(url.hash.slice(1));
      if (params.getAll('session').length !== 1) throw new Error('Scan a fresh LVGL Go QR code.');
      const session = params.get('session');
      if (!session || (!session.startsWith('/s/') && !/^https?:\/\//.test(session))) throw new Error('Invalid preview session.');
      url = new URL(session, url.origin);
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid preview session URL.');
    const pathname = url.pathname;
    if (!/^\/s\/[a-f0-9]{48}\/$/.test(pathname)) throw new Error('This is not an LVGL Go pairing link. Scan a fresh QR code from the extension.');
    if (new URL(currentOrigin).protocol === 'https:' && url.protocol !== 'https:') throw new Error('This HTTPS app cannot connect to a local HTTP preview. Open the local pairing link directly in your browser, or scan its QR code with your phone’s camera.');
    // A local network session is only trusted by the browser that accepted its
    // certificate, on its own page: the installed app cannot load it.
    if (url.origin !== new URL(currentOrigin).origin && localHost(url.hostname)) throw new Error('This is a local network preview. Open its link directly in your browser, or scan its QR code with your phone’s camera.');
    return { base: new URL(pathname, url.origin).href, origin: url.origin, path: pathname, sameOrigin: url.origin === currentOrigin,
      appUrl: url.origin + '/app/#session=' + encodeURIComponent(pathname) };
  }
  function localHost(host) {
    const parts = host.split('.').map(Number);
    if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b] = parts;
      return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }
    return host === 'localhost' || host.endsWith('.local');
  }
  const api = { parseSession };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LVGLGoSession = api;
})(typeof globalThis === 'object' ? globalThis : this);
