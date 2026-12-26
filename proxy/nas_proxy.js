/**
 * NAS local proxy for Lampa (browser -> NAS DLNA/UPnP)
 * ----------------------------------------------------
 * Why: Synology DLNA Media Server sends no CORS headers, so a browser app
 * (e.g. Lampa at http://siaivo.tv) cannot talk to the NAS directly.
 * This proxy runs on the local machine and forwards requests to the NAS,
 * adding the CORS / Private-Network-Access headers the browser requires.
 *
 * Endpoints:
 *   GET  /health                      -> "ok"
 *   GET  /discover[?host=x.x.x.x][&sweep=1]
 *                                     -> SSDP discovery of DLNA MediaServers (JSON).
 *                                        Multicast M-SEARCH is sent on EVERY network
 *                                        interface (multi-homed PCs otherwise send it
 *                                        out the wrong adapter); ?host= adds unicast
 *                                        hints; ?sweep=1 also unicasts M-SEARCH to
 *                                        every host of each local /24 subnet.
 *   GET  /devices                     -> mDNS/DNS-SD discovery of NAS devices (JSON):
 *                                        model, host, ip and advertised services
 *                                        (SMB, DSM web, ...) via Avahi on 224.0.0.251:5353
 *   ANY  /proxy/<target-url>          -> forward to target (target may be URL-encoded
 *                                        or raw, with or without http:// prefix)
 *   GET  /<file>.js                   -> serve plugin files from ../plugin
 *   GET  /                            -> small info page
 *
 * Run:  node nas_proxy.js
 * Env:  PORT (default 9118), HOST (default 127.0.0.1), ALLOW_ALL=1 to allow
 *       proxying to non-private hosts (default: private/LAN hosts only).
 * No dependencies — plain Node.js.
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const os = require('os');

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

/** All non-internal IPv4 interfaces: [{ name, ip, netmask }] */
function ipv4Interfaces() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      const family = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : 'IPv6');
      if (family === 'IPv4' && !a.internal && a.address) {
        out.push({ name, ip: a.address, netmask: a.netmask || '255.255.255.0' });
      }
    }
  }
  return out;
}

const ipToInt = (s) => s.split('.').reduce((acc, o) => ((acc << 8) + parseInt(o, 10)) >>> 0, 0);
const intToIp = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/**
 * Host addresses of the interface's subnet.
 * Returns null when the subnet is bigger than cap (we don't sweep /16s etc.)
 * or when it is a point-to-point interface.
 */
function subnetHosts(ip, netmask, cap) {
  let ipN, maskN;
  try { ipN = ipToInt(ip); maskN = ipToInt(netmask); } catch (e) { return null; }
  const network = (ipN & maskN) >>> 0;
  const broadcast = (network | (~maskN >>> 0)) >>> 0;
  const total = broadcast - network - 1;
  if (total <= 0 || total > cap) return null;
  const hosts = [];
  for (let h = network + 1; h < broadcast; h++) {
    const candidate = intToIp(h >>> 0);
    if (candidate !== ip) hosts.push(candidate);
  }
  return hosts;
}

const cache = new Map();

/** Simple in-memory TTL cache for discovery results; bypass=true skips the lookup (?refresh=1) */
function cached(key, ttlMs, producer, cb, bypass) {
  if (!bypass) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.time < ttlMs) { cb(hit.value); return; }
  }
  producer((value) => { cache.set(key, { time: Date.now(), value }); cb(value); });
}

/* ---------------- SSDP discovery (DLNA servers) ---------------- */

function ssdpSearch(st, timeoutMs, unicastHosts, sweep, cb) {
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
    const ifaces = ipv4Interfaces();

    // 1. multicast M-SEARCH on EVERY interface — on multi-homed PCs the default
    //    route interface is often not the LAN one, so the NAS never sees it
    for (const iface of ifaces) {
      try { socket.setMulticastInterface(iface.ip); } catch (e) {}
      for (let i = 0; i < 2; i++) {
        try { socket.send(msg, 1900, '239.255.255.250'); } catch (e) {}
      }
    }

    // 2. unicast hints (?host=...)
    for (const host of unicastHosts) {
      if (!host) continue;
      try { socket.send(msg, 1900, host.trim()); } catch (e) {}
    }

    // 3. subnet sweep (?sweep=1): unicast M-SEARCH to every host of each
    //    local subnet with <= 256 addresses — works even when multicast
    //    is blocked entirely
    if (sweep) {
      for (const iface of ifaces) {
        if (iface.ip.startsWith('127.') || iface.ip.startsWith('169.254.')) continue;
        const hosts = subnetHosts(iface.ip, iface.netmask, 256);
        if (!hosts) continue;
        for (const h of hosts) {
          try { socket.send(msg, 1900, h); } catch (e) {}
        }
      }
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
  const pick = (re, str) => { const m = (str || xml).match(re); return m ? m[1].trim() : ''; };
  const name = pick(/<friendlyName>([\s\S]*?)<\/friendlyName>/i);
  const model = pick(/<modelName>([\s\S]*?)<\/modelName>/i);
  let control = '';
  const services = xml.match(/<service>[\s\S]*?<\/service>/gi) || [];
  for (const s of services) {
    if (/ContentDirectory:1/i.test(s)) {
      control = pick(/<controlURL>([\s\S]*?)<\/controlURL>/i, s);
      break;
    }
  }
  let controlUrl = '';
  try { controlUrl = control ? new URL(control, location).href : ''; } catch (e) {}
  let address = '';
  try { address = new URL(location).host; } catch (e) {}
  return { name: name || address, model, location, control: controlUrl, address };
}

function handleDiscover(req, res, query) {
  const unicast = (query.get('host') || '').split(',').map(s => s.trim()).filter(Boolean);
  const sweep = query.get('sweep') === '1';
  const refresh = query.get('refresh') === '1';
  const cacheKey = 'discover|' + unicast.join(',') + '|' + sweep;
  cached(cacheKey, 15000, (done) => {
    ssdpSearch('urn:schemas-upnp-org:device:MediaServer:1', 3000, unicast, sweep, (devices) => {
      if (!devices.length) { done([]); return; }
      let pending = devices.length;
      const out = [];
      devices.forEach((d) => {
        fetchText(d.location, (err, xml) => {
          if (!err && xml) {
            try {
              const parsed = parseDeviceXml(xml, d.location);
              parsed.via = d.from;
              out.push(parsed);
            } catch (e) {}
          }
          if (--pending === 0) done(out);
        });
      });
    });
  }, (value) => send(res, req, 200, JSON.stringify(value), null, 'application/json'), refresh);
}

/* ---------------- mDNS / DNS-SD discovery (NAS devices) ---------------- */

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DNS_PTR = 12, DNS_SRV = 33, DNS_TXT = 16, DNS_A = 1;

function encodeDnsName(name) {
  const bufs = [];
  for (const part of name.split('.')) {
    if (!part) continue;
    bufs.push(Buffer.from([part.length]), Buffer.from(part, 'ascii'));
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}

/** Standard mDNS query; qclass 0x8001 = IN + unicast-response requested */
function buildDnsQuery(name, qtype) {
  return buildDnsMultiQuery([{ name, qtype }]);
}

/** One packet with several questions (QDCOUNT > 1) — keeps unicast sweeps light */
function buildDnsMultiQuery(questions) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);   // ID (mDNS uses 0)
  header.writeUInt16BE(0, 2);   // flags: standard query
  header.writeUInt16BE(questions.length, 4); // QDCOUNT
  const parts = [header];
  for (const q of questions) {
    const qb = Buffer.alloc(4);
    qb.writeUInt16BE(q.qtype, 0);
    qb.writeUInt16BE(0x8001, 2); // IN + unicast-response bit
    parts.push(encodeDnsName(q.name), qb);
  }
  return Buffer.concat(parts);
}

/** Read a possibly-compressed DNS name. Returns { name, offset } (offset = after the name). */
function readDnsName(buf, offset) {
  const labels = [];
  let jumped = false;
  let endOffset = offset;
  let guard = 0;
  while (guard++ < 128 && offset < buf.length) {
    const len = buf[offset];
    if (len === 0) {
      offset++;
      if (!jumped) endOffset = offset;
      break;
    }
    if ((len & 0xC0) === 0xC0) {
      const ptr = ((len & 0x3F) << 8) | buf[offset + 1];
      if (!jumped) endOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    labels.push(buf.slice(offset + 1, offset + 1 + len).toString('ascii'));
    offset += 1 + len;
    if (!jumped) endOffset = offset;
  }
  return { name: labels.join('.'), offset: endOffset };
}

/** Parse all resource records of an mDNS message. */
function parseMdnsMessage(buf) {
  const answers = [];
  if (buf.length < 12) return answers;
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let offset = 12;
  for (let i = 0; i < qd && offset < buf.length; i++) {
    offset = readDnsName(buf, offset).offset + 4;
  }
  const total = an + ns + ar;
  for (let i = 0; i < total && offset < buf.length; i++) {
    const n = readDnsName(buf, offset);
    offset = n.offset;
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const rdlen = buf.readUInt16BE(offset + 8);
    const rdata = offset + 10;
    offset = rdata + rdlen;
    let data = null;
    if (type === DNS_PTR) {
      data = readDnsName(buf, rdata).name;
    } else if (type === DNS_SRV && rdlen >= 6) {
      data = { port: buf.readUInt16BE(rdata + 4), target: readDnsName(buf, rdata + 6).name };
    } else if (type === DNS_TXT) {
      const strings = [];
      let p = rdata;
      while (p < rdata + rdlen && p < buf.length) {
        const l = buf[p];
        strings.push(buf.slice(p + 1, p + 1 + l).toString('utf8'));
        p += 1 + l;
      }
      data = strings;
    } else if (type === DNS_A && rdlen === 4) {
      data = [buf[rdata], buf[rdata + 1], buf[rdata + 2], buf[rdata + 3]].join('.');
    }
    answers.push({ name: n.name, type, data });
  }
  return answers;
}

/** All sweepable host addresses across local subnets (deduped, capped per subnet) */
function sweepHosts() {
  const hosts = new Set();
  for (const iface of ipv4Interfaces()) {
    if (iface.ip.startsWith('127.') || iface.ip.startsWith('169.254.')) continue;
    const list = subnetHosts(iface.ip, iface.netmask, 256);
    if (!list) continue;
    for (const h of list) hosts.add(h);
  }
  return [...hosts];
}

/**
 * Send mDNS packets: multicast on every interface (healthy networks) AND
 * unicast to the given hosts (works where multicast is filtered/broken —
 * mDNS responders answer unicast queries on port 5353 per RFC 6762).
 */
function mdnsSend(socket, packets, ifaces, unicastHosts) {
  for (const iface of ifaces) {
    try { socket.setMulticastInterface(iface.ip); } catch (e) {}
    for (const p of packets) {
      try { socket.send(p, MDNS_PORT, MDNS_ADDR); } catch (e) {}
    }
  }
  for (const host of unicastHosts || []) {
    if (!host) continue;
    for (const p of packets) {
      try { socket.send(p, MDNS_PORT, host.trim()); } catch (e) {}
    }
  }
}

/** Service types we always ask about (Synology advertises these via Avahi) */
const MDNS_SERVICE_TYPES = [
  '_device-info._tcp.local',
  '_smb._tcp.local',
  '_http._tcp.local',
  '_https._tcp.local',
  '_ssh._tcp.local',
  '_ftp._tcp.local'
];

function handleDevices(req, res, query) {
  const hints = (query.get('host') || '').split(',').map(s => s.trim()).filter(Boolean);
  const sweep = query.get('sweep') !== '0'; // sweep ON by default: multicast is often filtered
  const refresh = query.get('refresh') === '1';
  const cacheKey = 'devices|' + hints.join(',') + '|' + sweep;
  cached(cacheKey, 30000, (done) => {
    const socket = dgram.createSocket('udp4');
    let messages = [];
    socket.on('message', (m) => { messages.push(m); });
    socket.on('error', () => {});
    const ifaces = ipv4Interfaces();
    const targets = sweep ? [...new Set([...sweepHosts(), ...hints])] : hints;

    socket.bind(() => {
      // batch 1: one multi-question packet — meta-query + known service types
      const packet = buildDnsMultiQuery([
        { name: '_services._dns-sd._udp.local', qtype: DNS_PTR },
        ...MDNS_SERVICE_TYPES.map(t => ({ name: t, qtype: DNS_PTR }))
      ]);
      mdnsSend(socket, [packet], ifaces, targets);
    });

    setTimeout(() => {
      // collect service instances from batch 1
      const instances = new Set();
      for (const m of messages) {
        for (const a of parseMdnsMessage(m)) {
          if (a.type === DNS_PTR && typeof a.data === 'string' && a.name !== '_services._dns-sd._udp.local') {
            instances.add(a.data);
          }
        }
      }
      messages = [];
      // batch 2: resolve SRV + TXT for each instance (two multi-question packets)
      const list = [...instances].slice(0, 60);
      const packets = [];
      if (list.length) {
        packets.push(buildDnsMultiQuery(list.map(name => ({ name, qtype: DNS_SRV }))));
        packets.push(buildDnsMultiQuery(list.map(name => ({ name, qtype: DNS_TXT }))));
      }
      if (packets.length) mdnsSend(socket, packets, ifaces, targets);

      setTimeout(() => {
        try { socket.close(); } catch (e) {}
        const all = [];
        for (const m of messages) all.push(...parseMdnsMessage(m));

        const byInstance = new Map();
        const aRecords = new Map();
        for (const a of all) {
          if (a.type === DNS_SRV && a.data) {
            if (!byInstance.has(a.name)) byInstance.set(a.name, {});
            byInstance.get(a.name).srv = a.data;
          } else if (a.type === DNS_TXT && Array.isArray(a.data)) {
            if (!byInstance.has(a.name)) byInstance.set(a.name, {});
            byInstance.get(a.name).txt = a.data;
          } else if (a.type === DNS_A && typeof a.data === 'string') {
            aRecords.set(a.name, a.data);
          }
        }

        const devices = new Map(); // host -> device
        for (const [instance, info] of byInstance) {
          if (!info.srv) continue;
          const host = info.srv.target;
          if (!devices.has(host)) {
            devices.set(host, { host, name: '', ip: aRecords.get(host) || '', model: '', services: [], txt: {} });
          }
          const d = devices.get(host);
          const m = instance.match(/\.(_[a-z0-9-]+\._(tcp|udp))\.local$/i);
          const type = m ? m[1] : instance;
          d.services.push({ type, instance, port: info.srv.port });
          if (!d.name) d.name = instance.replace(/\._[a-z0-9-]+\._(tcp|udp)\.local$/i, '');
          if (info.txt) {
            for (const s of info.txt) {
              const i = s.indexOf('=');
              if (i > 0) {
                d.txt[s.slice(0, i)] = s.slice(i + 1);
                if (/^(model|mdl|ty)$/i.test(s.slice(0, i)) && !d.model) d.model = s.slice(i + 1);
              }
            }
          }
        }

        const out = [...devices.values()].map(d => ({
          name: d.name || d.host,
          host: d.host,
          ip: d.ip || aRecords.get(d.host) || '',
          model: d.model || d.txt.model || '',
          services: d.services.map(s => ({ type: s.type, port: s.port })),
          txt: d.txt
        }));
        done(out);
      }, 1500);
    }, 1500);
  }, (value) => send(res, req, 200, JSON.stringify(value), null, 'application/json'), refresh);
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
<li><code>/discover[?host=x.x.x.x][&amp;sweep=1]</code> — SSDP discovery of DLNA servers, multicast on all interfaces + optional subnet sweep (JSON)</li>
<li><code>/devices</code> — mDNS/DNS-SD discovery of NAS devices: model, ip, services (JSON)</li>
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
    console.log(`${req.method} ${req.url.slice(0, 110)} -> ${res.statusCode} (${Date.now() - start}ms)`);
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
  if (pathname === '/devices') { handleDevices(req, res, u.searchParams); return; }
  if (pathname === '/' || pathname === '/index.html') { handleIndex(req, res); return; }
  if (pathname.startsWith('/proxy/')) { handleProxy(req, res); return; }
  if (handleStatic(req, res, pathname)) return;

  send(res, req, 404, 'Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`NAS proxy listening on http://${HOST}:${PORT}`);
  console.log(`Plugin URL: http://${HOST}:${PORT}/nas_media.js`);
  console.log(`Interfaces: ${ipv4Interfaces().map(i => i.ip).join(', ')}`);
  console.log(`Private-host only mode${ALLOW_ALL ? ' (ALLOW_ALL=1: unrestricted)' : ''}`);
});
