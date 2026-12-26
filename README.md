# NAS Media — Lampa plugin

[Lampa](https://lampa.mx) plugin for browsing and playing media from a Synology NAS — **DLNA direct + Synology File Station API + auto-discovery**. No proxy, no helper service: the plugin talks straight to the NAS. Target platform: TV/box WebViews (Android TV, Tizen, webOS).

Merged from three earlier plugins: **DLNA** (cub.red), **SynoDLNA** and **Synology NAS** (and7ey).

## Sources

| Source | How it works | Credentials |
|---|---|---|
| **DLNA direct** | UPnP `ContentDirectory#Browse` SOAP straight to the NAS (default `192.168.1.130:50001`), DIDL-Lite parsing, media streamed directly from the NAS | none |
| **Syno API** | Synology File Station: `SYNO.API.Auth` login (SID session, auto re-login on expiry), `SYNO.FileStation.List` browsing, `SYNO.FileStation.Download` streaming URLs | DSM username + password |
| **Find NAS (discovery)** | Active HTTP scan of the local /24: every host probed on ports 5000 (DSM) + 50001 (DLNA) — any HTTP response = device alive. Subnet from WebRTC local IP, configured addresses, or an override setting. Identification via `SYNO.API.Info` JSON + DLNA `device.xml` where the WebView allows reads; one-tap settings apply | none |
| **Full-card search** | "NAS" button on every movie/series page; fuzzy title matching (Levenshtein + release-tag cleaning + Cyrillic transliteration), top-10 results — DLNA first, Syno root folder as fallback | depends on source |

## Features

- Server list: **Find NAS** scan card + configured DLNA server + Syno API card (when DSM credentials are set) + native Samsung allshare devices on Tizen
- **Auto-discovery without UDP**: browsers cannot send SSDP/mDNS, so the scan probes each of the 254 hosts over plain HTTP (`fetch` no-cors: resolves on any HTTP response, rejects on network failure/timeout). Live progress, found-host list, cancellation
- Identified devices show real name/model (e.g. `SynoNVR · SA6400`); tap applies the addresses to settings instantly. Unidentified hosts (PC browsers block reading responses) get manual "use as DSM / DLNA" cards. Results are cached for the next launch
- Folder browsing with breadcrumb header, folders first then files
- Video & audio playback directly from the NAS (Range requests supported by the DLNA media server for seeking)
- Fullscreen photo viewer (Back/Esc closes it)
- File info line: resolution · duration · size
- Full-card fuzzy search with watched marks, continue-watching timeline and favorites-history integration
- Multilingual UI — en, ru, uk, zh
- Visible error notifications (nothing fails silently)

## Install

1. In Lampa: **Settings → Extensions (Plugins) → Add**, accept the rules, paste:

   ```
   https://t-rex-xp.github.io/lampa-nas-media/nas_media.js
   ```

2. Fully restart Lampa (plugins load at app start)
3. Open **NAS Media** in the main menu → tap **Find NAS** to scan, or use the prefilled cards

## Settings (Lampa → Settings → NAS Media)

| Key | Default | Description |
|---|---|---|
| `nas_media_server` | `192.168.1.130:50001` | DLNA server host:port — **50001**, not the DSM port 5000/5001 |
| `nas_media_folder` | *(empty = root)* | Folder path for the full-card search, `/`-separated from the DLNA root |
| `nas_syno_address` | `http://192.168.1.130:5000` | Synology DSM address — use **http://…:5000**, not https :5001 (self-signed certificate) |
| `nas_syno_user` | *(empty = Syno source disabled)* | DSM username |
| `nas_syno_pass` | *(empty)* | DSM password (stored locally in Lampa storage) |
| `nas_syno_root` | `/` | File Station path to browse first, e.g. `/` or `/video` |
| `nas_media_scan_subnet` | *(empty = auto)* | Scan subnet override for Find NAS, e.g. `192.168.1` — probed on ports 5000 + 50001 |

## Requirements

- Lampa on a TV/box (Android TV, Tizen, webOS) — WebViews there allow direct connections to the NAS
- DLNA/UPnP **Media Server** package enabled on the NAS (Synology default port 50001)
- DSM account for the optional Syno API source (File Station is built into DSM; Video Station is not required)
- For Find NAS: the Lampa page must be loaded over **http** (an https page blocks http probes as mixed content), and the browser must allow local-network access

## Notes

- **Discovery without UDP**: SSDP/mDNS are impossible in browsers (no UDP sockets), so Find NAS actively probes every host of the subnet over HTTP instead — ports 5000 (DSM http) and 50001 (DLNA control). https :5001 is not probed (self-signed certificate always fails). On Tizen, native allshare discovery also still works.
- **Identification vs reachability**: on WebViews that allow cross-origin reads (typical TV) the scan reads `SYNO.API.Info` and DLNA `device.xml` and shows the real device name/model. On locked-down PC browsers only reachability works (CORS blocks reading) — devices are listed with manual one-tap assignment cards.
- **PC browsers block direct NAS calls** (CORS + local-network permission) — full playback works on TV/box WebViews. A desktop browser tab on a public site cannot read NAS responses directly, regardless of the API used.
- Browser playback of MKV depends on codecs (H.264/AAC plays; DTS/AC3 audio may not — use Lampa's external player option on Android if needed).
- Seeking on Syno API streams depends on whether DSM's `entry.cgi` honors Range requests.

## Credits

Merged from **DLNA** by cub.red, **SynoDLNA** and **Synology NAS** by and7ey. Built for Lampa.
