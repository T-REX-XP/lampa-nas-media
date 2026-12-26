/**
 * NAS local proxy for Lampa (browser -> NAS DLNA/UPnP)
 * ----------------------------------------------------
 * Why: Synology DLNA Media Server sends no CORS headers, so a browser app
 * (e.g. Lampa at http://siaivo.tv) cannot talk to the NAS directly.
 * This proxy runs on the local machine and forwards requests to the NAS,
 * adding the CORS / Private-Network-Access headers the browser requires.
 *
 * Endpoints:
 *   GET  /health                     -> "ok"
 *   GET  /discover[?host=x.x.x.x]    -> SSDP discovery of DLNA MediaServers (JSON)
 *   ANY  /proxy/<target-url>         -> forward to target (target may be URL-encoded
 *                                       or raw, with or without http:// prefix)
 *   GET  /<file>.js                  -> serve plugin files from ../plugin
 *   GET  /                           -> small info page
 *
 * Run:  node nas_proxy.js
 * Env:  PORT (default 9118), HOST (default 127.0.0.1), ALLOW_ALL=1 to allow
 *       proxying to non-private hosts (default: private/LAN hosts only).
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');

const PORT = parseInt(process.env.PORT || '9118', 10);
const HOST = process.env.HOST || '127.0.0.1';
const ALLOW_ALL = process.env.ALLOW_ALL === '1';
const PLUGIN_DIR = path.join(__dirname, '..', 'plugin');

/* ---------------- helpers ---------------- */

function isPrivateHost(hostname) {
  const h = (hostname || '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
         (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  const h = {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Expose-Headers': '*'
  };
  if (origin) h['Vary'] = 'Origin';
  return h;
}

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'];

function filterHeaders(headers, dropContentLength) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.includes(lk)) continue;
    if (dropContentLength && lk === 'content-length') continue;
    out[k] = v;
  }
  return out;
}

function send(res, req, code, body, extraHeaders, contentType) {
  const headers = Object.assign({
    'Content-Type': contentType || 'text/plain; charset=utf-8'
  }, corsHeaders(req), extraHeaders || {});
  res.writeHead(code, headers);
  res.end(body);
}

/* ---------------- SSDP discovery ---------------- */

function ssdpSearch(st, timeoutMs, unicastHosts, cb) {
  const socket = dgram.createSocket('udp4');
  const found = new Map();
  const msg = [
    'M-SEARCH * HTTP/1.1',
    'HOST: 239.255.255.250:1900',
    'MAN: "ssdp:discover"',
    'MX: 2',
    'ST: ' + st,
    '', ''
  ].join('\r\n');

  socket.on('message', (m, rinfo) => {
    const text = m.toString();
    const loc = (text.match(/LOCATION:\s*(.+)/i) || [])[1];
    const stHeader = (text.match(/^ST:\s*(.+)$/im) || [])[1];
    if (loc) {
      const location = loc.trim();
      if (!found.has(location)) {
        found.set(location, { location, from: rinfo.address, st: (stHeader || st).trim() });
      }
    }
  });

  socket.on('error', () => { try { socket.close(); } catch (e) {} cb([...found.values()]); });

  socket.bind(() => {
    try { socket.setBroadcast(true); } catch (e) {}
    for (let i = 0; i < 2; i++) {
      try { socket.send(msg, 1900, '239.255.255.250'); } catch (e) {}
    }
    for (const host of unicastHosts) {
      if (!host) continue;
      try { socket.send(msg, 1900, host.trim()); } catch (e) {}
    }
  });

  setTimeout(() => {
    try { socket.close(); } catch (e) {}
    cb([...found.values()]);
  }, timeoutMs);
}

function fetchText(url, cb) {
  const lib = url.startsWith('https') ? https : http;
  const req = lib.get(url, { rejectUnauthorized: false, timeout: 5000 }, (res) => {
    let data = '';
    res.on('data', (c) => { data += c; if (data.length > 200000) req.destroy(); });
    res.on('end', () => cb(null, data));
  });
  req.on('timeout', () => { req.destroy(); cb(new Error('timeout')); });
  req.on('error', (e) => cb(e));
}

function parseDeviceXml(xml, location) {
  const pick = (re) => { const m = xml.match(re); return m ? m[1].trim() : ''; };
  const name = pick(/<friendlyName>([\s\S]*?)<\/friendlyName>/i);
  const model = pick(/<modelName>([\s\S]*?)<\/modelName>/i);
  // find the ContentDirectory service block and its controlURL
  let control = '';
  const services = xml.match(/<service>[\s\S]*?<\/service>/gi) || [];
  for (const s of services) {
    if (/ContentDirectory:1/i.test(s)) {
      control = pickOn(s, /<controlURL>([\s\S]*?)<\/controlURL>/i);
      break;
    }
  }
  function pickOn(str, re) { const m = str.match(re); return m ? m[1].trim() : ''; }
  let controlUrl = '';
  try { controlUrl = control ? new URL(control, location).href : ''; } catch (e) {}
  let address = '';
  try { address = new URL(location).host; } catch (e) {}
  return { name: name || address, model, location, control: controlUrl, address };
}

function handleDiscover(req, res, query) {
  // ?host=192.168.1.130 or comma-separated list — unicast M-SEARCH to known hosts
  // (multicast often does not work on Windows/NAS networks, unicast is reliable)
  const unicast = (query.get('host') || '').split(',').map(s => s.trim()).filter(Boolean);
  ssdpSearch('urn:schemas-upnp-org:device:MediaServer:1', 2500, unicast, (devices) => {
    if (!devices.length) {
      send(res, req, 200, JSON.stringify([]), null, 'application/json');
      return;
    }
    let pending = devices.length;
    const out = [];
    devices.forEach((d) => {
      fetchText(d.location, (err, xml) => {
        if (!err && xml) {
          try { out.push(parseDeviceXml(xml, d.location)); } catch (e) {}
        }
        if (--pending === 0) {
          send(res, req, 200, JSON.stringify(out), null, 'application/json');
        }
      });
    });
  });
}

/* ---------------- forward proxy ---------------- */

function handleProxy(req, res) {
  // everything after /proxy/ is the target (raw or URL-encoded, query included)
  const raw = req.url.slice('/proxy/'.length);
  let target = raw;
  try {
    const decoded = decodeURIComponent(raw);
    if (/^https?:\/\//i.test(decoded)) target = decoded;
  } catch (e) {}
  if (!/^https?:\/\//i.test(target)) target = 'http://' + target;

  let u;
  try { u = new URL(target); } catch (e) {
    send(res, req, 400, 'Bad target URL: ' + target);
    return;
  }

  if (!ALLOW_ALL && !isPrivateHost(u.hostname)) {
    send(res, req, 403, 'Forbidden: only private/LAN hosts are allowed (set ALLOW_ALL=1 to override)');
    return;
  }

  const lib = u.protocol === 'https:' ? https : http;
  const headers = filterHeaders(req.headers, false);
  headers['host'] = u.host;

  const options = {
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: u.pathname + u.search,
    headers,
    rejectUnauthorized: false,
    timeout: 30000
  };

  const proxyReq = lib.request(options, (proxyRes) => {
    const h = filterHeaders(proxyRes.headers, true);
    Object.assign(h, corsHeaders(req));
    res.writeHead(proxyRes.statusCode || 502, h);
    proxyRes.pipe(res);
  });

  proxyReq.on('timeout', () => { proxyReq.destroy(new Error('upstream timeout')); });
  proxyReq.on('error', (e) => {
    if (!res.headersSent) send(res, req, 502, 'Proxy error: ' + e.message);
    else { try { res.end(); } catch (err) {} }
  });

  req.pipe(proxyReq);
}

/* ---------------- static plugin files ---------------- */

function handleStatic(req, res, pathname) {
  const m = pathname.match(/^\/([\w.-]+\.js)$/);
  if (!m) return false;
  const file = path.join(PLUGIN_DIR, path.basename(m[1]));
  fs.readFile(file, (err, data) => {
    if (err) { send(res, req, 404, 'Not found: ' + m[1]); return; }
    send(res, req, 200, data, { 'Cache-Control': 'no-cache' }, 'text/javascript; charset=utf-8');
  });
  return true;
}

function handleIndex(req, res) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>NAS proxy</title></head>
<body style="background:#1d1f20;color:#eee;font-family:sans-serif;padding:2em;line-height:1.6">
<h2>NAS local proxy :${PORT}</h2>
<p>Status: <b style="color:#7fd67f">running</b></p>
<ul>
<li><code>/health</code> — health check</li>
<li><code>/discover</code> — SSDP discovery of DLNA servers (JSON)</li>
<li><code>/proxy/&lt;target-url&gt;</code> — CORS forward proxy (LAN hosts only)</li>
<li><code>/nas_media.js</code> — merged Lampa plugin</li>
</ul>
<h3>Install the plugin in Lampa</h3>
<ol>
<li>Open Lampa (e.g. <code>http://siaivo.tv</code>)</li>
<li>Settings &rarr; Extensions (Plugins) &rarr; <b>Add</b></li>
<li>Paste plugin URL: <code>http://${HOST}:${PORT}/nas_media.js</code></li>
<li>Open the <b>NAS Media</b> item in the main menu</li>
</ol>
</body></html>`;
  send(res, req, 200, html, null, 'text/html; charset=utf-8');
}

/* ---------------- server ---------------- */

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = u.pathname;

  const start = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${pathname.slice(0, 90)} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });

  // CORS preflight (incl. Chrome Private Network Access)
  if (req.method === 'OPTIONS') {
    const headers = Object.assign(corsHeaders(req), {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '86400'
    });
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (pathname === '/health') { send(res, req, 200, 'ok'); return; }
  if (pathname === '/discover') { handleDiscover(req, res, u.searchParams); return; }
  if (pathname === '/' || pathname === '/index.html') { handleIndex(req, res); return; }
  if (pathname.startsWith('/proxy/')) { handleProxy(req, res); return; }
  if (handleStatic(req, res, pathname)) return;

  send(res, req, 404, 'Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`NAS proxy listening on http://${HOST}:${PORT}`);
  console.log(`Plugin URL: http://${HOST}:${PORT}/nas_media.js`);
  console.log(`Private-host only mode${ALLOW_ALL ? ' (ALLOW_ALL=1: unrestricted)' : ''}`);
});
