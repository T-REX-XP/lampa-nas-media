/**
 * NAS Media — Lampa plugin (v2.1.1)
 * ==================================
 * v2.1.1 hotfix: removed a start()→drawServers()→activity.toggle()→start()
 * infinite recursion in BrowserComponent.start (Lampa's ActivitySlide.toggle()
 * re-enters start() when is_started). Server-list refresh after discovery
 * now uses Lampa's native activity.refresh() instead.
 * DLNA/UPnP browser + Synology File Station API source. NO proxy, NO helper
 * service — the plugin talks directly to the NAS. Target: TV/box WebViews
 * (Android TV, Tizen, webOS) where direct connections are allowed.
 *
 * Sources:
 *   1. DLNA/UPnP  — SOAP ContentDirectory#Browse straight to the NAS
 *                   (default 192.168.1.130:50001), DIDL-Lite parsing,
 *                   video/audio playback, fullscreen photo viewer.
 *                   On Tizen, native allshare devices are also listed.
 *   2. Syno API   — Synology File Station: SYNO.API.Auth login (SID session,
 *                   auto re-login), SYNO.FileStation.List browsing,
 *                   SYNO.FileStation.Download streaming URLs.
 *                   Enabled when DSM username+password are set.
 *   3. Discovery  — "Find NAS": active HTTP scan of the local /24 (browsers
 *                   cannot send SSDP/mDNS — no UDP — so every host is probed
 *                   over plain HTTP on ports 5000/DSM + 50001/DLNA; any HTTP
 *                   response = device alive). Subnet from WebRTC local IP,
 *                   configured addresses, or an override setting.
 *                   Identification (SYNO.API.Info JSON, DLNA device.xml) works
 *                   where the WebView allows reads (TV); on locked-down PC
 *                   browsers devices are listed for manual one-tap assignment.
 *   Full-card "NAS" button: fuzzy title search (Levenshtein + release-tag
 *   cleaning + Cyrillic transliteration) — DLNA first, Syno root as fallback.
 *
 * Settings (Lampa -> Settings -> NAS Media):
 *   nas_media_server      DLNA server host:port   (default 192.168.1.130:50001)
 *   nas_media_folder      folder for card search  (default "" = DLNA root)
 *   nas_syno_address      Synology DSM address    (default http://192.168.1.130:5000)
 *   nas_syno_user         DSM username            (enables the Syno API source)
 *   nas_syno_pass         DSM password            (stored locally in Lampa)
 *   nas_syno_root         File Station root path  (default "/")
 *   nas_media_scan_subnet scan subnet override    (default "" = auto-detect)
 */
(function () {
  'use strict';

  var PLUGIN_ID = 'nas_media';
  var VERSION = '2.1.1';

  /* ================= configuration helpers ================= */

  function storeGet(key, def) {
    var v = Lampa.Storage.get(key, def);
    return (v === undefined || v === null) ? def : v;
  }

  function serverAddress() {
    return storeGet('nas_media_server', '192.168.1.130:50001').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  function controlOf(address) {
    return 'http://' + address + '/ContentDirectory/control';
  }

  function translate(key) {
    return Lampa.Lang.translate(key);
  }

  function notifyConnectFail() {
    Lampa.Noty.show(translate('nas_media_connect_fail'), { time: 6000 });
  }

  /* ================= UPnP / SOAP client (direct) ================= */

  function escapeXml(s) {
    return String(s).replace(/[<>&"']/g, function (c) {
      return { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c];
    });
  }

  function soapBrowse(controlUrl, objectId, onOk, onFail) {
    var body =
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
        '<s:Body>' +
          '<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">' +
            '<ObjectID>' + escapeXml(objectId) + '</ObjectID>' +
            '<BrowseFlag>BrowseDirectChildren</BrowseFlag>' +
            '<Filter>*</Filter>' +
            '<StartingIndex>0</StartingIndex>' +
            '<RequestedCount>1000</RequestedCount>' +
            '<SortCriteria></SortCriteria>' +
          '</u:Browse>' +
        '</s:Body>' +
      '</s:Envelope>';

    $.ajax({
      url: controlUrl, // direct connection to the NAS
      type: 'POST',
      data: body,
      dataType: 'text',
      contentType: 'text/xml; charset="utf-8"',
      timeout: 20000,
      headers: {
        'SOAPAction': '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"'
      },
      success: function (text) {
        try { onOk(parseDIDL(text)); }
        catch (e) { console.log('NASMedia', 'parse error', e); onFail(e); }
      },
      error: function (xhr) {
        console.log('NASMedia', 'SOAP request failed', xhr && xhr.status);
        onFail(xhr);
      }
    });
  }

  function parseDIDL(soapText) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(soapText, 'text/xml');
    var resultNode = doc.getElementsByTagName('Result')[0];
    if (!resultNode) return [];

    var result = resultNode.textContent;
    try { result = decodeURIComponent(result); } catch (e) {}

    var didl = parser.parseFromString(result, 'text/xml');
    var nodes = [];
    var containers = didl.getElementsByTagName('container');
    var items = didl.getElementsByTagName('item');
    var i;
    for (i = 0; i < containers.length; i++) nodes.push(containers[i]);
    for (i = 0; i < items.length; i++) nodes.push(items[i]);

    return nodes.map(normalizeNode);
  }

  function normalizeNode(node) {
    var info = {};
    var i, j;
    for (i = 0; i < node.attributes.length; i++) {
      info[node.attributes[i].name] = node.attributes[i].value;
    }
    for (i = 0; i < node.childNodes.length; i++) {
      var c = node.childNodes[i];
      if (c.nodeType !== 1) continue;
      var name = c.nodeName;
      if (name === 'dc:title') name = 'title';
      if (name === 'upnp:class') name = 'type';
      if (name === 'res') name = 'url';
      if (info[name]) continue;
      info[name] = c.textContent;
      for (j = 0; j < c.attributes.length; j++) {
        info[c.attributes[j].name] = c.attributes[j].value;
      }
    }

    var type = info.type || '';
    var kind = 'other';
    if (type.indexOf('object.container') === 0) kind = 'folder';
    else if (type.indexOf('object.item.videoItem') === 0) kind = 'video';
    else if (type.indexOf('object.item.audioItem') === 0) kind = 'audio';
    else if (type.indexOf('object.item.imageItem') === 0) kind = 'photo';

    return {
      kind: kind,
      id: info.id || '',
      title: info.title || '',
      url: info.url || '',
      size: parseInt(info.size || '0', 10) || 0,
      resolution: info.resolution || '',
      duration: (info.duration || '').replace(/\.\d+$/, ''),
      type: type,
      raw: info
    };
  }

  /** Normalize a native allshare (Tizen) browse element */
  function normalizeNative(element) {
    var kind = 'other';
    if (element.itemType === 'FOLDER') kind = 'folder';
    else if (element.itemType === 'VIDEO') kind = 'video';
    return {
      kind: kind,
      id: element.id || element.title,
      title: element.title || '',
      url: element.itemUri || '',
      size: element.fileSize || 0,
      resolution: '',
      duration: '',
      type: element.itemType || '',
      raw: element
    };
  }

  /* ================= Synology File Station API (direct) ================= */

  var synoSid = null;
  var synoSidTime = 0;

  function synoConfig() {
    var address = storeGet('nas_syno_address', 'http://192.168.1.130:5000').replace(/\/+$/, '');
    var user = storeGet('nas_syno_user', '');
    var pass = storeGet('nas_syno_pass', '');
    var root = storeGet('nas_syno_root', '/') || '/';
    return {
      address: address, user: user, pass: pass, root: root,
      enabled: !!(address && user && pass)
    };
  }

  function synoEnabled() { return synoConfig().enabled; }

  function synoLogin(cb) {
    var cfg = synoConfig();
    if (!cfg.enabled) { cb('not configured'); return; }
    var url = cfg.address + '/webapi/entry.cgi?api=SYNO.API.Auth&version=3&method=login' +
      '&account=' + encodeURIComponent(cfg.user) +
      '&passwd=' + encodeURIComponent(cfg.pass) +
      '&session=FileStation&format=sid';
    $.ajax({
      url: url, dataType: 'json', timeout: 15000,
      success: function (res) {
        if (res && res.success && res.data && res.data.sid) {
          synoSid = res.data.sid;
          synoSidTime = Date.now();
          cb(null, synoSid);
        } else {
          cb((res && res.error && res.error.code) || 'login failed');
        }
      },
      error: function () { cb('network'); }
    });
  }

  function synoEnsureSid(cb) {
    if (synoSid && (Date.now() - synoSidTime) < 15 * 60 * 1000) { cb(null, synoSid); return; }
    synoLogin(cb);
  }

  function synoCall(api, version, method, params, cb, retried) {
    synoEnsureSid(function (err, sid) {
      if (err) { cb(err); return; }
      var cfg = synoConfig();
      var qs = 'api=' + api + '&version=' + version + '&method=' + method + '&_sid=' + encodeURIComponent(sid);
      for (var k in params) {
        if (params.hasOwnProperty(k)) qs += '&' + k + '=' + encodeURIComponent(params[k]);
      }
      $.ajax({
        url: cfg.address + '/webapi/entry.cgi?' + qs,
        dataType: 'json',
        timeout: 20000,
        success: function (res) {
          if (res && res.success) { cb(null, res.data); return; }
          var code = (res && res.error && res.error.code) || 'api error';
          if (code === 119 && !retried) {
            synoSid = null; // SID expired → re-login and retry once
            synoCall(api, version, method, params, cb, true);
            return;
          }
          cb(code);
        },
        error: function () { cb('network'); }
      });
    });
  }

  var SYNO_VIDEO_EXT = ['mkv', 'mp4', 'avi', 'ts', 'm2ts', 'mov', 'wmv', 'flv', 'mpg', 'mpeg', 'webm', 'm4v', '3gp'];
  var SYNO_AUDIO_EXT = ['mp3', 'flac', 'aac', 'ogg', 'wav', 'm4a', 'wma', 'opus'];
  var SYNO_PHOTO_EXT = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'];

  function synoExt(name) {
    var m = String(name).match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toLowerCase() : '';
  }

  function synoNormalize(f) {
    var ext = synoExt(f.name);
    var kind = 'other';
    if (f.isdir) kind = 'folder';
    else if (SYNO_VIDEO_EXT.indexOf(ext) >= 0) kind = 'video';
    else if (SYNO_AUDIO_EXT.indexOf(ext) >= 0) kind = 'audio';
    else if (SYNO_PHOTO_EXT.indexOf(ext) >= 0) kind = 'photo';
    return {
      kind: kind,
      id: f.path,
      title: f.name,
      path: f.path,
      url: '',
      size: (f.additional && f.additional.size) || 0,
      resolution: '',
      duration: '',
      syno: true,
      raw: f
    };
  }

  function synoList(path, cb) {
    synoCall('SYNO.FileStation.List', 2, 'list', {
      folder_path: path,
      additional: '["size","type","time"]'
    }, function (err, data) {
      if (err) { cb(err); return; }
      var files = (data && data.files) || [];
      cb(null, files.map(synoNormalize));
    });
  }

  function synoFileUrl(path, cb) {
    synoEnsureSid(function (err, sid) {
      if (err) { cb(err); return; }
      var cfg = synoConfig();
      cb(null, cfg.address + '/webapi/entry.cgi?api=SYNO.FileStation.Download&version=2&method=download' +
        '&path=' + encodeURIComponent(path) + '&_sid=' + encodeURIComponent(sid));
    });
  }

  function synoErrorText(err) {
    var base = translate('nas_media_syno_error') + ': ' + err;
    if (err === 'network') base += ' — ' + translate('nas_media_network_hint');
    return base;
  }

  /** Resolve the playable URL: Syno via SID, DLNA direct */
  function resolvePlayUrl(element, cb) {
    if (element.syno) { synoFileUrl(element.path, cb); return; }
    cb(null, element.url);
  }

  /* ================= discovery: active HTTP subnet scan (no UDP) =================
   * Browsers cannot send SSDP/mDNS (UDP), so discovery probes every host of
   * the local /24 over plain HTTP instead:
   *   - reachability: fetch(mode:'no-cors') resolves on ANY HTTP response
   *     (even 404) and rejects only on network failure/timeout -> alive test;
   *   - identification: plain GET reads (same $.ajax transport as the rest of
   *     the plugin) of SYNO.API.Info JSON and DLNA device.xml — works where
   *     the WebView allows cross-origin reads (TV), blocked on PC browsers.
   * Ports: 5000 = Synology DSM (http), 50001 = Synology DLNA control.
   * https :5001 is not probed (self-signed certificate always fails).
   */

  var SCAN_PORTS = [5000, 50001];
  var SCAN_TIMEOUT = 3000;      // per-probe timeout, ms
  var SCAN_CONCURRENCY = 40;    // parallel probes
  var IDENTIFY_TIMEOUT = 6000;  // per identification read, ms

  /** '192.168.1.130' / '192.168.1' / '192.168.1.' -> '192.168.1.' (null if invalid) */
  function ensurePrefix(str) {
    var m = String(str || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})/);
    if (!m) return null;
    for (var i = 1; i <= 3; i++) if (+m[i] > 255) return null;
    return m[1] + '.' + m[2] + '.' + m[3] + '.';
  }

  function isPrivatePrefix(prefix) {
    var p = String(prefix).split('.');
    var a = +p[0], b = +p[1];
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }

  function configuredSubnets() {
    var out = [];
    [serverAddress(), storeGet('nas_syno_address', 'http://192.168.1.130:5000')].forEach(function (addr) {
      var p = ensurePrefix(String(addr).replace(/^https?:\/\//i, ''));
      if (p && out.indexOf(p) === -1) out.push(p);
    });
    return out;
  }

  /** Local IPs via WebRTC host candidates (modern Chrome masks them as *.local -> ignored) */
  function webrtcSubnets(cb) {
    var subnets = [];
    var finished = false;
    var pc = null;
    var timer = setTimeout(finish, 2500);

    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { if (pc) pc.close(); } catch (e) {}
      cb(subnets);
    }

    if (typeof RTCPeerConnection === 'undefined') { finish(); return; }
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
      if (pc.createDataChannel) pc.createDataChannel('nas');
      pc.onicecandidate = function (e) {
        if (!e.candidate) { finish(); return; }
        var m = String(e.candidate.candidate || '').match(/(\d{1,3}\.){3}\d{1,3}/);
        if (m) {
          var p = ensurePrefix(m[0]);
          if (p && isPrivatePrefix(p) && subnets.indexOf(p) === -1) subnets.push(p);
        }
      };
      var offer = pc.createOffer();
      if (offer && offer.then) {
        offer.then(function (o) { return pc.setLocalDescription(o); })
          .catch(function () { finish(); });
      }
    } catch (e) { finish(); }
  }

  /** Subnet priority: override setting > WebRTC local IP > configured addresses > 192.168.1.0/24 (max 2) */
  function detectSubnets(cb) {
    var override = ensurePrefix(storeGet('nas_media_scan_subnet', ''));
    if (override) { cb([override]); return; }
    var subnets = configuredSubnets();
    webrtcSubnets(function (rtc) {
      rtc.forEach(function (p) {
        if (subnets.indexOf(p) === -1) subnets.push(p);
      });
      if (!subnets.length) subnets.push('192.168.1.');
      cb(subnets.slice(0, 2));
    });
  }

  /** Reachability probe: true = any HTTP response received, false = network error/timeout */
  function probeUrl(url, timeoutMs, cb) {
    var done = false;
    var ctrl = null;
    var timer = setTimeout(function () {
      try { if (ctrl) ctrl.abort(); } catch (e) {}
      finish(false);
    }, timeoutMs || SCAN_TIMEOUT);

    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cb(ok);
    }

    try {
      if (typeof fetch === 'undefined') { finish(false); return; }
      if (typeof AbortController !== 'undefined') ctrl = new AbortController();
      var opts = { method: 'GET', mode: 'no-cors' };
      if (ctrl) opts.signal = ctrl.signal;
      fetch(url, opts).then(function () { finish(true); }, function () { finish(false); });
    } catch (e) { finish(false); }
  }

  /** Scan every host of the given /24 prefixes on SCAN_PORTS. Returns a handle with cancel(). */
  function scanSubnets(subnets, hooks) {
    var targets = [];
    subnets.forEach(function (prefix) {
      for (var i = 1; i <= 254; i++) {
        SCAN_PORTS.forEach(function (port) {
          targets.push({ host: prefix + i, port: port });
        });
      }
    });

    var total = targets.length;
    var idx = 0, active = 0, completed = 0;
    var cancelled = false, finished = false;
    var alive = [];

    function maybeDone() {
      if (finished) return;
      if ((idx >= total || cancelled) && active === 0) {
        finished = true;
        hooks.onDone(cancelled ? 'cancelled' : 'done', alive.slice());
      }
    }

    function pump() {
      if (finished) return;
      while (!cancelled && active < SCAN_CONCURRENCY && idx < total) {
        var t = targets[idx];
        idx++; active++;
        (function (target) {
          probeUrl('http://' + target.host + ':' + target.port + '/', SCAN_TIMEOUT, function (ok) {
            active--; completed++;
            if (ok) alive.push(target);
            if (hooks.onProgress) hooks.onProgress(completed, total, alive.slice());
            pump();
            maybeDone();
          });
        })(t);
      }
      maybeDone();
    }
    pump();

    return {
      cancel: function () { cancelled = true; maybeDone(); },
      total: total
    };
  }

  /** Identification read — same $.ajax transport as the rest of the plugin */
  function readText(url, timeoutMs, cb) {
    $.ajax({
      url: url,
      type: 'GET',
      dataType: 'text',
      timeout: timeoutMs || IDENTIFY_TIMEOUT,
      success: function (text) { cb(text); },
      error: function () { cb(null); }
    });
  }

  function identifyDsm(host, cb) {
    readText('http://' + host + ':5000/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query' +
      '&query=SYNO.API.Auth%2CSYNO.FileStation.List', IDENTIFY_TIMEOUT, function (text) {
      var ok = false;
      try {
        var j = JSON.parse(text);
        ok = !!(j && j.success && j.data && j.data['SYNO.API.Auth']);
      } catch (e) {}
      cb(ok);
    });
  }

  function parseDeviceXml(text) {
    try {
      var doc = new DOMParser().parseFromString(text, 'text/xml');
      if (!doc || doc.getElementsByTagName('parsererror').length) return null;
      var root = doc.documentElement;
      if (!root || root.nodeName.toLowerCase() !== 'root') return null;
      function tag(name) {
        var n = doc.getElementsByTagName(name)[0];
        return n ? n.textContent : '';
      }
      var friendly = tag('friendlyName');
      var model = tag('modelName');
      if (!friendly && !model) return null;
      return { name: friendly || model, model: model, manufacturer: tag('manufacturer') };
    } catch (e) { return null; }
  }

  function identifyDlna(host, cb) {
    var paths = ['/desc/device.xml', '/description.xml', '/rootDesc.xml', '/DeviceDescription.xml'];
    var i = 0;
    (function next() {
      if (i >= paths.length) { cb(null); return; }
      var p = paths[i++];
      readText('http://' + host + ':50001' + p, IDENTIFY_TIMEOUT, function (text) {
        var info = text ? parseDeviceXml(text) : null;
        if (info) cb(info);
        else next();
      });
    })();
  }

  /** Group alive probes by host and identify each (DSM / DLNA). */
  function identifyDevices(alive, cb) {
    var byHost = {};
    alive.forEach(function (t) {
      if (!byHost[t.host]) byHost[t.host] = { host: t.host, ports: [], dsm: false, dlna: false, name: '', model: '' };
      if (byHost[t.host].ports.indexOf(t.port) === -1) byHost[t.host].ports.push(t.port);
    });
    var hosts = Object.keys(byHost);
    var out = [];
    var i = 0;

    (function next() {
      if (i >= hosts.length) { cb(out); return; }
      var dev = byHost[hosts[i++]];
      var tasks = [];
      if (dev.ports.indexOf(5000) !== -1) tasks.push(function (done) {
        identifyDsm(dev.host, function (ok) {
          if (ok) { dev.dsm = true; if (!dev.name) dev.name = 'Synology DSM'; }
          done();
        });
      });
      if (dev.ports.indexOf(50001) !== -1) tasks.push(function (done) {
        identifyDlna(dev.host, function (info) {
          if (info) { dev.dlna = true; dev.name = info.name; dev.model = info.model || ''; }
          done();
        });
      });
      (function run(k) {
        if (k >= tasks.length) { out.push(dev); next(); return; }
        tasks[k](function () { run(k + 1); });
      })(0);
    })();
  }

  /** Write discovered addresses into the plugin settings. Returns an applied summary array. */
  function applyDevice(dev, port) {
    var applied = [];
    if (port === 5000 || (!port && dev.dsm)) {
      Lampa.Storage.set('nas_syno_address', 'http://' + dev.host + ':5000');
      applied.push('DSM http://' + dev.host + ':5000');
    }
    if (port === 50001 || (!port && dev.dlna)) {
      Lampa.Storage.set('nas_media_server', dev.host + ':50001');
      applied.push('DLNA ' + dev.host + ':50001');
    }
    return applied;
  }

  /* ================= fuzzy title matching ================= */

  function levenshtein(a, b) {
    var matrix = [];
    var i, j;
    for (i = 0; i <= a.length; i++) matrix[i] = [i];
    for (j = 0; j <= b.length; j++) matrix[0][j] = j;
    for (i = 1; i <= a.length; i++) {
      for (j = 1; j <= b.length; j++) {
        if (a[i - 1] === b[j - 1]) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j] + 1,
            matrix[i][j - 1] + 1,
            matrix[i - 1][j - 1] + 1
          );
        }
      }
    }
    return matrix[a.length][b.length];
  }

  function cleanTitle(title) {
    return String(title)
      .replace(/\b(SDR|WEBDL|4K|2160p|480p|720p|1080p|x264|x265|HEVC|Blu-Ray|Remux|UHD|HDRip|WEBRip|WEB-DL|AVC|BDRip|Rus|Eng|Dub|AVO|Sub|Rutracker)\b/gi, '')
      .replace(/\.\d{4}\./g, '')
      .replace(/\./g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function transliterate(text) {
    var map = {
      'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'zh', 'з': 'z',
      'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
      'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
      'ы': 'y', 'э': 'e', 'ю': 'yu', 'я': 'ya',
      'і': 'i', 'ї': 'yi', 'є': 'ye', 'ґ': 'g'
    };
    return String(text).split('').map(function (ch) {
      return map[ch.toLowerCase()] || ch;
    }).join('');
  }

  function findSimilarTitles(queries, videoItems) {
    var cleaned = queries.map(function (q) { return cleanTitle(q); }).filter(Boolean);
    var translit = cleaned.map(transliterate);

    var scored = videoItems.map(function (item) {
      var title = cleanTitle(item.title);
      var best = Infinity;
      cleaned.forEach(function (q, idx) {
        if (title.indexOf(q) > -1) best = 0;
        best = Math.min(best, levenshtein(title, q));
        best = Math.min(best, levenshtein(title, translit[idx]));
      });
      return { item: item, distance: best };
    });

    scored.sort(function (a, b) { return a.distance - b.distance; });
    return scored.slice(0, 10).map(function (s) { return s.item; });
  }

  /* ================= icons ================= */

  var ICON = {
    device: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><path d="M111.7 57.1V22.2c0-1.1-.5-2.3-1.4-2.9h-.1c-.6-.4-1.2-.6-2-.6H30.9c-2 0-3.5 1.5-3.5 3.5v31.9h34.9c2.8 0 5.1 2.4 5.1 5.2v15.5h27.5V61.4c0-2.4 1.9-4.2 4.2-4.2h12.6z" fill="currentColor"/><path d="M96.8 67.6H128v33.2H96.8zM67.3 86.1h27.5v-9.2H67.3zM65.1 59.3c0-1.8-1.3-3.1-3-3.1h-56c-1.7 0-3 1.4-3 3.1v41.9h62zM0 106.1c0 1.7 1.3 3.1 3.1 3.1h62.2c1.7 0 3.1-1.3 3.1-3.1v-2.9H0zM125.8 59.3H99c-1.2 0-2.2.9-2.2 2.2v4.1H128v-4.1c0-1.3-.9-2.2-2.2-2.2zm-9.4 4.1h-7.9c-.6 0-1-.4-1-1s.4-1 1-1h7.9c.6 0 1 .4 1 1s-.4 1-1 1zm3.8 0h-.4c-.6 0-1-.4-1-1s.4-1 1-1h.4c.6 0 1 .4 1 1s-.4 1-1 1zM96.8 107.1c0 1.2.9 2.2 2.2 2.2h26.8c1.2 0 2.2-1 2.2-2.2V103H96.8zm11.6-2h7.9c.6 0 1 .4 1 1s-.4 1-1 1h-7.9c-.6 0-1-.4-1-1s.4-1 1-1zM81.7 93.7H78v-5.6H67.3v7.6h14.3c.6 0 1-.4 1-1s-.4-1-.9-1z" fill="currentColor"/></svg>',
    folder: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 408 408"><path d="M372 88.661H206.32l-33-39.24a5.001 5.001 0 0 0-4-1.8H36c-19.956.198-36.023 16.443-36 36.4v240c-.001 19.941 16.06 36.163 36 36.36h336c19.94-.197 36.001-16.419 36-36.36v-199c.001-19.941-16.06-36.162-36-36.36z" fill="currentColor"/></svg>',
    video: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 477.867 477.867"><path d="M238.933 0C106.974 0 0 106.974 0 238.933s106.974 238.933 238.933 238.933 238.933-106.974 238.933-238.933C477.726 107.033 370.834.141 238.933 0zm100.624 246.546a17.068 17.068 0 0 1-7.662 7.662v.085L195.362 322.56c-8.432 4.213-18.682.794-22.896-7.638a17.061 17.061 0 0 1-1.8-7.722V170.667c-.004-9.426 7.633-17.07 17.059-17.075a17.068 17.068 0 0 1 7.637 1.8l136.533 68.267c8.436 4.204 11.867 14.451 7.662 22.887z" fill="currentColor"/></svg>',
    audio: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path fill="currentColor" d="M378.409 0H208.294h-13.175l-9.314 9.314L57.016 138.102l-9.314 9.314v13.176v265.513c0 47.361 38.528 85.896 85.896 85.896h244.811c47.36 0 85.888-38.535 85.888-85.896V85.895C464.298 38.528 425.769 0 378.409 0zM432.493 426.104c0 29.877-24.214 54.092-54.084 54.092H133.598c-29.878 0-54.092-24.215-54.092-54.092V160.591h83.717c24.885 0 45.07-20.179 45.07-45.07V31.804h170.116c29.87 0 54.084 24.214 54.084 54.091v426.104z"/><path fill="currentColor" d="M288.59 223.362c-22.63-10.927-41.75-35.596-41.75-35.596v16.429v85.565c-7.062-2.598-15.417-3.365-24.029-1.704-20.674 3.972-34.908 20.283-31.801 36.412 3.107 16.136 22.382 25.988 43.052 22.001 18.356-3.533 31.605-16.786 32.174-31.015h.112V246.626c59.377 7.254 49.623 49.281 45.517 61.604 6.886-17.898-11.305-45.014-50.795-63.868z"/></svg>',
    photo: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 489.4 489.4"><path fill="currentColor" d="M0 437.8c0 28.5 23.2 51.6 51.6 51.6h386.2c28.5 0 51.6-23.2 51.6-51.6V51.6c0-28.5-23.2-51.6-51.6-51.6H51.6C23.1 0 0 23.2 0 51.6v386.2zm437.8 27.1H51.6c-14.9 0-27.1-12.2-27.1-27.1v-64.5l92.8-92.8 79.3 79.3c4.8 4.8 12.5 4.8 17.3 0l143.2-143.2 107.8 107.8v113.4c0 14.9-12.2 27.1-27.1 27.1zM51.6 24.5h386.2c14.9 0 27.1 12.2 27.1 27.1v238.1l-99.2-99.1c-4.8-4.8-12.5-4.8-17.3 0L205.2 333.8l-79.3-79.3c-4.8-4.8-12.5-4.8-17.3 0l-84.1 84.1v-287C24.5 36.7 36.7 24.5 51.6 24.5z"/><path fill="currentColor" d="M151.7 196.1c34.4 0 62.3-28 62.3-62.3s-28-62.3-62.3-62.3-62.3 28-62.3 62.3 27.9 62.3 62.3 62.3zm0-99.6c20.9 0 37.8 17 37.8 37.8s-17 37.8-37.8 37.8-37.8-17-37.8-37.8 16.9-37.8 37.8-37.8z"/></svg>',
    menu: '<svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M256 0C114.833 0 0 114.833 0 256s114.833 256 256 256 256-114.833 256-256S397.167 0 256 0Zm0 472.341c-119.275 0-216.341-97.066-216.341-216.341S136.725 39.659 256 39.659c119.295 0 216.341 97.066 216.341 216.341S375.275 472.341 256 472.341z"/><circle cx="160" cy="250" r="60" fill="currentColor"/><circle cx="320" cy="150" r="60" fill="currentColor"/><circle cx="320" cy="350" r="60" fill="currentColor"/><path fill="currentColor" d="M35 135h270v30H35zm175.782 100h270v30h-270zM35 335h270v30H35z"/></svg>',
    scan: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path fill="currentColor" d="M416 208c0 45.9-14.9 88.3-40 122.7L502.6 457.4c12.5 12.5 12.5 32.8 0 45.3s-32.8 12.5-45.3 0L330.7 376c-34.4 25.2-76.8 40-122.7 40C93.1 416 0 322.9 0 208S93.1 0 208 0s208 93.1 208 208zM208 352c79.5 0 144-64.5 144-144s-64.5-144-144-144S64 128.5 64 208s64.5 144 144 144z"/></svg>',
    play: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><circle cx="64" cy="64" r="56" stroke="white" stroke-width="16" fill="none"/><path d="M90.5 64.3827L50 87.7654L50 41L90.5 64.3827Z" fill="white"/></svg>'
  };

  var BG_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAZCAYAAABD2GxlAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAHASURBVHgBlZaLrsMgDENXxAf3/9XHFdXNZLm2YZHQymPk4CS0277v9+ffrut62nEcn/M8nzb69cxj6le1+75f/RqrZ9fatm3F9wwMR7yhawilNke4Gis/7j9srQbdaVFBnkcQ1WrfgmIIBcTrvgqqsCiTzvpOQbUnAykVW4VVqZXyyDllYFSKx9QaVrO7nGJIB63g+FAq/xhcHWBYdwCsmAtvFZUKE0MlVZWCT4idOlyhTp3K35R/6Nzlq0uBnsKWlEzgSh1VGJxv6rmpXMO7EK+XWUPnDFRWqitQFeY2UyZVryuWlI8ulLgGf19FooAUwC9gCWLcwzWPb7Wa60qdlZxjx6ooUuUqVQsK+y1VoAJyBeJAVsLJeYmg/RIXdG2kPhwYPBUQQyYF0XC8lwP3MTCrYAXB88556peCbUUZV7WccwkUQfCZC4PXdA5hKhSVgythZqjZM0J39w5m8BRadKAcrsIpNZsLIYdOqcZ9hExhZ1MH+QL+ciFzXzmYhZr/M6yUUwp2dp5U4naZDwAF5JRSefdScJZ3SkU0nl8xpaAy+7ml1EqvMXSs1HRrZ9bc3eZUSXmGa/mdyjbmqyX7A9RaYQa9IRJ0AAAAAElFTkSuQmCC';

  /** ActivitySlide of the browser component, captured when Find NAS is opened (for native refresh) */
  var browserSlide = null;

  /* ================= browser component (menu -> NAS Media) ================= */

  function BrowserComponent(object) {
    var html = Lampa.Template.js('nas_media_main');
    var head = html.find('.nas-media-main__head');
    var body = html.find('.nas-media-main__body');
    var scroll, tree = null, photo = null;
    var servers = [];
    var mode = 'servers'; // 'servers' | 'browse'
    var self = this;

    this.create = function () {
      this.activity.loader(true);
      scroll = new Lampa.Scroll({ mask: true, over: true });
      scroll.minus(head);
      body.append(scroll.render(true));
      this.drawServers();
      this.activity.loader(false);
    };

    /* ----- server list: configured DLNA + Syno API (+ Tizen native) ----- */

    this.drawServers = function () {
      mode = 'servers';
      tree = null;
      servers = [];

      var conf = serverAddress();
      if (conf) {
        servers.push({
          name: conf,
          address: conf,
          control: controlOf(conf),
          source: 'config'
        });
      }

      if (window.serviceProvider) {
        try {
          var finder = window.serviceProvider.getDeviceFinder();
          var list = finder.getDeviceList('MEDIAPROVIDER') || [];
          list.forEach(function (d) {
            servers.push({ name: d.name, address: d.ipAddress, native: d, source: 'tizen' });
          });
        } catch (e) {
          console.log('NASMedia', 'allshare error', e.message);
        }
      }

      var scfg = synoConfig();
      if (scfg.enabled) {
        servers.push({
          name: scfg.address.replace(/^https?:\/\//, '') + ' (Syno API)',
          address: scfg.address.replace(/^https?:\/\//, ''),
          syno: true,
          source: 'syno'
        });
      }

      drawServerCards.call(this);
    };

    function drawServerCards() {
      scroll.clear();
      scroll.reset();

      // auto-discovery card (active HTTP subnet scan — always available)
      var scanCard = Lampa.Template.js('nas_media_device');
      scanCard.find('.nas-media-device__icon').html(ICON.scan);
      scanCard.find('.nas-media-device__name').text(translate('nas_media_find'));
      scanCard.find('.nas-media-device__ip').text(translate('nas_media_find_desc'));
      scanCard.on('hover:enter', function () {
        browserSlide = self.activity; // remembered for native refresh after discovery apply
        Lampa.Activity.push({
          url: '',
          title: translate('nas_media_find'),
          component: PLUGIN_ID + '_discovery',
          page: 1
        });
      });
      scanCard.on('hover:focus', function () { scroll.update(scanCard); });
      scroll.append(scanCard);

      if (!servers.length) {
        var empty = new Lampa.Empty({ descr: translate('nas_media_no_servers') });
        scroll.append(empty.render(true));
        drawHead();
        if (self.activity) self.activity.toggle();
        return;
      }

      servers.forEach(function (server) {
        var item = Lampa.Template.js('nas_media_device');
        item.find('.nas-media-device__name').text(server.name);
        item.find('.nas-media-device__ip').text(server.address);
        item.on('hover:enter', function () {
          tree = {
            server: server,
            stack: [{
              id: server.syno ? synoConfig().root : '0',
              title: '/',
              raw: server.native ? server.native.rootFolder : null
            }]
          };
          mode = 'browse';
          displayFolder();
        });
        item.on('hover:focus', function () { scroll.update(item); });
        scroll.append(item);
      });

      drawHead();
      if (self.activity) self.activity.toggle();
    }

    /* ----- folder browsing (DLNA direct / Tizen native / Syno API) ----- */

    function displayFolder() {
      var current = tree.stack[tree.stack.length - 1];
      drawLoading(translate('loading'));

      if (tree.server.syno) {
        synoList(current.id, function (err, items) {
          if (err) {
            Lampa.Noty.show(synoErrorText(err), { time: 10000 });
            back();
            return;
          }
          drawFolder(items);
        });
      } else if (tree.server.native) {
        try {
          tree.server.native.browse(current.raw, 0, 100, function (elems) {
            drawFolder((elems || []).map(normalizeNative));
          }, function () {
            notifyConnectFail();
            back();
          });
        } catch (e) {
          notifyConnectFail();
          back();
        }
      } else {
        soapBrowse(tree.server.control, current.id, function (items) {
          drawFolder(items);
        }, function () {
          notifyConnectFail();
          back();
        });
      }
    }

    function drawFolder(items) {
      scroll.clear();
      scroll.reset();

      var folders = items.filter(function (a) { return a.kind === 'folder'; });
      var files = items.filter(function (a) { return a.kind !== 'folder'; });

      folders.forEach(function (element) {
        var item = Lampa.Template.js('nas_media_folder');
        item.find('.nas-media-device__name').text(element.title);
        item.on('hover:enter', function () {
          tree.stack.push({ id: element.id, title: element.title, raw: element.raw });
          displayFolder();
        });
        item.on('hover:focus', function () { scroll.update(item); });
        scroll.append(item);
      });

      if (files.length) {
        var spl = $('<div class="nas-media-main__split"></div>').text(translate('title_files'));
        scroll.append(spl);

        files.forEach(function (element) {
          var item = Lampa.Template.js('nas_media_file');
          var icon = ICON[element.kind] || ICON.video;
          var info = [];
          if (element.resolution) info.push(element.resolution);
          if (element.duration) info.push(element.duration);
          if (element.size) info.push(Lampa.Utils.bytesToSize(element.size));

          item.find('.nas-media-file__icon').html(icon);
          item.find('.nas-media-file__name').text(element.title);
          item.find('.nas-media-file__size').text(info.join(' '));

          item.on('hover:enter', function () { openFile(element); });
          item.on('hover:focus', function () { scroll.update(item); });
          scroll.append(item);
        });
      }

      if (!items.length) {
        var emptyRow = $('<div class="nas-media-loading"><div class="nas-media-loading__title"></div></div>');
        emptyRow.find('.nas-media-loading__title').text(translate('nas_media_empty_folder'));
        scroll.append(emptyRow);
      }

      drawHead();
      if (self.activity) self.activity.toggle();
    }

    function openFile(element) {
      resolvePlayUrl(element, function (err, url) {
        if (err || !url) {
          Lampa.Noty.show(synoErrorText(err || 'no url'), { time: 10000 });
          return;
        }
        playOrShow(element, url);
      });
    }

    function playOrShow(element, url) {
      if (element.kind === 'photo') {
        if (photo) return;
        photo = document.createElement('img');
        photo.src = url;
        photo.style.width = '100%';
        photo.style.height = '100%';
        photo.style.objectFit = 'contain';
        photo.style.position = 'absolute';
        photo.style.top = '0';
        photo.style.left = '0';
        photo.style.zIndex = '1000';
        photo.style.backgroundColor = 'black';
        document.getElementsByTagName('body')[0].appendChild(photo);
        return;
      }

      if (element.kind === 'video' || element.kind === 'audio') {
        var video = { title: element.title, url: url };
        Lampa.Player.play(video);
        Lampa.Player.playlist([video]);
        return;
      }

      Lampa.Noty.show(translate('nas_media_unsupported'));
    }

    /* ----- header / loading / back ----- */

    function drawHead() {
      head.empty();
      var nav = [];

      if (mode === 'browse' && tree) {
        var deviceItem = $('<div class="nas-media-head__device"></div>');
        deviceItem.html(ICON.device + '<span></span>');
        deviceItem.find('span').text(tree.server.name);
        nav.push(deviceItem);

        tree.stack.forEach(function (folder) {
          if (folder.id === '0' || folder.title === '/') return;
          nav.push($('<div class="nas-media-head__folder"></div>').text(folder.title));
        });
      } else {
        var allItem = $('<div class="nas-media-head__device"></div>');
        allItem.html(ICON.device + '<span></span>');
        allItem.find('span').text(translate('nas_media_all_devices') + '  ·  v' + VERSION);
        nav.push(allItem);
      }

      nav.forEach(function (el, i) {
        if (i > 0) head.append($('<div class="nas-media-head__split"></div>'));
        head.append(el);
      });
    }

    function drawLoading(text) {
      scroll.clear();
      scroll.reset();
      Lampa.Controller.clear();
      var load = Lampa.Template.js('nas_media_loading');
      load.find('.nas-media-loading__title').text(text);
      scroll.append(load);
    }

    function back() {
      if (photo) {
        photo.remove();
        photo = null;
        return;
      }
      if (mode === 'browse' && tree) {
        if (tree.stack.length > 1) {
          tree.stack.pop();
          displayFolder();
        } else {
          self.drawServers();
        }
        return;
      }
      Lampa.Activity.backward();
    }

    this.back = back;

    this.start = function () {
      if (Lampa.Activity.active() && Lampa.Activity.active().activity !== this.activity) return;
      // NOTE: never call drawServers() here — Lampa's ActivitySlide.toggle()
      // re-enters start() when is_started, so start→drawServers→toggle→start
      // would recurse infinitely (v2.1.0 bug, fixed in v2.1.1). Server-list
      // refresh after discovery uses activity.refresh() instead (see applyAndBack).
      this.background();
      var _this = this;
      Lampa.Controller.add('content', {
        invisible: true,
        toggle: function () {
          Lampa.Controller.collectionSet(html);
          Lampa.Controller.collectionFocus(false, html);
        },
        left: function () {
          if (Navigator.canmove('left')) Navigator.move('left');
          else Lampa.Controller.toggle('menu');
        },
        up: function () {
          if (Navigator.canmove('up')) Navigator.move('up');
          else Lampa.Controller.toggle('head');
        },
        right: function () { Navigator.move('right'); },
        down: function () { Navigator.move('down'); },
        back: function () { _this.back(); }
      });
      Lampa.Controller.toggle('content');
    };

    this.background = function () {
      Lampa.Background.immediately(BG_IMAGE);
    };

    this.pause = function () {};
    this.stop = function () {};

    this.render = function () { return html; };

    this.destroy = function () {
      if (photo) { photo.remove(); photo = null; }
      if (scroll) scroll.destroy();
      html.remove();
    };
  }

  /* ================= search component (full card -> NAS button) ================= */

  function SearchComponent(object) {
    var html = Lampa.Template.js('nas_media_main');
    var head = html.find('.nas-media-main__head');
    var body = html.find('.nas-media-main__body');
    var scroll;
    var self = this;

    this.create = function () {
      this.activity.loader(true);
      scroll = new Lampa.Scroll({ mask: true, over: true });
      scroll.minus(head);
      body.append(scroll.render(true));

      head.empty();
      var titleChip = $('<div class="nas-media-head__device"></div>');
      titleChip.html(ICON.device + '<span></span>');
      titleChip.find('span').text(translate('nas_media_title'));
      head.append(titleChip);

      runSearch(this);
      return this.render();
    };

    function showEmpty(text) {
      scroll.clear();
      scroll.reset();
      var empty = new Lampa.Empty({ descr: text });
      scroll.append(empty.render(true));
      if (self.activity) self.activity.toggle();
    }

    function runSearch(component) {
      var movie = object.movie || {};
      var queries = [object.search, object.search_one, object.search_two].filter(Boolean);
      var conf = serverAddress();

      function trySynoFallback() {
        if (!synoEnabled()) {
          showEmpty(translate('nas_media_no_results'));
          return;
        }
        synoList(synoConfig().root, function (err, items) {
          component.activity.loader(false);
          if (err) {
            Lampa.Noty.show(synoErrorText(err), { time: 10000 });
            showEmpty(translate('nas_media_no_results'));
            return;
          }
          var svideos = items.filter(function (a) { return a.kind === 'video'; });
          var sbest = findSimilarTitles(queries, svideos);
          if (!sbest.length) {
            showEmpty(translate('nas_media_no_results'));
            return;
          }
          renderResults(component, sbest, movie);
        });
      }

      if (!conf) {
        if (synoEnabled()) { trySynoFallback(); return; }
        component.activity.loader(false);
        showEmpty(translate('nas_media_no_server'));
        return;
      }

      var control = controlOf(conf);
      var folderPath = storeGet('nas_media_folder', '');

      walkToFolder(control, folderPath, function (folderId) {
        if (folderId === null) {
          component.activity.loader(false);
          if (synoEnabled()) { trySynoFallback(); return; }
          showEmpty(translate('nas_media_folder_not_found') + ' "' + folderPath + '"');
          return;
        }
        soapBrowse(control, folderId, function (items) {
          component.activity.loader(false);
          var videos = items.filter(function (a) { return a.kind === 'video'; });
          var best = findSimilarTitles(queries, videos);
          if (!best.length) {
            trySynoFallback();
            return;
          }
          renderResults(component, best, movie);
        }, function () {
          component.activity.loader(false);
          if (synoEnabled()) { trySynoFallback(); return; }
          notifyConnectFail();
          showEmpty(translate('nas_media_connect_fail'));
        });
      });
    }

    function walkToFolder(control, path, cb) {
      var segments = String(path || '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (!segments.length) { cb('0'); return; }

      var currentId = '0';
      var idx = 0;

      function step() {
        if (idx >= segments.length) { cb(currentId); return; }
        soapBrowse(control, currentId, function (items) {
          var seg = segments[idx];
          var found = items.find(function (a) {
            return a.kind === 'folder' && a.title === seg;
          });
          if (!found) { cb(null); return; }
          currentId = found.id;
          idx++;
          step();
        }, function () { cb(null); });
      }
      step();
    }

    function renderResults(component, items, movie) {
      scroll.clear();
      scroll.reset();

      var viewed = Lampa.Storage.cache('nas_media_viewed', 5000, []);

      items.forEach(function (element) {
        var hash = Lampa.Utils.hash((movie.original_title || movie.title || '') + element.title);
        var view = Lampa.Timeline.view(hash);
        var hashFile = Lampa.Utils.hash(element.title + (movie.original_title || ''));

        var item = Lampa.Template.get('nas_media_source', {
          title: element.title,
          quality: element.resolution || '',
          info: element.duration ? ' / ' + element.duration : ''
        });

        item.addClass('video--stream');
        item.append(Lampa.Timeline.render(view));
        if (viewed.indexOf(hashFile) !== -1) {
          item.append('<div class="torrent-item__viewed">' + Lampa.Template.get('icon_star', {}, true) + '</div>');
        }

        item.on('hover:enter', function () {
          if (movie.id) Lampa.Favorite.add('history', movie, 100);

          resolvePlayUrl(element, function (err, url) {
            if (err || !url) {
              Lampa.Noty.show(translate('nas_media_connect_fail'), { time: 6000 });
              return;
            }
            var first = {
              url: url,
              title: (movie.title ? movie.title + ' / ' : '') + element.title,
              timeline: view
            };
            Lampa.Player.play(first);
            Lampa.Player.playlist([first]);

            if (viewed.indexOf(hashFile) === -1) {
              viewed.push(hashFile);
              Lampa.Storage.set('nas_media_viewed', viewed);
              item.append('<div class="torrent-item__viewed">' + Lampa.Template.get('icon_star', {}, true) + '</div>');
            }
          });
        });
        item.on('hover:focus', function (e) { scroll.update($(e.target), true); });

        scroll.append(item);
      });

      if (self.activity) self.activity.toggle();
      component.start();
    }

    this.start = function () {
      if (Lampa.Activity.active() && Lampa.Activity.active().activity !== this.activity) return;
      Lampa.Controller.add('content', {
        invisible: true,
        toggle: function () {
          Lampa.Controller.collectionSet(scroll.render());
          Lampa.Controller.collectionFocus(false, scroll.render());
        },
        left: function () {
          if (Navigator.canmove('left')) Navigator.move('left');
          else Lampa.Controller.toggle('menu');
        },
        up: function () {
          if (Navigator.canmove('up')) Navigator.move('up');
          else Lampa.Controller.toggle('head');
        },
        right: function () { Navigator.move('right'); },
        down: function () { Navigator.move('down'); },
        back: function () { Lampa.Activity.backward(); }
      });
      Lampa.Controller.toggle('content');
    };

    this.back = function () { Lampa.Activity.backward(); };
    this.pause = function () {};
    this.stop = function () {};
    this.render = function () { return html; };
    this.destroy = function () {
      if (scroll) scroll.destroy();
      html.remove();
    };
  }

  /* ================= discovery component (NAS Media -> Find NAS) ================= */

  function DiscoveryComponent(object) {
    var html = Lampa.Template.js('nas_media_main');
    var head = html.find('.nas-media-main__head');
    var body = html.find('.nas-media-main__body');
    var scroll, self = this;
    var scanCtl = null;
    var scanning = false;
    var scanGen = 0;

    this.create = function () {
      this.activity.loader(true);
      scroll = new Lampa.Scroll({ mask: true, over: true });
      scroll.minus(head);
      body.append(scroll.render(true));
      drawHead();
      showIntro();
      this.activity.loader(false);
    };

    function drawHead() {
      head.empty();
      var chip = $('<div class="nas-media-head__device"></div>');
      chip.html(ICON.scan + '<span></span>');
      chip.find('span').text(translate('nas_media_find') + '  ·  v' + VERSION);
      head.append(chip);
    }

    function showIntro() {
      scanning = false;
      scroll.clear();
      scroll.reset();

      detectSubnets(function (subnets) {
        var startCard = Lampa.Template.js('nas_media_device');
        startCard.find('.nas-media-device__icon').html(ICON.scan);
        startCard.find('.nas-media-device__name').text(translate('nas_media_scan_start'));
        startCard.find('.nas-media-device__ip').text(subnets.join('  ') + ' · ' + translate('nas_media_scan_ports'));
        startCard.on('hover:enter', function () { startScan(subnets); });
        startCard.on('hover:focus', function () { scroll.update(startCard); });
        scroll.append(startCard);

        if (location.protocol === 'https:') {
          scroll.append($('<div class="nas-media-main__split"></div>').text(translate('nas_media_scan_https')));
        }

        var cache = storeGet('nas_media_discovered', []);
        if (cache && cache.length) {
          scroll.append($('<div class="nas-media-main__split"></div>').text(translate('nas_media_scan_cached')));
          cache.forEach(function (dev) { renderDeviceCards(dev); });
        }

        if (self.activity) self.activity.toggle();
      });
    }

    function startScan(subnets) {
      if (location.protocol === 'https:') {
        Lampa.Noty.show(translate('nas_media_scan_https'), { time: 8000 });
        return;
      }
      if (typeof fetch === 'undefined') {
        Lampa.Noty.show(translate('nas_media_scan_nofetch'), { time: 8000 });
        return;
      }
      scanning = true;
      var gen = ++scanGen;
      scroll.clear();
      scroll.reset();

      var status = $('<div class="nas-media-loading"><div class="nas-media-loading__title"></div></div>');
      var liveBox = $('<div></div>');
      scroll.append(status);
      scroll.append(liveBox);

      var lastAlive = -1;
      scanCtl = scanSubnets(subnets, {
        onProgress: function (done, total, alive) {
          if (gen !== scanGen) return;
          status.find('.nas-media-loading__title').text(
            translate('nas_media_scanning') + '… ' + done + '/' + total +
            ' · ' + translate('nas_media_found') + ': ' + alive.length);
          if (alive.length !== lastAlive) {
            lastAlive = alive.length;
            renderLive(liveBox, alive);
          }
        },
        onDone: function (reason, alive) {
          if (gen !== scanGen) return;
          scanning = false;
          scanCtl = null;
          if (reason === 'cancelled') { showIntro(); return; }
          finishScan(alive, status, liveBox);
        }
      });

      if (self.activity) self.activity.toggle();
    }

    function renderLive(box, alive) {
      box.empty();
      var byHost = {};
      alive.forEach(function (t) {
        if (!byHost[t.host]) byHost[t.host] = [];
        if (byHost[t.host].indexOf(t.port) === -1) byHost[t.host].push(t.port);
      });
      Object.keys(byHost).forEach(function (host) {
        var row = $('<div class="nas-media-file"><div class="nas-media-file__body">' +
          '<div class="nas-media-file__name"></div>' +
          '<div class="nas-media-file__size"></div></div></div>');
        row.find('.nas-media-file__name').text(host);
        row.find('.nas-media-file__size').text(byHost[host].sort().join(', '));
        box.append(row);
      });
    }

    function finishScan(alive, status, liveBox) {
      if (!alive.length) {
        scroll.clear();
        scroll.reset();
        scroll.append($('<div class="nas-media-main__split"></div>').text(translate('nas_media_scan_none')));
        scroll.append($('<div class="nas-media-main__split"></div>').text(translate('nas_media_scan_hint')));
        addAgainCard();
        if (self.activity) self.activity.toggle();
        return;
      }

      status.find('.nas-media-loading__title').text(translate('nas_media_identifying') + '…');
      liveBox.empty();

      identifyDevices(alive, function (devices) {
        try {
          Lampa.Storage.set('nas_media_discovered', devices.map(function (d) {
            return { host: d.host, ports: d.ports, dsm: d.dsm, dlna: d.dlna, name: d.name, model: d.model };
          }));
        } catch (e) {}

        scroll.clear();
        scroll.reset();
        devices.forEach(renderDeviceCards);
        addAgainCard();
        if (self.activity) self.activity.toggle();
      });
    }

    /** One card per action: identified services + manual cards for unidentified alive ports */
    function renderDeviceCards(dev) {
      if (dev.dsm || dev.dlna) {
        var badges = [];
        if (dev.dsm) badges.push('DSM');
        if (dev.dlna) badges.push('DLNA');
        var card = Lampa.Template.js('nas_media_device');
        card.find('.nas-media-device__icon').html(ICON.device);
        card.find('.nas-media-device__name').text(dev.name || dev.host);
        card.find('.nas-media-device__ip').text(dev.host + ' · ' + badges.join(' + ') + (dev.model ? ' · ' + dev.model : ''));
        card.on('hover:enter', function () { applyAndBack(dev, null); });
        card.on('hover:focus', function () { scroll.update(card); });
        scroll.append(card);
      }

      dev.ports.forEach(function (port) {
        if (port === 5000 && dev.dsm) return;
        if (port === 50001 && dev.dlna) return;
        var manual = Lampa.Template.js('nas_media_device');
        manual.find('.nas-media-device__icon').html(ICON.device);
        manual.find('.nas-media-device__name').text(dev.host + ':' + port);
        manual.find('.nas-media-device__ip').text(
          translate('nas_media_unidentified') + ' — ' +
          (port === 5000 ? translate('nas_media_use_as_dsm') : translate('nas_media_use_as_dlna')));
        manual.on('hover:enter', function () { applyAndBack(dev, port); });
        manual.on('hover:focus', function () { scroll.update(manual); });
        scroll.append(manual);
      });
    }

    function applyAndBack(dev, port) {
      var applied = applyDevice(dev, port);
      if (!applied.length) {
        Lampa.Noty.show(translate('nas_media_connect_fail'), { time: 6000 });
        return;
      }
      Lampa.Noty.show(translate('nas_media_applied') + ': ' + applied.join('; '), { time: 6000 });
      // Refresh the underlying server list via Lampa's native mechanism:
      // activity.refresh() -> on resume Activity.replace() -> fresh create()
      // reads the new settings. (Never redraw from within start() — see NOTE there.)
      if (browserSlide && browserSlide.refresh) browserSlide.refresh();
      Lampa.Activity.backward();
    }

    function addAgainCard() {
      var again = Lampa.Template.js('nas_media_device');
      again.find('.nas-media-device__icon').html(ICON.scan);
      again.find('.nas-media-device__name').text(translate('nas_media_scan_again'));
      again.find('.nas-media-device__ip').text('');
      again.on('hover:enter', function () { showIntro(); });
      again.on('hover:focus', function () { scroll.update(again); });
      scroll.append(again);
    }

    this.back = function () {
      if (scanning) {
        scanGen++;
        scanning = false;
        if (scanCtl) { scanCtl.cancel(); scanCtl = null; }
        Lampa.Noty.show(translate('nas_media_scan_cancelled'), { time: 4000 });
        showIntro();
        return;
      }
      Lampa.Activity.backward();
    };

    this.start = function () {
      if (Lampa.Activity.active() && Lampa.Activity.active().activity !== this.activity) return;
      this.background();
      var _this = this;
      Lampa.Controller.add('content', {
        invisible: true,
        toggle: function () {
          Lampa.Controller.collectionSet(html);
          Lampa.Controller.collectionFocus(false, html);
        },
        left: function () {
          if (Navigator.canmove('left')) Navigator.move('left');
          else Lampa.Controller.toggle('menu');
        },
        up: function () {
          if (Navigator.canmove('up')) Navigator.move('up');
          else Lampa.Controller.toggle('head');
        },
        right: function () { Navigator.move('right'); },
        down: function () { Navigator.move('down'); },
        back: function () { _this.back(); }
      });
      Lampa.Controller.toggle('content');
    };

    this.background = function () {
      Lampa.Background.immediately(BG_IMAGE);
    };

    this.pause = function () {};
    this.stop = function () {};
    this.render = function () { return html; };
    this.destroy = function () {
      scanGen++;
      scanning = false;
      if (scanCtl) { scanCtl.cancel(); scanCtl = null; }
      if (scroll) scroll.destroy();
      html.remove();
    };
  }

  /* ================= plugin bootstrap ================= */

  function startPlugin() {
    window.plugin_nas_media = true;

    Lampa.Lang.add({
      nas_media_title: {
        en: 'NAS Media', ru: 'NAS Media', uk: 'NAS Media', zh: 'NAS Media'
      },
      nas_media_all_devices: {
        en: 'All devices', ru: 'Все устройства', uk: 'Усі пристрої', zh: '所有设备'
      },
      nas_media_no_servers: {
        en: 'No sources configured. Set the DLNA server address or Synology username/password in the plugin settings.',
        ru: 'Источники не настроены. Укажите адрес DLNA-сервера или логин/пароль Synology в настройках плагина.',
        uk: 'Джерела не налаштовано. Вкажіть адресу DLNA-сервера або логін/пароль Synology в налаштуваннях плагіна.',
        zh: '未配置来源。请在插件设置中填写 DLNA 服务器地址或 Synology 用户名/密码。'
      },
      nas_media_connect_fail: {
        en: 'Failed to connect to the NAS. Check the address in the plugin settings (DLNA port is 50001, DSM is http://NAS:5000).',
        ru: 'Не удалось подключиться к NAS. Проверьте адрес в настройках плагина (порт DLNA — 50001, DSM — http://NAS:5000).',
        uk: 'Не вдалося підключитися до NAS. Перевірте адресу в налаштуваннях плагіна (порт DLNA — 50001, DSM — http://NAS:5000).',
        zh: '无法连接到 NAS。请检查插件设置中的地址（DLNA 端口为 50001，DSM 为 http://NAS:5000）。'
      },
      nas_media_empty_folder: {
        en: 'Folder is empty', ru: 'Папка пуста', uk: 'Папка порожня', zh: '文件夹为空'
      },
      nas_media_no_server: {
        en: 'Set the DLNA server address or Synology credentials in the plugin settings',
        ru: 'Укажите адрес DLNA-сервера или данные Synology в настройках плагина',
        uk: 'Вкажіть адресу DLNA-сервера або дані Synology в налаштуваннях плагіна',
        zh: '请在插件设置中填写 DLNA 服务器地址或 Synology 凭据'
      },
      nas_media_folder_not_found: {
        en: 'Folder not found:', ru: 'Папка не найдена:', uk: 'Папку не знайдено:', zh: '找不到文件夹:'
      },
      nas_media_no_results: {
        en: 'No matching video files found on the NAS',
        ru: 'На NAS не найдено подходящих видеофайлов',
        uk: 'На NAS не знайдено відповідних відеофайлів',
        zh: '在 NAS 上未找到匹配的视频文件'
      },
      nas_media_unsupported: {
        en: 'Unsupported file type', ru: 'Неподдерживаемый тип файла', uk: 'Непідтримуваний тип файлу', zh: '不支持的文件类型'
      },
      nas_media_syno_error: {
        en: 'Synology API error', ru: 'Ошибка API Synology', uk: 'Помилка API Synology', zh: 'Synology API 错误'
      },
      nas_media_network_hint: {
        en: 'use http://NAS:5000 (not https :5001 with a self-signed certificate); PC browsers also block direct NAS calls (CORS/local-network permission), TV WebViews usually allow them',
        ru: 'используйте http://NAS:5000 (а не https :5001 с самоподписанным сертификатом); ПК-браузеры также блокируют прямые запросы к NAS (CORS/разрешение на локальную сеть), на TV WebView обычно разрешены',
        uk: 'використовуйте http://NAS:5000 (а не https :5001 з самопідписаним сертифікатом); ПК-браузери також блокують прямі запити до NAS (CORS/дозвіл на локальну мережу), на TV WebView зазвичай дозволені',
        zh: '请使用 http://NAS:5000（不要使用带自签名证书的 https :5001）；PC 浏览器还会阻止直接访问 NAS（CORS/本地网络权限），TV WebView 通常允许'
      },
      nas_media_find: {
        en: 'Find NAS', ru: 'Найти NAS', uk: 'Знайти NAS', zh: '查找 NAS'
      },
      nas_media_find_desc: {
        en: 'Auto-discovery — scan the local network',
        ru: 'Автопоиск — сканирование локальной сети',
        uk: 'Автовиявлення — сканування локальної мережі',
        zh: '自动发现 — 扫描本地网络'
      },
      nas_media_scan_start: {
        en: 'Start scanning', ru: 'Начать сканирование', uk: 'Почати сканування', zh: '开始扫描'
      },
      nas_media_scan_ports: {
        en: 'ports 5000 (DSM) + 50001 (DLNA)',
        ru: 'порты 5000 (DSM) + 50001 (DLNA)',
        uk: 'порти 5000 (DSM) + 50001 (DLNA)',
        zh: '端口 5000（DSM）+ 50001（DLNA）'
      },
      nas_media_scanning: {
        en: 'Scanning', ru: 'Сканирование', uk: 'Сканування', zh: '扫描中'
      },
      nas_media_found: {
        en: 'found', ru: 'найдено', uk: 'знайдено', zh: '已发现'
      },
      nas_media_identifying: {
        en: 'Identifying devices', ru: 'Определение устройств', uk: 'Визначення пристроїв', zh: '正在识别设备'
      },
      nas_media_scan_none: {
        en: 'No devices found on the scanned subnet.',
        ru: 'В сканируемой подсети устройства не найдены.',
        uk: 'У сканованій підмережі пристроїв не знайдено.',
        zh: '在扫描的子网中未发现设备。'
      },
      nas_media_scan_hint: {
        en: 'Check: the Lampa page must be loaded over http (not https); the browser must allow local network access (Chrome: site settings → Local network access); on a PC browser responses cannot be read (CORS) — full identification works on the TV.',
        ru: 'Проверьте: страница Lampa должна быть загружена по http (не https); браузер должен разрешать доступ к локальной сети (Chrome: настройки сайта → Доступ к локальной сети); на ПК-браузере ответы прочитать нельзя (CORS) — полное определение работает на TV.',
        uk: 'Перевірте: сторінка Lampa має бути завантажена по http (не https); браузер має дозволяти доступ до локальної мережі (Chrome: налаштування сайту → Доступ до локальної мережі); на ПК-браузері відповіді прочитати неможливо (CORS) — повне визначення працює на TV.',
        zh: '请检查：Lampa 页面必须通过 http（而非 https）加载；浏览器必须允许本地网络访问（Chrome：网站设置 → 本地网络访问）；PC 浏览器无法读取响应（CORS）——完整识别请在 TV 上使用。'
      },
      nas_media_scan_https: {
        en: 'The page is loaded over https — the browser blocks http scans (mixed content). Open Lampa over http or scan from the TV.',
        ru: 'Страница загружена по https — браузер блокирует http-сканирование (mixed content). Откройте Lampa по http или сканируйте с TV.',
        uk: 'Сторінку завантажено по https — браузер блокує http-сканування (mixed content). Відкрийте Lampa по http або скануйте з TV.',
        zh: '页面通过 https 加载——浏览器会阻止 http 扫描（混合内容）。请通过 http 打开 Lampa 或在 TV 上扫描。'
      },
      nas_media_scan_nofetch: {
        en: 'This WebView does not support fetch — scanning is impossible.',
        ru: 'Этот WebView не поддерживает fetch — сканирование невозможно.',
        uk: 'Цей WebView не підтримує fetch — сканування неможливе.',
        zh: '此 WebView 不支持 fetch——无法扫描。'
      },
      nas_media_scan_cancelled: {
        en: 'Scan cancelled', ru: 'Сканирование отменено', uk: 'Сканування скасовано', zh: '扫描已取消'
      },
      nas_media_scan_cached: {
        en: 'Previously found devices', ru: 'Ранее найденные устройства', uk: 'Раніше знайдені пристрої', zh: '此前发现的设备'
      },
      nas_media_scan_again: {
        en: 'Scan again', ru: 'Сканировать снова', uk: 'Сканувати знову', zh: '重新扫描'
      },
      nas_media_unidentified: {
        en: 'type unknown (browser blocks reading responses)',
        ru: 'тип неизвестен (браузер блокирует чтение ответов)',
        uk: 'тип невідомий (браузер блокує читання відповідей)',
        zh: '类型未知（浏览器阻止读取响应）'
      },
      nas_media_use_as_dsm: {
        en: 'tap to use as Synology DSM',
        ru: 'нажмите, чтобы использовать как Synology DSM',
        uk: 'натисніть, щоб використати як Synology DSM',
        zh: '点击以用作 Synology DSM'
      },
      nas_media_use_as_dlna: {
        en: 'tap to use as DLNA server',
        ru: 'нажмите, чтобы использовать как DLNA-сервер',
        uk: 'натисніть, щоб використати як DLNA-сервер',
        zh: '点击以用作 DLNA 服务器'
      },
      nas_media_applied: {
        en: 'Settings saved', ru: 'Настройки сохранены', uk: 'Налаштування збережено', zh: '设置已保存'
      }
    });

    var manifest = {
      type: 'plugin',
      version: VERSION,
      name: 'NAS Media',
      description: 'DLNA direct + Synology File Station API browser for Lampa',
      component: PLUGIN_ID
    };

    /* ----- templates ----- */

    Lampa.Template.add('nas_media_main',
      '<div class="nas-media-main">' +
        '<div class="nas-media-main__head nas-media-head"></div>' +
        '<div class="nas-media-main__body"></div>' +
      '</div>');

    Lampa.Template.add('nas_media_loading',
      '<div class="nas-media-loading">' +
        '<div class="nas-media-loading__title"></div>' +
        '<div class="nas-media-loading__loader"><div class="broadcast__scan"><div></div></div></div>' +
      '</div>');

    Lampa.Template.add('nas_media_device',
      '<div class="nas-media-device selector">' +
        '<div class="nas-media-device__body">' +
          '<div class="nas-media-device__icon">' + ICON.device + '</div>' +
          '<div class="nas-media-device__name"></div>' +
          '<div class="nas-media-device__ip"></div>' +
        '</div>' +
      '</div>');

    Lampa.Template.add('nas_media_folder',
      '<div class="nas-media-device selector">' +
        '<div class="nas-media-device__body">' +
          '<div class="nas-media-device__icon">' + ICON.folder + '</div>' +
          '<div class="nas-media-device__name"></div>' +
        '</div>' +
      '</div>');

    Lampa.Template.add('nas_media_file',
      '<div class="nas-media-file selector">' +
        '<div class="nas-media-file__body">' +
          '<div class="nas-media-file__icon"></div>' +
          '<div class="nas-media-file__name"></div>' +
          '<div class="nas-media-file__size"></div>' +
        '</div>' +
      '</div>');

    Lampa.Template.add('nas_media_source',
      '<div class="online selector">' +
        '<div class="online__body">' +
          '<div style="position:absolute;left:0;top:-0.3em;width:2.4em;height:2.4em">' + ICON.play + '</div>' +
          '<div class="online__title" style="padding-left:2.1em">{title}</div>' +
          '<div class="online__quality" style="padding-left:3.4em">{quality}{info}</div>' +
        '</div>' +
      '</div>');

    Lampa.Template.add(PLUGIN_ID + '_style',
      '<style>' +
      '.nas-media-main__split{clear:both;padding:1.2em;font-size:1.4em}' +
      '.nas-media-head{display:flex;flex-wrap:wrap;line-height:1.4;font-size:1.2em;align-items:center;min-height:4.1em;padding:.7em;padding-bottom:0}' +
      '.nas-media-head>*{margin:.5em;border-radius:.3em;padding:.4em 1em;text-overflow:ellipsis;max-width:20em;overflow:hidden;white-space:nowrap;flex-shrink:0}' +
      '.nas-media-head__device{background-color:#404040;font-weight:600;margin-right:1.4em}' +
      '.nas-media-head__device>svg{width:1.5em !important;height:1.5em !important;margin-right:1em;vertical-align:middle;opacity:.5}' +
      '.nas-media-head__split{padding:0;margin:0;overflow:inherit}' +
      '.nas-media-head__split::before{content:"";display:block;width:.3em;height:.3em;border-right:.2em solid #fff;border-bottom:.2em solid #fff;transform:rotate(-45deg);opacity:.5;margin-top:.15em}' +
      '.nas-media-device{float:left;width:33.3%;padding:1.5em;line-height:1.4}' +
      '.nas-media-device__body{background-color:#404040;border-radius:1em;padding:1.5em;position:relative;min-height:12.5em}' +
      '.nas-media-device__name{font-weight:600;font-size:1.4em;margin-bottom:.4em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}' +
      '.nas-media-device__ip{opacity:.5}' +
      '.nas-media-device__icon{opacity:.5;margin-bottom:1em}' +
      '.nas-media-device__icon svg{width:4em !important;height:4em !important}' +
      '.nas-media-device.focus .nas-media-device__body::after,.nas-media-device.hover .nas-media-device__body::after{content:"";position:absolute;top:-.5em;left:-.5em;right:-.5em;bottom:-.5em;border:.3em solid #fff;border-radius:1.4em;z-index:-1;pointer-events:none}' +
      '.nas-media-loading{margin:0 auto;padding:1.5em;text-align:center}' +
      '.nas-media-loading__title{font-size:1.4em;margin-bottom:2em}' +
      '.nas-media-file{padding:1.5em;line-height:1.4;padding-bottom:0}' +
      '.nas-media-file__body{display:flex;align-items:center;background-color:#404040;border-radius:1em;padding:1.5em;position:relative}' +
      '.nas-media-file__icon{opacity:.5;margin-right:2em}' +
      '.nas-media-file__icon svg{width:3em !important;height:3em !important}' +
      '.nas-media-file__name{font-weight:600;font-size:1.4em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}' +
      '.nas-media-file__size{padding-left:2em;margin-left:auto;white-space:nowrap;opacity:.7}' +
      '.nas-media-file.focus .nas-media-file__body::after,.nas-media-file.hover .nas-media-file__body::after{content:"";position:absolute;top:-.5em;left:-.5em;right:-.5em;bottom:-.5em;border:.3em solid #fff;border-radius:1.4em;z-index:-1;pointer-events:none}' +
      '</style>');

    /* ----- components ----- */

    Lampa.Component.add(PLUGIN_ID, BrowserComponent);
    Lampa.Component.add(PLUGIN_ID + '_search', SearchComponent);
    Lampa.Component.add(PLUGIN_ID + '_discovery', DiscoveryComponent);

    function add() {
      if (Lampa.SettingsApi) {
        Lampa.SettingsApi.addComponent({
          component: PLUGIN_ID + '_config',
          name: 'NAS Media',
          icon: ICON.menu
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_server', type: 'input', placeholder: '', values: '', default: '192.168.1.130:50001' },
          field: { name: 'DLNA server address:port', description: 'For example, 192.168.1.130:50001 (DLNA Media Server port, not the DSM port)' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_folder', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Folder for card search', description: 'Path from the DLNA root, separated by / — for example, Video. Empty = root.' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_syno_address', type: 'input', placeholder: '', values: '', default: 'http://192.168.1.130:5000' },
          field: { name: 'Synology DSM address (File Station API)', description: 'Use http://NAS:5000 — active when username+password are set' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_syno_user', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Synology username', description: 'DSM account for the File Station API (stored locally in Lampa)' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_syno_pass', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Synology password', description: 'DSM password (stored locally in Lampa storage)' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_syno_root', type: 'input', placeholder: '', values: '', default: '/' },
          field: { name: 'Synology root folder', description: 'File Station path to browse first, e.g. / or /video' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_scan_subnet', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Scan subnet (optional)', description: 'Override for auto-detection, e.g. 192.168.1 — the Find NAS scan probes this /24 on ports 5000 and 50001' }
        });
      }

      // main menu item
      var button = $('<li class="menu__item selector">' +
        '<div class="menu__ico">' + ICON.menu + '</div>' +
        '<div class="menu__text">' + manifest.name + '</div>' +
      '</li>');

      button.on('hover:enter', function () {
        Lampa.Activity.push({
          url: '',
          title: manifest.name,
          component: PLUGIN_ID,
          page: 1
        });
      });

      $('.menu .menu__list').eq(0).append(button);
      $('body').append(Lampa.Template.get(PLUGIN_ID + '_style', {}, true));

      // full-card "NAS" button
      Lampa.Listener.follow('full', function (e) {
        if (e.type !== 'complite') return;
        var render = e.object.activity.render();
        if (render.find('.view--nas-media').length) return;

        var btn = $(Lampa.Lang.translate(
          '<div class="full-start__button selector view--online view--nas-media" data-subtitle="v' + VERSION + '">' +
            ICON.play +
            '<span>#{nas_media_title}</span>' +
          '</div>'
        ));

        btn.on('hover:enter', function () {
          Lampa.Activity.push({
            url: '',
            title: translate('nas_media_title'),
            component: PLUGIN_ID + '_search',
            search: e.data.movie.title,
            search_one: e.data.movie.title,
            search_two: e.data.movie.original_title,
            movie: e.data.movie,
            page: 1
          });
        });

        render.find('.view--torrent').after(btn);
      });
    }

    if (window.appready) add();
    else {
      Lampa.Listener.follow('app', function (e) {
        if (e.type === 'ready') add();
      });
    }
  }

  if (!window.plugin_nas_media) startPlugin();

  // debug/test handle (harmless in production)
  window.NASMediaDebug = {
    version: VERSION,
    probeUrl: probeUrl,
    scanSubnets: scanSubnets,
    identifyDevices: identifyDevices,
    detectSubnets: detectSubnets,
    parseDeviceXml: parseDeviceXml,
    ensurePrefix: ensurePrefix,
    applyDevice: applyDevice
  };
})();
