/**
 * NAS Media — merged Lampa plugin
 * ===============================
 * Merges three plugins into one:
 *   1. DLNA (cub.red)        — DLNA server discovery + device list UI
 *                               (browser: SSDP via local proxy; Tizen: native allshare)
 *   2. SynoDLNA (and7ey)     — UPnP ContentDirectory SOAP browsing, folder tree,
 *                               video/audio playback, fullscreen photo viewer,
 *                               file info (resolution / duration / size), CORS proxy
 *   3. Synology NAS (and7ey)— "NAS" button on the full movie card, fuzzy title
 *                               matching (Levenshtein + title cleaning + transliteration)
 *                               against video files in a configured NAS folder
 *
 * Works in a browser (e.g. http://siaivo.tv) through the local proxy
 * (proxy/nas_proxy.js, default http://127.0.0.1:9118) which adds the CORS /
 * Private-Network-Access headers the NAS does not send itself.
 *
 * Settings (Lampa -> Settings -> NAS Media):
 *   nas_media_server  DLNA server host:port      (default 192.168.1.130:50001)
 *   nas_media_proxy   optional local proxy       (default EMPTY = direct DLNA;
 *                       only needed for desktop browsers, e.g. 127.0.0.1:9118/proxy)
 *   nas_media_folder  folder path for card search (default "" = DLNA root)
 *   nas_syno_address  Synology DSM address       (default http://192.168.1.130:5000)
 *   nas_syno_user     DSM username               (File Station API source)
 *   nas_syno_pass     DSM password               (stored locally in Lampa)
 *   nas_syno_root     File Station root path     (default "/")
 */
(function () {
  'use strict';

  var PLUGIN_ID = 'nas_media';
  var VERSION = '1.4.1';

  /* ================= configuration helpers ================= */

  function storeGet(key, def) {
    var v = Lampa.Storage.get(key, def);
    return (v === undefined || v === null) ? def : v;
  }

  function serverAddress() {
    // '' means: no manually configured server (discovery only)
    return storeGet('nas_media_server', '192.168.1.130:50001').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  function proxyBase() {
    // default: empty = DIRECT DLNA connection to the NAS (no helper service).
    // A local proxy is only needed for desktop browsers (CORS); TV/box WebViews
    // and Tizen allshare talk to the NAS directly.
    var p = storeGet('nas_media_proxy', '');
    if (!p) return '';
    if (p.indexOf('http') === -1) p = 'http://' + p;
    return p.replace(/\/+$/, '');
  }

  function proxyOrigin() {
    var m = proxyBase().match(/^(https?:\/\/[^\/]+)/i);
    return m ? m[1] : '';
  }

  /** Prefix an absolute NAS url with the proxy (URL-encoded target). */
  function proxied(url) {
    var p = proxyBase();
    if (!p || !url) return url;
    return p + '/' + encodeURIComponent(url);
  }

  function hostOf(address) {
    return (address || '').split(':')[0];
  }

  function controlOf(address) {
    return 'http://' + address + '/ContentDirectory/control';
  }

  function translate(key) {
    return Lampa.Lang.translate(key);
  }

  function notifyConnectFail() {
    var msg = proxyBase()
      ? translate('nas_media_connect_fail_proxy')
      : translate('nas_media_connect_fail');
    Lampa.Noty.show(msg, { time: 6000 });
  }

  /* ================= UPnP / SOAP client ================= */

  function escapeXml(s) {
    return String(s).replace(/[<>&"']/g, function (c) {
      return { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c];
    });
  }

  /**
   * Browse a ContentDirectory folder.
   * @param controlUrl absolute control URL (http://host:port/ContentDirectory/control)
   * @param objectId   folder id ("0" = root)
   */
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
      url: proxied(controlUrl),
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

  /** Parse a SOAP Browse response into normalized items. */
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

  /** Normalize a DIDL-Lite container/item node. */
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

  /** Normalize a native allshare (Tizen) browse element. */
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

  /* ================= discovery (via proxy: SSDP + mDNS) ================= */

  /** Build a proxy discovery URL with host hint / sweep / refresh params */
  function discoveryUrl(path, refresh) {
    var origin = proxyOrigin();
    if (!origin) return '';
    var host = hostOf(serverAddress());
    var params = [];
    if (path === '/discover') params.push('sweep=1'); // subnet sweep: zero-config discovery
    if (host) params.push('host=' + encodeURIComponent(host));
    if (refresh) params.push('refresh=1');
    return origin + path + (params.length ? '?' + params.join('&') : '');
  }

  /**
   * SSDP discovery of DLNA MediaServers via the local proxy.
   * The proxy multicasts on every interface and (sweep=1) unicasts M-SEARCH
   * to every host of the local subnets — so discovery works with zero
   * configuration even where multicast is filtered.
   */
  function discoverServers(cb, refresh) {
    var url = discoveryUrl('/discover', refresh);
    if (!url) { cb([], false); return; }

    $.ajax({
      url: url,
      dataType: 'json',
      timeout: 15000,
      success: function (list) { cb(Array.isArray(list) ? list : [], true); },
      error: function () { cb([], false); }
    });
  }

  /** mDNS/DNS-SD discovery of NAS devices themselves (model, SMB/DSM services) */
  function discoverDevices(cb, refresh) {
    var url = discoveryUrl('/devices', refresh);
    if (!url) { cb([], false); return; }

    $.ajax({
      url: url,
      dataType: 'json',
      timeout: 15000,
      success: function (list) { cb(Array.isArray(list) ? list : [], true); },
      error: function () { cb([], false); }
    });
  }

  /** Health check of the local proxy: cb('ok' | 'fail' | 'unset') */
  function checkProxy(cb) {
    var origin = proxyOrigin();
    if (!origin) { cb('unset'); return; }
    $.ajax({
      url: origin + '/health',
      dataType: 'text',
      timeout: 5000,
      success: function () { cb('ok'); },
      error: function () { cb('fail'); }
    });
  }

  /** Short label for an mDNS service type ('' = not worth showing) */
  function serviceLabel(type) {
    var t = (type || '').toLowerCase();
    if (t.indexOf('_smb') === 0) return 'SMB';
    if (t.indexOf('_https') === 0) return 'HTTPS';
    if (t.indexOf('_http') === 0) return 'HTTP';
    if (t.indexOf('_ssh') === 0) return 'SSH';
    if (t.indexOf('_ftp') === 0) return 'FTP';
    return '';
  }

  function deviceServiceLabels(device) {
    var labels = [];
    ((device && device.services) || []).forEach(function (s) {
      var l = serviceLabel(s.type);
      if (l && labels.indexOf(l) === -1) labels.push(l);
    });
    return labels;
  }

  /* ================= Synology File Station API (DSM) ================= */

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

  /** Login to DSM, get a session SID. cb(errCode|null, sid) */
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

  /** Get a valid SID (cached ~15 min), re-login when needed */
  function synoEnsureSid(cb) {
    if (synoSid && (Date.now() - synoSidTime) < 15 * 60 * 1000) { cb(null, synoSid); return; }
    synoLogin(cb);
  }

  /** Generic authenticated SYNO API call; retries once on SID expiry (error 119) */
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

  /** Normalize a File Station entry to the plugin's item model */
  function synoNormalize(f) {
    var ext = synoExt(f.name);
    var kind = 'other';
    if (f.isdir) kind = 'folder';
    else if (SYNO_VIDEO_EXT.indexOf(ext) >= 0) kind = 'video';
    else if (SYNO_AUDIO_EXT.indexOf(ext) >= 0) kind = 'audio';
    else if (SYNO_PHOTO_EXT.indexOf(ext) >= 0) kind = 'photo';
    return {
      kind: kind,
      id: f.path, // File Station path doubles as the folder id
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

  /** List a folder via File Station. cb(errCode|null, normalizedItems) */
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

  /** Direct streaming URL for a file (file content is the HTTP response) */
  function synoFileUrl(path, cb) {
    synoEnsureSid(function (err, sid) {
      if (err) { cb(err); return; }
      var cfg = synoConfig();
      cb(null, cfg.address + '/webapi/entry.cgi?api=SYNO.FileStation.Download&version=2&method=download' +
        '&path=' + encodeURIComponent(path) + '&_sid=' + encodeURIComponent(sid));
    });
  }

  /** Resolve the playable URL for any item (DLNA via proxy/direct, Syno via SID) */
  function resolvePlayUrl(element, cb) {
    if (element.syno) { synoFileUrl(element.path, cb); return; }
    cb(null, proxied(element.url));
  }

  /** Syno error text with an actionable hint for network-level failures */
  function synoErrorText(err) {
    var base = translate('nas_media_syno_error') + ': ' + err;
    if (err === 'network') base += ' — ' + translate('nas_media_network_hint');
    return base;
  }

  /* ================= fuzzy title matching (from Synology NAS plugin) ================= */

  function levenshtein(a, b) {
    var matrix = [];
    var i, j;
    for (i = 0; i <= a.length; i++) {
      matrix[i] = [i];
    }
    for (j = 0; j <= b.length; j++) {
      matrix[0][j] = j;
    }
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

  /**
   * Rank video items against the search queries, return the top 10.
   * @param queries array of search strings (title, original title, ...)
   */
  function findSimilarTitles(queries, videoItems) {
    var cleaned = queries.map(function (q) { return cleanTitle(q); }).filter(Boolean);
    var translit = cleaned.map(transliterate);

    var scored = videoItems.map(function (item) {
      var title = cleanTitle(item.title);
      var best = Infinity;
      cleaned.forEach(function (q, idx) {
        if (title.indexOf(q) > -1) best = 0; // substring match = perfect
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
    play: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><circle cx="64" cy="64" r="56" stroke="white" stroke-width="16" fill="none"/><path d="M90.5 64.3827L50 87.7654L50 41L90.5 64.3827Z" fill="white"/></svg>'
  };

  /* ================= browser component (menu -> NAS Media) ================= */

  function BrowserComponent(object) {
    var html = Lampa.Template.js('nas_media_main');
    var head = html.find('.nas-media-main__head');
    var body = html.find('.nas-media-main__body');
    var scroll, tree = null, photo = null;
    var servers = [];
    var infoDevices = []; // mDNS devices without a DLNA server
    var mode = 'servers'; // 'servers' | 'browse'
    var discovering = false;
    var scanning = false;
    var proxyStatus = 'unknown'; // 'unknown' | 'ok' | 'fail' | 'unset'
    var proxyWarned = false;
    var self = this;

    function proxyStatusText() {
      var origin = proxyOrigin();
      if (!origin) return 'direct (no proxy)';
      var short = origin.replace(/^https?:\/\//, '');
      if (proxyStatus === 'ok') return short + ' \u2713';
      if (proxyStatus === 'fail') return short + ' \u2717 UNREACHABLE';
      return short + ' …';
    }

    this.create = function () {
      this.activity.loader(true);
      scroll = new Lampa.Scroll({ mask: true, over: true });
      scroll.minus(head);
      body.append(scroll.render(true));
      this.drawServers();
      this.activity.loader(false);
    };

    /* ----- server list ----- */

    this.drawServers = function (refresh) {
      var _this = this;
      mode = 'servers';
      tree = null;
      servers = [];
      infoDevices = [];

      // 1. manually configured server
      var conf = serverAddress();
      if (conf) {
        servers.push({
          name: conf,
          address: conf,
          control: controlOf(conf),
          source: 'config'
        });
      }

      // 2. native Tizen allshare devices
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

      // 2b. Synology File Station API source (DSM login+password in settings)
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
      checkProxy(function (status) {
        proxyStatus = status;
        if (status === 'fail' && !proxyWarned) {
          proxyWarned = true;
          Lampa.Noty.show(translate('nas_media_proxy_unreachable'), { time: 10000 });
        }
        if (mode === 'servers') drawServerCards.call(_this);
      });

      // discovery through the local proxy (async, both run in parallel):
      // SSDP finds DLNA servers, mDNS finds NAS devices themselves
      if (proxyOrigin()) {
        discovering = true;
        scanning = true;
        drawServerCards.call(this); // shows the scanning row

        var pending = 2;
        var okCount = 0;
        var finish = function (ok) {
          if (ok) okCount++;
          if (--pending === 0) {
            discovering = false;
            scanning = false;
            if (mode === 'servers') drawServerCards.call(_this);
            if (refresh) {
              if (okCount === 0) {
                Lampa.Noty.show(translate('nas_media_scan_fail'), { time: 10000 });
              } else {
                Lampa.Noty.show(translate('nas_media_scan_done') + ' — DLNA: ' + servers.length +
                  ', ' + translate('nas_media_devices') + ': ' + infoDevices.length, { time: 6000 });
              }
            }
          }
        };

        discoverServers(function (found, ok) {
          found.forEach(function (d) {
            var existing = servers.find(function (s) { return s.address === d.address; });
            if (existing) {
              // enrich the configured card with the discovered name/control
              if (d.name) existing.name = d.name + (d.model ? ' (' + d.model + ')' : '');
              if (d.control) existing.control = d.control;
              existing.source = 'discovered';
            } else {
              servers.push({
                name: d.name + (d.model ? ' (' + d.model + ')' : ''),
                address: d.address,
                control: d.control,
                source: 'discovered'
              });
            }
          });
          finish(ok);
        }, refresh);

        discoverDevices(function (devices, ok) {
          mergeDevices(devices);
          finish(ok);
        }, refresh);
      } else if (refresh) {
        Lampa.Noty.show(translate('nas_media_no_proxy_hint'), { time: 8000 });
      }
    };

    /** Merge mDNS devices: enrich matching servers, collect the rest as info cards */
    function mergeDevices(devices) {
      (devices || []).forEach(function (dev) {
        if (!dev || !dev.ip) return;
        var match = servers.find(function (s) {
          return s.address === dev.ip || s.address.indexOf(dev.ip + ':') === 0;
        });
        if (match) {
          match.mdns = dev;
          // rename only if the card still shows the raw address (SSDP didn't rename it)
          if (match.name === match.address && dev.name) match.name = dev.name;
        } else {
          infoDevices.push(dev);
        }
      });
    }

    function drawServerCards() {
      scroll.clear();
      scroll.reset();

      if (mode === 'servers') {
        // scan action as a list row — reliably clickable (head chips are not always focusable)
        var scanRow = $('<div class="nas-media-scan-row selector"></div>');
        scanRow.text('\u21BB ' + translate('nas_media_scan'));
        scanRow.on('hover:enter', function () { self.drawServers(true); });
        scanRow.on('hover:focus', function () { scroll.update(scanRow); });
        scroll.append(scanRow);

        if (scanning) {
          scroll.append($('<div class="nas-media-scanning"></div>').text(translate('nas_media_scanning')));
        }
      }

      if (!servers.length && !infoDevices.length) {
        if (!discovering && !scanning) {
          var empty = new Lampa.Empty({ descr: translate('nas_media_no_servers') });
          scroll.append(empty.render(true));
        }
        drawHead();
        if (self.activity) self.activity.toggle();
        return;
      }

      servers.forEach(function (server) {
        var item = Lampa.Template.js('nas_media_device');
        item.find('.nas-media-device__name').text(server.name);
        var ipText = server.address;
        var labels = server.mdns ? deviceServiceLabels(server.mdns) : [];
        if (labels.length) ipText += ' · ' + labels.join(', ');
        item.find('.nas-media-device__ip').text(ipText);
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

      // mDNS devices without a DLNA server — info cards, not browsable
      infoDevices.forEach(function (dev) {
        var item = Lampa.Template.js('nas_media_device');
        item.addClass('nas-media-device--info');
        item.find('.nas-media-device__name').text(dev.name || dev.host || dev.ip);
        var labels = deviceServiceLabels(dev);
        item.find('.nas-media-device__ip').text((dev.ip || '') + (labels.length ? ' · ' + labels.join(', ') : ''));
        item.on('hover:enter', function () {
          Lampa.Noty.show(translate('nas_media_no_dlna') + (labels.length ? ' (' + labels.join(', ') + ')' : ''), { time: 5000 });
        });
        item.on('hover:focus', function () { scroll.update(item); });
        scroll.append(item);
      });

      drawHead();
      if (self.activity) self.activity.toggle();
    }

    /* ----- folder browsing ----- */

    function displayFolder() {
      var current = tree.stack[tree.stack.length - 1];
      drawLoading(translate('loading'));

      if (tree.server.syno) {
        // Synology File Station API
        synoList(current.id, function (err, items) {
          if (err) {
            Lampa.Noty.show(synoErrorText(err), { time: 10000 });
            back();
            return;
          }
          drawFolder(items);
        });
      } else if (tree.server.native) {
        // native Tizen allshare browse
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
        // fullscreen photo viewer (back/esc closes it)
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
        var video = {
          title: element.title,
          url: url
        };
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

        // manual rescan (bypasses the proxy discovery cache)
        var scanBtn = $('<div class="nas-media-head__scan selector"></div>');
        scanBtn.text('\u21BB ' + translate('nas_media_scan'));
        scanBtn.on('hover:enter', function () { self.drawServers(true); });
        nav.push(scanBtn);

        // proxy connectivity status — self-diagnostics
        var statusChip = $('<div class="nas-media-head__status"></div>');
        if (proxyStatus === 'fail') statusChip.addClass('nas-media-head__status--fail');
        statusChip.text(proxyStatusText());
        nav.push(statusChip);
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
      Lampa.Background.immediately('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAZCAYAAABD2GxlAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAHASURBVHgBlZaLrsMgDENXxAf3/9XHFdXNZLm2YZHQymPk4CS0277v9+ffrut62nEcn/M8nzb69cxj6le1+75f/RqrZ9fatm3F9wwMR7yhawilNke4Gis/7j9srQbdaVFBnkcQ1WrfgmIIBcTrvgqqsCiTzvpOQbUnAykVW4VVqZXyyDllYFSKx9QaVrO7nGJIB63g+FAq/xhcHWBYdwCsmAtvFZUKE0MlVZWCT4idOlyhTp3K35R/6Nzlq0uBnsKWlEzgSh1VGJxv6rmpXMO7EK+XWUPnDFRWqitQFeY2UyZVryuWlI8ulLgGf19FooAUwC9gCWLcwzWPb7Wa60qdlZxjx6ooUuUqVQsK+y1VoAJyBeJAVsLJeYmg/RIXdG2kPhwYPBUQQyYF0XC8lwP3MTCrYAXB88556peCbUUZV7WccwkUQfCZC4PXdA5hKhSVgythZqjZM0J39w5m8BRadKAcrsIpNZsLIYdOqcZ9hExhZ1MH+QL+ciFzXzmYhZr/M6yUUwp2dp5U4naZDwAF5JRSefdScJZ3SkU0nl8xpaAy+7ml1EqvMXSs1HRrZ9bc3eZUSXmGa/mdyjbmqyX7A9RaYQa9IRJ0AAAAAElFTkSuQmCC');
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
      head.append($('<div class="nas-media-head__device"></div>').html(ICON.device + '<span></span>').find('span').text(translate('nas_media_title')).end());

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

      /** Fallback: fuzzy-search the Synology File Station root folder */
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

    /** Walk a /-separated folder path from the DLNA root; cb(folderId or null). */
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
      var _this = this;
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
      nas_media_search_device: {
        en: 'Searching DLNA servers...', ru: 'Поиск DLNA-серверов...', uk: 'Пошук DLNA-серверів...', zh: '正在搜索 DLNA 服务器...'
      },
      nas_media_no_servers: {
        en: 'No DLNA servers found. Check the server address in the plugin settings, or start the local proxy (127.0.0.1:9118).',
        ru: 'DLNA-серверы не найдены. Проверьте адрес сервера в настройках плагина или запустите локальный прокси (127.0.0.1:9118).',
        uk: 'DLNA-сервери не знайдено. Перевірте адресу сервера в налаштуваннях плагіна або запустіть локальний проксі (127.0.0.1:9118).',
        zh: '未找到 DLNA 服务器。请检查插件设置中的服务器地址，或启动本地代理 (127.0.0.1:9118)。'
      },
      nas_media_connect_fail: {
        en: 'Failed to connect to the DLNA server. Check the server address in the plugin settings.',
        ru: 'Не удалось подключиться к DLNA-серверу. Проверьте адрес сервера в настройках плагина.',
        uk: 'Не вдалося підключитися до DLNA-сервера. Перевірте адресу сервера в налаштуваннях плагіна.',
        zh: '无法连接到 DLNA 服务器。请检查插件设置中的服务器地址。'
      },
      nas_media_connect_fail_proxy: {
        en: 'Failed to connect. Is the local proxy running (127.0.0.1:9118)?',
        ru: 'Не удалось подключиться. Запущен ли локальный прокси (127.0.0.1:9118)?',
        uk: 'Не вдалося підключитися. Чи запущено локальний проксі (127.0.0.1:9118)?',
        zh: '连接失败。本地代理是否正在运行 (127.0.0.1:9118)？'
      },
      nas_media_empty_folder: {
        en: 'Folder is empty', ru: 'Папка пуста', uk: 'Папка порожня', zh: '文件夹为空'
      },
      nas_media_no_server: {
        en: 'Set the DLNA server address in the plugin settings',
        ru: 'Укажите адрес DLNA-сервера в настройках плагина',
        uk: 'Вкажіть адресу DLNA-сервера в налаштуваннях плагіна',
        zh: '请在插件设置中填写 DLNA 服务器地址'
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
      nas_media_scan: {
        en: 'Scan', ru: 'Сканировать', uk: 'Сканувати', zh: '扫描'
      },
      nas_media_no_dlna: {
        en: 'No DLNA Media Server detected on this device',
        ru: 'На этом устройстве не обнаружен DLNA-медиасервер',
        uk: 'На цьому пристрої не виявлено DLNA-медіасервер',
        zh: '在此设备上未检测到 DLNA 媒体服务器'
      },
      nas_media_scanning: {
        en: 'Scanning network…', ru: 'Сканирование сети…', uk: 'Сканування мережі…', zh: '正在扫描网络…'
      },
      nas_media_scan_done: {
        en: 'Scan complete', ru: 'Сканирование завершено', uk: 'Сканування завершено', zh: '扫描完成'
      },
      nas_media_scan_fail: {
        en: 'Scan failed — local proxy unreachable. Is it running (127.0.0.1:9118)? Also check the browser local-network permission for this site.',
        ru: 'Сканирование не удалось — локальный прокси недоступен. Запущен ли он (127.0.0.1:9118)? Проверьте разрешение браузера на доступ к локальной сети для этого сайта.',
        uk: 'Сканування не вдалося — локальний проксі недоступний. Чи запущено його (127.0.0.1:9118)? Перевірте дозвіл браузера на доступ до локальної мережі для цього сайту.',
        zh: '扫描失败 — 本地代理不可达。代理是否正在运行 (127.0.0.1:9118)？请检查浏览器对本网站的本地网络权限。'
      },
      nas_media_proxy_unreachable: {
        en: 'Local proxy unreachable (127.0.0.1:9118). Start it (start_proxy.bat) and allow local network access for this site in the browser settings.',
        ru: 'Локальный прокси недоступен (127.0.0.1:9118). Запустите его (start_proxy.bat) и разрешите этому сайту доступ к локальной сети в настройках браузера.',
        uk: 'Локальний проксі недоступний (127.0.0.1:9118). Запустіть його (start_proxy.bat) і дозвольте цьому сайту доступ до локальної мережі в налаштуваннях браузера.',
        zh: '本地代理不可达 (127.0.0.1:9118)。请启动它 (start_proxy.bat) 并在浏览器设置中允许本网站访问本地网络。'
      },
      nas_media_no_proxy_hint: {
        en: 'Discovery needs the local proxy — set the proxy address in the plugin settings',
        ru: 'Для поиска нужен локальный прокси — укажите адрес прокси в настройках плагина',
        uk: 'Для пошуку потрібен локальний проксі — вкажіть адресу проксі в налаштуваннях плагіна',
        zh: '发现功能需要本地代理 — 请在插件设置中填写代理地址'
      },
      nas_media_devices: {
        en: 'devices', ru: 'устройства', uk: 'пристрої', zh: '设备'
      },
      nas_media_syno_error: {
        en: 'Synology API error', ru: 'Ошибка API Synology', uk: 'Помилка API Synology', zh: 'Synology API 错误'
      },
      nas_media_network_hint: {
        en: 'use http://NAS:5000 (not https :5001 with a self-signed certificate); PC browsers also block direct NAS calls (CORS/local-network permission), TV WebViews usually allow them',
        ru: 'используйте http://NAS:5000 (а не https :5001 с самоподписанным сертификатом); ПК-браузеры также блокируют прямые запросы к NAS (CORS/разрешение на локальную сеть), на TV WebView обычно разрешены',
        uk: 'використовуйте http://NAS:5000 (а не https :5001 з самопідписаним сертифікатом); ПК-браузери також блокують прямі запити до NAS (CORS/дозвіл на локальну мережу), на TV WebView зазвичай дозволені',
        zh: '请使用 http://NAS:5000（不要使用带自签名证书的 https :5001）；PC 浏览器还会阻止直接访问 NAS（CORS/本地网络权限），TV WebView 通常允许'
      }
    });

    var manifest = {
      type: 'plugin',
      version: VERSION,
      name: 'NAS Media',
      description: 'DLNA/UPnP browser + NAS title search (merged plugin)',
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
      '.nas-media-head__scan{background-color:#2f4f2f;font-weight:600}' +
      '.nas-media-head__status{background-color:#333;font-size:1em;opacity:.85}' +
      '.nas-media-head__status--fail{background-color:#5f2f2f;opacity:1}' +
      '.nas-media-scan-row{padding:1.2em 1.5em;font-size:1.3em;font-weight:600;color:#9fd67f}' +
      '.nas-media-scan-row.focus,.nas-media-scan-row.hover{background-color:#2f4f2f;border-radius:.5em}' +
      '.nas-media-scanning{padding:1em 1.5em;font-size:1.2em;opacity:.7}' +
      '.nas-media-device--info{opacity:.55}' +
      '.nas-media-device--info .nas-media-device__body{background-color:#333}' +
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

    function add() {
      // settings page
      if (Lampa.SettingsApi) {
        Lampa.SettingsApi.addComponent({
          component: PLUGIN_ID + '_config',
          name: 'NAS Media',
          icon: ICON.menu
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_server', type: 'input', placeholder: '', values: '', default: '192.168.1.130:50001' },
          field: { name: 'DLNA server address:port', description: 'For example, 192.168.1.130:50001' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_proxy', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Proxy address (optional)', description: 'Leave EMPTY for direct DLNA (TV/box). Only for desktop browsers: e.g. 127.0.0.1:9118/proxy' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_media_folder', type: 'input', placeholder: '', values: '', default: '' },
          field: { name: 'Folder for card search', description: 'Path from the DLNA root, separated by / — for example, Video. Empty = root.' }
        });
        Lampa.SettingsApi.addParam({
          component: PLUGIN_ID + '_config',
          param: { name: 'nas_syno_address', type: 'input', placeholder: '', values: '', default: 'http://192.168.1.130:5000' },
          field: { name: 'Synology DSM address (File Station API)', description: 'e.g. http://192.168.1.130:5000 — active when username+password are set' }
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

      // full-card "NAS" button (from the Synology NAS plugin)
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
})();
