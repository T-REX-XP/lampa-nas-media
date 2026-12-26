# NAS Media — Lampa plugin

[Lampa](https://lampa.mx) plugin for browsing and playing media from a Synology NAS — **DLNA direct + Synology File Station API**. No proxy, no helper service: the plugin talks straight to the NAS. Target platform: TV/box WebViews (Android TV, Tizen, webOS).

Merged from three earlier plugins: **DLNA** (cub.red), **SynoDLNA** and **Synology NAS** (and7ey).

## Sources

| Source | How it works | Credentials |
|---|---|---|
| **DLNA direct** | UPnP `ContentDirectory#Browse` SOAP straight to the NAS (default `192.168.1.130:50001`), DIDL-Lite parsing, media streamed directly from the NAS | none |
| **Syno API** | Synology File Station: `SYNO.API.Auth` login (SID session, auto re-login on expiry), `SYNO.FileStation.List` browsing, `SYNO.FileStation.Download` streaming URLs | DSM username + password |
| **Full-card search** | "NAS" button on every movie/series page; fuzzy title matching (Levenshtein + release-tag cleaning + Cyrillic transliteration), top-10 results — DLNA first, Syno root folder as fallback | depends on source |

## Features

- Server list: configured DLNA server + Syno API card (when DSM credentials are set) + native Samsung allshare devices on Tizen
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
3. Open **NAS Media** in the main menu

## Settings (Lampa → Settings → NAS Media)

| Key | Default | Description |
|---|---|---|
| `nas_media_server` | `192.168.1.130:50001` | DLNA server host:port — **50001**, not the DSM port 5000/5001 |
| `nas_media_folder` | *(empty = root)* | Folder path for the full-card search, `/`-separated from the DLNA root |
| `nas_syno_address` | `http://192.168.1.130:5000` | Synology DSM address — use **http://…:5000**, not https :5001 (self-signed certificate) |
| `nas_syno_user` | *(empty = Syno source disabled)* | DSM username |
| `nas_syno_pass` | *(empty)* | DSM password (stored locally in Lampa storage) |
| `nas_syno_root` | `/` | File Station path to browse first, e.g. `/` or `/video` |

## Requirements

- Lampa on a TV/box (Android TV, Tizen, webOS) — WebViews there allow direct connections to the NAS
- DLNA/UPnP **Media Server** package enabled on the NAS (Synology default port 50001)
- DSM account for the optional Syno API source (File Station is built into DSM; Video Station is not required)

## Notes

- **No automatic discovery**: browsers cannot send UDP (SSDP/mDNS), so network discovery would require a helper service. Enter the NAS address once in settings — it is prefilled with defaults. On Tizen, native allshare discovery still works.
- **PC browsers block direct NAS calls** (CORS + local-network permission) — this plugin is meant for TV/box WebViews. A desktop browser tab on a public site cannot reach the NAS directly, regardless of the API used.
- Browser playback of MKV depends on codecs (H.264/AAC plays; DTS/AC3 audio may not — use Lampa's external player option on Android if needed).
- Seeking on Syno API streams depends on whether DSM's `entry.cgi` honors Range requests.

## Credits

Merged from **DLNA** by cub.red, **SynoDLNA** and **Synology NAS** by and7ey. Built for Lampa.
