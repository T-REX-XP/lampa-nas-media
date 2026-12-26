# NAS Media — Lampa plugin

Merged [Lampa](https://lampa.mx) plugin for browsing and playing media from a DLNA/UPnP NAS (Synology, etc.), combining three earlier plugins:

| Origin plugin | Author | Merged features |
|---|---|---|
| DLNA | cub.red | Server list UI, device discovery, breadcrumb browsing |
| SynoDLNA | and7ey | UPnP ContentDirectory SOAP client, DIDL-Lite parsing, video/audio playback, fullscreen photo viewer, file info, CORS proxy support |
| Synology NAS | and7ey | Full-card "NAS" button, fuzzy title matching (Levenshtein + release-tag cleaning + Cyrillic transliteration), top-10 results, timeline/watched marks |

## Features

- **Automatic discovery, zero configuration** — SSDP multicast on every interface + subnet sweep (unicast M-SEARCH to all hosts of local /24 subnets) finds DLNA servers; mDNS/DNS-SD finds NAS devices themselves (name, ip, SMB/DSM services) even when the DLNA package is off; manual Scan button (bypasses the proxy cache); native Samsung allshare on Tizen. *Discovery needs the optional local proxy (UDP); in pure direct mode enter the NAS address once manually.*
- **Synology File Station API source** — additional server card when DSM username+password are set: login via `SYNO.API.Auth` (SID session, auto re-login on expiry), browse shared folders via `SYNO.FileStation.List`, stream files via `SYNO.FileStation.Download` (file content is the HTTP response). Used as a fallback for the full-card title search when DLNA yields nothing.
- **Folder browsing** — UPnP `ContentDirectory#Browse` over SOAP, breadcrumb header, folders first then files
- **Video & audio playback** — via `Lampa.Player`, Range requests forwarded through the proxy for seeking
- **Photo viewer** — fullscreen overlay, Back/Esc closes it
- **File info** — resolution · duration · size on every row
- **Full-card search** — "NAS" button on every movie/series page; walks a configured folder path from the DLNA root and fuzzy-matches the movie title against video files (substring match = perfect score), top-10 results with watched marks, continue-watching timeline and favorites-history integration
- **Multilingual UI** — en, ru, uk, zh

## Install

1. Run the local proxy on the machine where the browser runs (see below — required for browser use because DLNA servers send no CORS headers)
2. In Lampa: **Settings → Extensions (Plugins) → Add**, accept the rules, paste:

   ```
   https://T-REX-XP.github.io/lampa-nas-media/nas_media.js
   ```

3. Open **NAS Media** in the main menu

## Settings (Lampa → Settings → NAS Media)

| Key | Default | Description |
|---|---|---|
| `nas_media_server` | `192.168.1.130:50001` | DLNA server host:port |
| `nas_media_proxy` | *(empty = direct DLNA)* | Optional local proxy for desktop browsers, e.g. `127.0.0.1:9118/proxy` |
| `nas_media_folder` | *(empty = root)* | Folder path for the full-card search, `/`-separated from the DLNA root |
| `nas_syno_address` | `http://192.168.1.130:5000` | Synology DSM address (File Station API) |
| `nas_syno_user` / `nas_syno_pass` | *(empty = disabled)* | DSM credentials — enables the Syno API source (stored locally in Lampa) |
| `nas_syno_root` | `/` | File Station path to browse first |

## Local proxy (`proxy/nas_proxy.js`)

Browser JavaScript cannot talk to a DLNA server directly: Synology's Media Server sends no `Access-Control-Allow-Origin` headers and drops OPTIONS preflights. The proxy runs on the local machine, forwards requests to the NAS and adds the CORS / Chrome Private-Network-Access headers.

```bash
node proxy/nas_proxy.js          # or start_proxy.bat on Windows
# env: PORT (9118), HOST (127.0.0.1), ALLOW_ALL=1 (allow non-private targets)
```

Endpoints:

| Endpoint | Description |
|---|---|
| `GET /health` | Health check |
| `GET /discover[?host=x.x.x.x][&sweep=1][&refresh=1]` | SSDP discovery of DLNA MediaServers (JSON). Multicast M-SEARCH on **every** interface + optional subnet sweep — zero-config even where multicast is filtered |
| `GET /devices[?host=x.x.x.x][&refresh=1]` | mDNS/DNS-SD discovery of NAS devices (JSON): name, host, ip, model, services. Multicast on all interfaces + unicast sweep (responders answer unicast queries on 5353 per RFC 6762) |
| `ANY /proxy/<target-url>` | Forward proxy (target raw or URL-encoded, `http://` optional). Forwards SOAP headers and `Range` for video seeking. Private/LAN hosts only by default |
| `GET /<file>.js` | Serves plugin files from `plugin/` (local alternative to the HTTPS URL) |

No dependencies — plain Node.js (any recent version).

## How it works

```
Lampa (browser) ──HTTPS──> nas_media.js (this repo, GitHub Pages)
       │
       │ SOAP Browse / media GET (CORS + PNA headers added)
       ▼
local proxy (127.0.0.1:9118) ──HTTP──> NAS DLNA server (:50001 control, :50002 media)
```

- The plugin itself is static and hosted here on HTTPS (GitHub Pages).
- All NAS traffic goes through the local proxy, which must stay running while using the plugin.
- On Tizen, native `webapis.allshare` devices are used when available (no proxy needed for those).

## Requirements

- Lampa (any platform)
- DLNA/UPnP Media Server enabled on the NAS (Synology: *Media Server* package, default port 50001)
- Node.js for the local proxy (browser use)

## Notes

- SMB shares typically require authentication; DLNA needs none, which is why this plugin uses DLNA.
- Browser playback of MKV depends on codecs (H.264/AAC plays in Chrome; DTS/AC3 audio may not).
- Tested against a Synology NAS running DLNA/UPnP Media Server (pupnp-based, DMS-1.50).
