# HFS-NVR

**IP-camera NVR plugin for [HFS 3.x](https://github.com/rejetto/hfs)** — a live camera wall, JPEG live view, continuous recording to disk, and ONVIF PTZ control, all served from your existing HFS server.

HFS-NVR turns HFS into a small network video recorder. It spawns a bundled Node recorder daemon that drives `ffmpeg` to record segmented MP4 clips and produce the browser's JPEG live stills, then serves the whole thing (live wall, recordings browser, PTZ pad and camera setup) from a configurable public URL — by default `/hfs-nvr`.

No compilation, no `npm install`, and no Python is required. The recorder runs on the very Node.js runtime HFS already ships.

---

## Screenshots

![Live camera wall](screenshot-1.png)

![Recordings browser](screenshot-2.png)

![PTZ control](screenshot-3.png)

---

## Highlights

- **Live camera wall** — one card per camera, refreshed as a JPEG slide show (no HLS player, works in every browser).
- **Segmented MP4 recording** — continuous recording to disk, with retention pruning and per-clip poster thumbnails.
- **Single RTSP session per camera** — one `ffmpeg` process opens the stream once and fans it out to *both* live stills and recording, so cameras that allow only one client at a time work correctly.
- **ONVIF PTZ** — pan/tilt/zoom, home, and presets, proxied through the server so camera credentials never reach the browser.
- **Camera discovery** — WS-Discovery multicast plus a private-address TCP port sweep to find cameras you have not configured.
- **Diagnostics that explain themselves** — ONVIF probe + real `ffmpeg` stream test with a plain-language verdict.
- **Per-page access control** — independent audiences for the Live, Recordings and PTZ pages, using HFS accounts and groups.
- **Any storage volume** — live stills, logs and recordings can live on an external disk or NAS. The dashboard's small state JSON always stays local, so a missing disk cannot take the UI down.
- **Self-healing streams** — socket timeouts, a no-video stall watchdog, and exponential-back-off restarts.
- **ffmpeg resolved automatically** — a system `ffmpeg` wins; otherwise a bundled build, with an opt-in download-and-install for the host's OS and CPU (Windows / Linux / macOS, x64 / arm64 / armhf).

---

## Requirements

| | |
|---|---|
| **HFS** | 3.x with plugin API `13.1` or newer (`exports.apiRequired = 13.1`) |
| **Runtime** | The Node.js runtime HFS ships — nothing else |
| **ffmpeg** | A system `ffmpeg` on `PATH`, a binary in [`dist/bin/ffmpeg/`](dist/bin/ffmpeg), or the opt-in automatic download |
| **Cameras** | Any RTSP source; ONVIF for PTZ and for auto-discovery of stream URLs |

---

## Installation

1. Copy the **contents of [`dist/`](dist)** into a folder named `hfs-nvr` inside your HFS **`plugins`** folder — so you end up with `plugins/hfs-nvr/plugin.js`.
2. In **HFS Admin → Plugins**, enable **hfs-nvr**.
3. Provide an `ffmpeg` (see [ffmpeg setup](#ffmpeg-setup)) — either install one system-wide, drop a binary into [`dist/bin/ffmpeg/`](dist/bin/ffmpeg), or enable the automatic download in the plugin settings.
4. Open the camera setup page from the link HFS shows in the plugin's admin panel: **Open camera setup →**, or browse to `http://<your-hfs>/hfs-nvr/admin.html`.

The setup page ([`dist/web/admin.html`](dist/web/admin.html)) is the single place the plugin is configured. It is administrator-only.

---

## ffmpeg setup

The plugin resolves `ffmpeg` in this order (see [`pickFfmpeg()`](dist/plugin.js:856)):

1. The path typed into the **ffmpeg** setting, if it is not `auto`.
2. A working **system** `ffmpeg` found on `PATH`, `/usr/bin`, or `/usr/local/bin`.
3. A build for **this machine** in [`dist/bin/ffmpeg/`](dist/bin/ffmpeg) (pre-seeded or previously downloaded).
4. The plain `ffmpeg` command as a last resort.

### Automatic download (opt-in, **off by default**)

Enable **Allow automatic download & install of ffmpeg** in the plugin settings. When on — and only when no usable `ffmpeg` exists — the plugin downloads a prebuilt binary for `process.platform` + `process.arch` into the plugin (or into the plugin storage folder if the plugin directory is read-only). That means **running a third-party binary fetched over the network**, so enable it only if you accept that risk.

### Manual install

From your installed plugin folder, run the bundled helper ([`dist/bin/ffmpeg/ffmpeg-provider.js`](dist/bin/ffmpeg/ffmpeg-provider.js)) for the exact file name, download URL and verification steps for this machine:

```sh
node bin/ffmpeg/ffmpeg-provider.js            # name, URL and verify steps for THIS machine
node bin/ffmpeg/ffmpeg-provider.js --check    # what is already usable here
node bin/ffmpeg/ffmpeg-provider.js --install ./ffmpeg   # copy into place and prove it runs
```

`--install` copies your file to the exact place the plugin reads, makes it executable, and runs `-version` to prove it works. It does **not** verify provenance — check the checksum yourself first.

Supported builds: Windows `x64`/`ia32`/`arm64`, Linux `x64`/`arm64`/`arm`/`ia32`, macOS `x64`/`arm64`.

> **Containers:** a `noexec` mount cannot be fixed with `chmod`. Mount the plugin (or plugin storage) volume with `exec`.

---

## First camera

On the **Setup** page:

1. **Scan** — finds cameras you have not configured yet, using ONVIF WS-Discovery plus a TCP port sweep of *private addresses only* (a scan covers at most a `/24`). It only reports; nothing it finds changes a camera row.
2. **Add a camera row** by hand, or paste a URL a scan found.
3. **Probe & test** — asks the camera for its own stream URLs (`GetStreamUri`), then decodes three seconds of the stream with the *same* `ffmpeg` and transport the recorder uses. A passing test means the recorder can use it too.
4. Tick **Record** and/or **Live** for the camera and **Save**.

Camera credentials may be typed either into the **Stream URL** or into the separate **Username** / **Password** fields — the latter is preferred, and they are merged into the recorder config server-side.

**Export / Import**, beside **Scan** and **Manual**, moves the camera list between servers or keeps a backup as a JSON file. **Export** writes the camera rows *including usernames and passwords*, so store the file securely. On import, choose **Replace list** or **Append** (append skips a camera whose stream URL is already in the list); the import only fills the form, so press **Save** to apply it.

---

## Configuration reference

All settings are edited on the Setup page. Most values live in the plugin schema ([`exports.config`](dist/plugin.js:49)) and are stored by HFS; the camera list itself is stored in the plugin's own storage folder at `config/camera_list.json` (mode `0600`), not in HFS's config file, so a large camera list never bloats the HFS YAML. HFS's own plugin form hides the value fields and keeps only the setup link, so there is exactly one editor.

### Core

| Setting | Default | Description |
|---|---|---|
| **Recorder** | on | Master switch. Off stops recording and live updates. |
| **Timezone** | server | IANA zone used for folder dates, clip names, logs and state. Named zones handle DST. Only new recordings are affected. |
| **Web path** | `/hfs-nvr` | Public URL prefix. Must start with `/` and cannot be `/`. The storage subfolder is named after it, lowercased (`hfs_nvr`). |
| **Link in HFS user panel** | off | Adds an **HFS NVR** button to HFS's user panel, shown only to accounts allowed to open at least one page. |

### Access control

Access is decided **per page**; there is no site-wide gate. The HFS administrator always passes every page. Default for every page is **No one (administrator only)**, so a fresh install is private.

| Setting | Values |
|---|---|
| **Live page — who can open it** | No one / Anyone (open) / Any HFS account / Selected accounts |
| **Live page — allowed accounts** | HFS accounts/groups (used when the above is *Selected accounts*) |
| **Recordings page — who can open it** | as above |
| **Recordings page — allowed accounts** | HFS accounts/groups |
| **PTZ page — who can open it** | as above |
| **PTZ page — allowed accounts** | HFS accounts/groups |
| **Clips & PTZ — who can delete clips and edit presets** | Anyone who can open the page / Selected accounts / No one |
| **Clips & PTZ — allowed accounts** | HFS accounts/groups (used when the above is *Selected accounts*) |

One control governs both destructive writes (deleting clips **and** editing PTZ presets). The page the caller is on still gates each one separately, so someone who cannot open the PTZ page can never touch a preset.

### Stream & recording

| Setting | Default | Description |
|---|---|---|
| **RTSP transport** | TCP | TCP (default) or UDP (some cameras). |
| **RTSP timeout (seconds)** | 15 | Socket silence before `ffmpeg` gives up so the recorder retries. `0` = no timeout. |
| **Restart if no video (seconds)** | 90 | Stall watchdog for a connected camera that stops sending frames. Live-on cameras only. `0` = off. |
| **Audio stream** | Convert to AAC | AAC (default) / Copy from camera / Disabled. PCM A-law cannot be stored in MP4. |
| **Clip length (minutes)** | 10 | Segment length before `ffmpeg` starts a new file. |
| **Retention (days)** | 7 | Delete clips older than this. `0` = keep forever. |
| **Live view frames per second** | 5 | Refresh rate for the live viewer and PTZ preview (1–10). |

### Recording encoding

Only applies when **Record encoding** is set to re-encode; copying costs no CPU and keeps the camera's own codec.

| Setting | Default | Description |
|---|---|---|
| **Record encoding** | Copy from camera | Re-encode to H.264 (smaller files) or copy. Live view is never re-encoded. |
| **Record quality (CRF)** | 28 | H.264 quality 0–51; lower is better and larger. |
| **Record encoder speed** | veryfast | `ultrafast` … `slow`; slower = smaller files, more CPU. |
| **Record frame rate (fps)** | 12 | Downsample recordings. `0` = keep the camera rate. |

### Storage

| Setting | Default | Description |
|---|---|---|
| **Storage volume (detected)** | — | Writable volumes detected for this machine, re-detected on **Reload**. Picking one wins over the manual path. |
| **Storage folder (manual path)** | — | Absolute path used as a *parent* folder. The plugin creates `<chosen>/<web path>/{live,logs,recordings}` inside it. Empty keeps everything in the plugin's storage folder. |
| **ffmpeg** | `auto` | `auto`, or a full path to force a specific binary. |

### Cameras (per row)

| Field | Description |
|---|---|
| **ID** | Unique slug used for folders. |
| **Name** | Display name. |
| **Stream URL** | e.g. `rtsp://host:554/path`. Put the login in Username/Password instead. |
| **Username / Password** | Camera login; most cameras refuse the stream without one. |
| **On** | Master switch for this camera. |
| **Hide** | Leave the camera off the Live wall while it is offline (display-only; never reaches the recorder). |
| **Live** | Show on the Live wall and PTZ preview. Off still records. |
| **Record** | Save continuous MP4 clips. Off stores nothing. |
| **PTZ** | Let the PTZ page move this camera (requires ONVIF PTZ). |
| **Invert PTZ left/right · up/down** | Correct direction for cameras that are wired/ mounted inverted. |
| **ONVIF URL** | Optional; blank derives from the Stream URL's host. Accepts a URL or just `host[:port]`. |
| **Order** | Optional numeric sort position (2 before 10). Unnumbered cameras come after, in list order. |

---

## The pages

| Page | Path | Purpose |
|---|---|---|
| **Live** | [`dist/web/index.html`](dist/web/index.html) → `index.html` | Camera wall + full-screen viewer with zoom/pan. Each card is a JPEG slide show; a badge reports STARTING / LIVE / WAITING FOR FRAME / SIGNAL LOST. |
| **Recordings** | [`dist/web/recordings.html`](dist/web/recordings.html) → `recordings.html` | Browse, sort, filter, play and download clips; delete clips (if permitted). Reads the recorder's clip index at `state/recordings.json`. |
| **PTZ** | [`dist/web/ptz.html`](dist/web/ptz.html) → `ptz.html` | Arrow pad, zoom, speed, keyboard control, home, and full preset management (go / overwrite / add / delete). Server-side ONVIF calls only. |
| **Setup** | [`dist/web/admin.html`](dist/web/admin.html) → `admin.html` | The Settings panel, camera rows, network scan, and the probe & test tool. Administrator only. |

Each page carries its own **?** help overlay explaining exactly what it does.

---

## Storage layout

With **no** storage folder chosen, everything stays inside the plugin's HFS storage folder:

```
<plugin storage>/
├── config/          # small JSON: recorder config (0600), camera_list.json (0600, the
│                    #   editable camera list), cameras.json (recorder status), and the
│                    #   other state files: recordings.json, health.json, access.json,
│                    #   control.json, tls_pins.json
├── live/<camId>/    # snap.jpg / thumb.jpg  (standalone runs only — see below)
├── recordings/<camId>/*.mp4
└── logs/            # recorder.log and per-camera logs
```

When a **storage folder** is chosen, `live/`, `logs/` and `recordings/` move under `<chosen>/<web path slug>/`, while the `config/` JSON **always stays local** so a missing disk cannot take the dashboard down.

**Live stills are held in memory.** When the plugin supervises the recorder, JPEG frames are streamed over the recorder's stdout and kept as the newest frame per camera in the parent process — nothing is written to disk while a camera is merely watched. A standalone recorder run keeps writing `snap.jpg` / `thumb.jpg` under `live/`.

### Published state files

Served under `state/`, from an allow-list only:

| File | Consumed by |
|---|---|
| `access.json` | Generated **per request** (what *this* caller may do), never read from disk. |
| `cameras.json` | Per-camera status, error text, snapshot paths (generated by the recorder; the editable list is `config/camera_list.json`). |
| `recordings.json` | Clip index for the Recordings page. |
| `health.json` | Recorder version, uptime, timezone, ffmpeg version, storage flags. |
| `config_error.json` | Reported to administrators when the recorder config is invalid. |

---

## HTTP endpoints

All under the configured web path (default `/hfs-nvr`). Mutating endpoints require a custom request header **and** a same-site `Origin`, and are rate-limited per caller.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Redirects to `/` + trailing slash. |
| `GET` | `live/<camId>/snap.jpg` & `thumb.jpg` | Newest in-memory JPEG frame (falls back to disk for a standalone run). `ETag` + `304` supported. |
| `GET` | `recordings/<camId>/<file>.mp4` | Clip streaming with full HTTP `Range` support. |
| `GET` | `state/*.json` | State files (allow-listed). |
| `POST` | `ptz?cam=<id>&action=<move\|stop\|home\|sethome\|presets\|preset\|setpreset\|removepreset>` | ONVIF PTZ control. Header `x-hfs-nvr: ptz`. |
| `POST` | `probe?cam=<id>&action=<streams\|test>&target=<config\|index>` | ONVIF probe / `ffmpeg` stream test. Header `x-hfs-nvr: probe`. |
| `POST` | `scan?action=<suggest\|discovery\|ports>` | Network scan. Header `x-hfs-nvr: scan`. Administrator only. |
| `POST` | `config?action=<get\|set>` | Read/write plugin settings. Header `x-hfs-nvr: config`. Administrator only. |
| `DELETE` | `recordings/<camId>/<date>/<file>` | Delete one clip. Header `x-hfs-nvr: delete`. |

Anything other than `GET`, `HEAD`, `POST` or `DELETE` returns `405`.

---

## Bundled tools

| Tool | Description |
|---|---|
| [`dist/bin/recorder/nvr_recorder.js`](dist/bin/recorder/nvr_recorder.js) | The recorder daemon. Runs on HFS's own Node runtime; supervises one `ffmpeg` per camera, prunes retention, writes state. Can be run standalone: `node bin/recorder/nvr_recorder.js --config nvr_config.json` (add `--check-config` to validate and exit). |
| [`dist/bin/ffmpeg/ffmpeg-provider.js`](dist/bin/ffmpeg/ffmpeg-provider.js) | Locates, downloads or installs the right `ffmpeg` for this machine. |
| [`dist/bin/tools/onvif-probe.py`](dist/bin/tools/onvif-probe.py) | Standalone ONVIF diagnostic (Python 3 standard library only). Answers whether a camera speaks ONVIF, on which port, and which stream URLs it exposes. Passwords are never printed and logins are stripped from URLs. |

From your installed plugin folder:

```sh
python3 bin/tools/onvif-probe.py 192.168.1.142 --user admin --pass secret
python3 bin/tools/onvif-probe.py 192.168.1.142 --user admin --pass secret --ffprobe
```

---

## Security notes

- **Credentials stay on the server.** The browser never talks to a camera and never sees its ONVIF login. Credential-bearing URLs are redacted from all diagnostic output ([`redactUrls()`](dist/plugin.js:1928), [`scrubProbeText()`](dist/plugin.js:1943)); the recorder config and the editable camera list (`config/camera_list.json`) are written `0600`.
- **ONVIF TLS pinning (trust on first use).** For `https://` ONVIF URLs, the first certificate seen for a host:port is pinned by `fingerprint256` and verified *before* any request (and its camera login) is written. A re-flashed camera needs `config/tls_pins.json` deleted. Stored in [`TLS_PINS`](dist/plugin.js:1380).
- **Same-site + marker-header guards** on every mutating endpoint, plus per-caller token-bucket rate limiting ([`RATE`](dist/plugin.js:2134)).
- **Scanner is private-only.** The network scan refuses any non-private target before a socket opens (and excludes the cloud metadata range `169.254.0.0/16`), caps a batch at a `/24`, and runs one scan at a time.
- **State files are allow-listed**, and paths are validated so nothing outside `web/`, `live/`, `recordings/` or `config/` is reachable — the recorder config and `logs/` are never served.
- **Fail-closed access.** Any unknown access mode resolves to `none` (administrator only).

---

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Camera stuck on **CONNECTING** | Half-open RTSP connection. Lower **RTSP timeout**, or rely on **Restart if no video**. |
| Recordings abort; camera looks offline | Camera sends PCM A-law audio. Set **Audio stream → Convert to AAC**. |
| `spawn .../ffmpeg EACCES` | The `+x` bit was lost when copying the folder. The plugin re-`chmod`s automatically; on a `noexec` mount, remount with `exec`. |
| `ffmpeg not found` | Install `ffmpeg` system-wide, drop a binary into [`dist/bin/ffmpeg/`](dist/bin/ffmpeg), or enable the automatic download. |
| PTZ arrows do nothing | Camera has no ONVIF PTZ service, or the **PTZ** tick is off for the row. Run the probe — `PTZ service: no` means streaming-only firmware. |
| Times look shifted | Container is in UTC; pick your zone in the **Timezone** setting. |
| A camera allows only one client | Normal — HFS-NVR uses a single RTSP session per camera for both live and recording. |
| No live frames and JPEGs piling up under `live/` | The deployed [`nvr_recorder.js`](dist/bin/recorder/nvr_recorder.js) is an older build that ignores the in-memory relay. Ship the current recorder. |

---

## Repository layout

Only `dist/` is installed into HFS; the rest is docs and preview material.

```
hfs-nvr/                         # GitHub repository root
├── dist/                        # ← the installable plugin (copy this into plugins/hfs-nvr/)
│   ├── plugin.js                # HFS plugin entry: middleware, ONVIF PTZ, probe, scan,
│   │                            #   settings HTTP endpoint, access control, supervision
│   ├── web/                     # Dashboard (served as static assets)
│   │   ├── index.html           #   Live wall
│   │   ├── recordings.html      #   Clip browser
│   │   ├── ptz.html             #   PTZ pad
│   │   ├── admin.html           #   Setup / settings / scan / probe
│   │   ├── css/style.css
│   │   └── js/common.js
│   └── bin/
│       ├── recorder/nvr_recorder.js # Recorder daemon (Node, no deps)
│       ├── ffmpeg/ffmpeg-provider.js# ffmpeg locator/downloader/installer
│       └── tools/onvif-probe.py     # Standalone ONVIF diagnostic (optional)
├── screenshot-1.png             # Preview images
├── screenshot-2.png
├── screenshot-3.png
├── README.md                    # This file
└── LICENSE                      # MIT
```

---

## License

HFS-NVR is released under the [MIT License](LICENSE) © 2026 buildnbrk.

### Relationship to HFS

HFS itself is licensed under **GPL-3.0** (`license` in HFS's `package.json`, and its `LICENSE.txt`) and loads plugins in-process with `require()`. MIT is **compatible** with the GPL — a permissive license whose code may be combined into a GPL-licensed whole — so there is no license conflict between this plugin and its host:

- Distributed **separately** as an add-on against HFS's documented plugin API, the plugin is its own work and may carry MIT.
- Distributed **bundled with, or as a derivative of,** HFS, the combined distribution must honour GPL-3.0. MIT permits that (it is one-way compatible), so nothing here blocks it.

### Third-party components

- The plugin can download and run prebuilt **ffmpeg** binaries ([`ffmpeg-provider.js`](dist/bin/ffmpeg/ffmpeg-provider.js:1)). Those binaries are third-party works with their own licenses (ffmpeg is LGPL-2.1+ or GPL depending on the build; the `ffmpeg-static` releases fetched by default are commonly GPL). If you redistribute them, their terms apply independently of this plugin's MIT.
- The optional [`onvif-probe.py`](dist/bin/tools/onvif-probe.py:1) tool uses only the Python 3 standard library and carries no separate dependency.
