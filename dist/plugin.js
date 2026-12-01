/*
 * HFS-NVR - IP-camera NVR plugin for HFS 3.x (Node/TypeScript rewrite, 3.2.x)
 * ============================================================================
 *
 * This is a self-contained HFS plugin. It:
 *   - spawns/supervises the bundled Node recorder daemon (which drives ffmpeg to
 *     record segmented MP4 files and produce the browser's JPEG live stills),
 *   - publishes an admin configurable list of cameras (RTSP URLs, live/record
 *     toggles), edited on the camera-setup page (web/admin.html),
 *   - writes the recorder config into its storage folder (recorder hot-reloads),
 *   - serves the camera wall + recordings + state from a configurable public URL
 *     (default /hfs-nvr) with proper MIME types and HTTP Range support for video.
 *
 * Install: put this whole folder (hfs-nvr) under the HFS "plugins" folder, then
 * enable it in HFS Admin -> Plugins. No compilation or npm install is required.
 * The recorder runs on the same Node.js runtime HFS ships. ffmpeg is located
 * automatically (a system ffmpeg, or a binary dropped into bin/ffmpeg/); if none is
 * found it can be downloaded for the host's operating system and CPU (Windows/
 * Linux/macOS, x64/arm64/armhf; bare metal or container), but only after the admin
 * allows it in the plugin settings.
 */

'use strict'

const { spawn, spawnSync } = require('child_process')
const crypto = require('crypto')
const dgram = require('dgram')
const fs = require('fs')
const fsp = fs.promises
const http = require('http')
const https = require('https')
const net = require('net')
const os = require('os')
const path = require('path')
const tls = require('tls')
// Downloads/locates the ffmpeg build for the machine HFS is running on.
const ffmpegProvider = require('./bin/ffmpeg/ffmpeg-provider.js')

// ---------------------------------------------------------------------------
// static metadata (HFS reads these for plugin discovery / admin panel)
// ---------------------------------------------------------------------------
exports.version = 2.1
exports.description = "IP-camera NVR: live camera wall, JPEG live view and continuous recording to disk (ffmpeg + node recorder), served from HFS"
exports.apiRequired = 13.1

// ---------------------------------------------------------------------------
// admin config (HFS Admin -> Plugins -> hfs-nvr)
// ---------------------------------------------------------------------------
exports.config = {
  recorderEnabled: {
    type: 'boolean',
    defaultValue: true,
    label: 'Recorder',
    helperText: 'Runs the recorder (Node + ffmpeg). Off stops recording and live updates.',
  },
  timezone: {
    type: 'select',
    defaultValue: '',
    label: 'Timezone',
    options: {
      'Use the server timezone': '',
      'UTC': 'UTC',
      'US Eastern - New York / Detroit': 'America/New_York',
      'US Central - Chicago': 'America/Chicago',
      'US Mountain - Denver': 'America/Denver',
      'US Arizona - Phoenix (no DST)': 'America/Phoenix',
      'US Pacific - Los Angeles': 'America/Los_Angeles',
      'US Alaska - Anchorage': 'America/Anchorage',
      'US Hawaii - Honolulu': 'Pacific/Honolulu',
      'Canada Eastern - Toronto': 'America/Toronto',
      'Canada Pacific - Vancouver': 'America/Vancouver',
      'Brazil - Sao Paulo': 'America/Sao_Paulo',
      'UK - London': 'Europe/London',
      'Central Europe - Berlin / Paris / Rome': 'Europe/Berlin',
      'Eastern Europe - Athens / Helsinki': 'Europe/Athens',
      'Portugal - Lisbon': 'Europe/Lisbon',
      'South Africa - Johannesburg': 'Africa/Johannesburg',
      'India - Kolkata': 'Asia/Kolkata',
      'China - Shanghai': 'Asia/Shanghai',
      'Japan - Tokyo': 'Asia/Tokyo',
      'Australia Eastern - Sydney': 'Australia/Sydney',
      'Australia Western - Perth': 'Australia/Perth',
      'New Zealand - Auckland': 'Pacific/Auckland',
    },
    helperText: 'Used for recording folder dates, clip filenames, logs and the state JSON. "Use the server timezone" follows HFS itself, which is often UTC inside a container, so pick your zone if times look shifted. Named zones handle daylight saving. Only new recordings are affected.',
  },
  basePath: {
    type: 'string',
    defaultValue: '/hfs-nvr',
    label: 'Web path',
    helperText: 'Public URL prefix for the camera wall. Must start with / and cannot be / alone (default /hfs-nvr). The storage subfolder is named after it, lowercased (hfs_nvr). Saving moves this page to the new address by itself.',
  },
  // Kept next to "Web path" on purpose: both are about how users reach the site.
  userPanelLink: {
    type: 'boolean',
    defaultValue: false,
    label: 'Link in HFS user panel',
    helperText: 'Adds an "HFS NVR" button to HFS\'s user panel (the menu behind your username), so users do not need to know the address. It follows the Web path and appears only for accounts allowed to open at least one page. Off by default.',
  },
  // ---- per-page audiences ---------------------------------------------------
  // There is no site-wide gate any more: these three settings ARE the rules, and
  // nothing is reachable until a page is granted. "No one (administrator only)"
  // is the default, so an unconfigured install is administrator-only. The HFS
  // administrator always passes every page. The retired "Who can open the NVR
  // site" / "Same as site gate" controls are gone; on upgrade the old site gate
  // is moved into these three by migrateAccessScheme().
  liveAccess: {
    type: 'select',
    defaultValue: 'none',
    label: 'Live page — who can open it',
    options: {
      'No one (administrator only)': 'none',
      'Anyone (open)': 'open',
      'Any HFS account': 'hfs',
      'Selected accounts': 'users',
    },
    helperText: 'Who may open the Live page. "Anyone (open)" needs no login, so exposure is then up to your firewall or proxy; "Any HFS account" needs a login; "Selected accounts" needs one of those listed below. Default "No one" is administrator only.',
  },
  liveUsers: {
    type: 'username',
    multiple: true,
    defaultValue: [],
    label: 'Live page — allowed accounts',
    helperText: 'Used only when the Live page audience is "Selected accounts". Empty = administrator only.',
  },
  recAccess: {
    type: 'select',
    defaultValue: 'none',
    label: 'Recordings page — who can open it',
    options: {
      'No one (administrator only)': 'none',
      'Anyone (open)': 'open',
      'Any HFS account': 'hfs',
      'Selected accounts': 'users',
    },
    helperText: 'Who may open the Recordings page. The choices work exactly as on the Live page; the accounts listed below apply when this is "Selected accounts". Default "No one" is administrator only.',
  },
  recUsers: {
    type: 'username',
    multiple: true,
    defaultValue: [],
    label: 'Recordings page — allowed accounts',
    helperText: 'Used only when the Recordings page audience is "Selected accounts". Empty = administrator only.',
  },
  ptzAccess: {
    type: 'select',
    defaultValue: 'none',
    label: 'PTZ page — who can open it',
    options: {
      'No one (administrator only)': 'none',
      'Anyone (open)': 'open',
      'Any HFS account': 'hfs',
      'Selected accounts': 'users',
    },
    helperText: 'Who may open the PTZ page, where cameras are moved and presets edited. The choices work exactly as on the Live page. Default "No one" is administrator only.',
  },
  ptzUsers: {
    type: 'username',
    multiple: true,
    defaultValue: [],
    label: 'PTZ page — allowed accounts',
    helperText: 'Used only when the PTZ page audience is "Selected accounts". Empty = administrator only.',
  },
  // ONE control for both kinds of destructive write a viewer can make: deleting
  // recordings and editing PTZ presets (save, overwrite, delete, and setting a
  // new home). They share the same trust question -- "who may change what the
  // system keeps?" -- so a single audience governs both. The page the caller is
  // on still gates each one separately: deleting needs the Recordings page and
  // presets need the PTZ page, so a viewer who cannot open the PTZ page can
  // never touch a preset however this is set.
  delAccess: {
    type: 'select',
    defaultValue: 'none',
    label: 'Clips & PTZ — who can delete clips and edit presets',
    options: {
      'Anyone who can open the page': 'inherit',
      'Selected accounts': 'users',
      'No one (administrator only)': 'none',
    },
    helperText: 'Who may delete clips and edit PTZ presets. "Anyone who can open the page" follows each page\'s own audience, so someone who cannot open the PTZ page still cannot edit a preset. Default "No one" is administrator only.',
  },
  delUsers: {
    type: 'username',
    multiple: true,
    defaultValue: [],
    label: 'Clips & PTZ — allowed accounts',
    helperText: 'Used only when the control above is "Selected accounts"; these accounts may both delete clips and edit presets.',
  },
  ffmpeg: {
    type: 'string',
    defaultValue: 'auto',
    label: 'ffmpeg',
    helperText: 'auto = use a working system ffmpeg if there is one, then a binary already in bin/ffmpeg/, and only download one when "Allow automatic download & install of ffmpeg" is on. Type a full path to force a specific binary.',
  },
  ffmpegAutoInstall: {
    type: 'boolean',
    defaultValue: false,
    label: 'Allow automatic download & install of ffmpeg',
    helperText: 'Off by default. When on, and the ffmpeg setting is "auto" with no usable ffmpeg present, the plugin downloads a prebuilt ffmpeg from the internet into the plugin and runs it. That runs a third-party binary fetched over the network, so switch it on only if you accept that risk. Left off, install ffmpeg yourself and drop the binary into bin/ffmpeg/ - the plugin proves it runs before using it. Run "node bin/ffmpeg/ffmpeg-provider.js" for the file name, download URL and steps for this machine.',
  },
  rtsp_transport: {
    type: 'select',
    defaultValue: 'tcp',
    label: 'RTSP transport',
    options: { 'TCP (default)': 'tcp', 'UDP (some cameras)': 'udp' },
  },
  rtspTimeout: {
    type: 'number',
    defaultValue: 15,
    min: 0,
    max: 300,
    label: 'RTSP timeout (seconds)',
    helperText: 'How long ffmpeg waits for camera data before giving up and letting the recorder retry. Default 15; 0 = no timeout. This is what stops a half-open connection (rebooted camera, dropped Wi-Fi) leaving a camera on CONNECTING. The recorder skips it if the ffmpeg build has no such option, and "Restart if no video" then does the recovering.',
  },
  stallTimeout: {
    type: 'number',
    defaultValue: 90,
    min: 0,
    max: 3600,
    label: 'Restart if no video (seconds)',
    helperText: 'Watchdog for a camera that stays connected but stops sending video: after this long with no new frame the recorder reconnects instead of waiting for a restart. Default 90; 0 = off. Applies only to cameras with Live on, which are the ones producing frames to judge.',
  },
  recordEncode: {
    type: 'select',
    defaultValue: 'off',
    label: 'Record encoding',
    options: {
      'Re-encode to H.264 (smaller files)': 'h264',
      'Copy from camera (no re-encode)': 'off',
    },
    helperText: 'Copy (the default) costs no CPU and keeps the camera\'s own codec and bitrate. Re-encoding to H.264 shrinks recordings, at roughly one CPU core per 1080p camera; the quality, encoder speed and frame rate settings below then apply. Live view is never re-encoded.',
  },
  recordCrf: {
    type: 'number',
    defaultValue: 28,
    min: 0,
    max: 51,
    label: 'Record quality (CRF)',
    helperText: 'H.264 quality target, 0-51: lower = better and larger, higher = smaller. 23 near-lossless, 28 a good surveillance default, 32 aggressive. The main size dial.',
  },
  recordPreset: {
    type: 'select',
    defaultValue: 'veryfast',
    label: 'Record encoder speed',
    options: {
      'ultrafast (lowest CPU, largest)': 'ultrafast',
      'veryfast (recommended)': 'veryfast',
      'fast': 'fast',
      'medium (smaller, more CPU)': 'medium',
      'slow (smallest, most CPU)': 'slow',
    },
    helperText: 'Slower presets make smaller files at the same CRF but use more CPU. veryfast is a safe realtime default; raise it only if the host has CPU to spare.',
  },
  recordFps: {
    type: 'number',
    defaultValue: 12,
    min: 0,
    max: 60,
    label: 'Record frame rate (fps)',
    helperText: 'Downsample recorded video to this many frames per second (a big size saver; 12 is plenty for surveillance). 0 = keep the camera frame rate.',
  },
  audioMode: {
    type: 'select',
    defaultValue: 'aac',
    label: 'Audio stream',
    options: {
      'Convert to AAC (default)': 'aac',
      'Copy from camera': 'copy',
      'Disabled (video only)': 'off',
    },
    helperText: 'AAC is the default because PCM A-law / PCM audio cannot be stored in MP4 - the recording aborts and the camera looks offline. Choose Copy only for cameras that already send AAC or MP3.',
  },
  storagePick: {
    type: 'select',
    defaultValue: '',
    label: 'Storage volume (detected)',
    options: storagePickOptions(),
    helperText: 'Writable volumes this machine can see, re-detected each time you press Reload. Picking one wins over the path below. The volume is a parent folder: the plugin creates a subfolder named after the web path (/hfs-nvr -> hfs_nvr) holding live/, logs/ and recordings/.',
  },
  storageDir: {
    type: 'string',
    defaultValue: '',
    label: 'Storage folder (manual path)',
    helperText: 'Only needed when nothing is picked above. Absolute path of a writable folder (e.g. /mnt/nvr on Linux, D:\\nvr or \\\\nas\\nvr on Windows), used as a parent folder exactly like a picked volume. Empty keeps everything in the plugin\'s own storage folder. The small JSON the site reads always stays local.',
  },
  retention_days: {
    type: 'number',
    defaultValue: 7,
    min: 0,
    label: 'Retention (days)',
    helperText: 'Delete recordings older than this. Default 7; 0 = keep forever. The recorder removes a clip shortly after it becomes due.',
  },
  clipMinutes: {
    type: 'number',
    defaultValue: 10,
    min: 1,
    max: 1440,
    label: 'Clip length (minutes)',
    helperText: 'How long each recorded file is before ffmpeg starts a new one. Default 10; existing files are left as they are.',
  },
  liveSnapFps: {
    type: 'number',
    defaultValue: 5,
    min: 1,
    max: 10,
    label: 'Live view frames per second',
    helperText: 'Refresh rate for the live viewer and PTZ preview, in frames per second. 1 = one frame a second, the cheapest; 5 = the default; 10 = smoothest and heaviest. Frames come from memory, not disk.',
  },
  cameras: {
    type: 'array',
    defaultValue: [],
    label: 'Cameras',
    helperText: 'One row per camera. Use Scan to find cameras on the network, or Manual to add a row yourself. Recordings go under the storage folder set above.',
    fields: {
      id: { label: 'ID', $width: 100, helperText: 'unique slug used for folders' },
      name: { label: 'Name', $width: 140 },
      url: { label: 'Stream URL', $width: 330, helperText: 'e.g. rtsp://host:554/path — put camera login in Username/Password instead of the URL' },
      username: { label: 'Username', $width: 110, helperText: 'Camera login — most cameras refuse the stream without one' },
      password: { label: 'Password', $width: 110, inputProps: { type: 'password' }, helperText: 'Camera password — most cameras refuse the stream without one' },
      // Short descriptions under each tick. The setup page prints them beneath
      // their box (see camFieldHtml in web/admin.html), and so does the HFS
      // admin form: On/Hide/Live/Record look alike but do different jobs, so the
      // blurb is what tells them apart.
      enabled: {
        type: 'boolean', defaultValue: true, label: 'On',
        helperText: 'Master switch. Off stops this camera completely: no live view and no recording.',
      },
      // Display-only: the value never reaches the recorder, so ticking it cannot
      // bounce a stream (see hideOfflineCameraIds below). Kept above Live on
      // purpose: Hide qualifies the Live wall, so it reads before the switch it
      // qualifies (the setup page draws the fields in this order).
      hideOffline: {
        type: 'boolean', defaultValue: false, label: 'Hide',
        helperText: 'Leave this camera off the Live wall while it is offline, so a dead camera does not clutter it. It returns by itself once the camera is reachable again.',
      },
      live: {
        type: 'boolean', defaultValue: true, label: 'Live',
        helperText: 'Show this camera\'s picture on the Live wall and the PTZ preview. Off still records, but with no visible picture.',
      },
      record: {
        type: 'boolean', defaultValue: true, label: 'Record',
        helperText: 'Save continuous MP4 clips to disk. Off keeps only the live view: nothing is stored.',
      },
      ptz: {
        type: 'boolean', defaultValue: false, label: 'PTZ',
        helperText: 'Let the PTZ page move this camera. Needs ONVIF PTZ support; probing and stream testing work without it.',
      },
      invertX: { type: 'boolean', defaultValue: false, label: 'Invert PTZ left and right' },
      invertY: { type: 'boolean', defaultValue: false, label: 'Invert PTZ up and down' },
      onvifUrl: {
        label: 'ONVIF URL', $width: 240,
        helperText: 'Optional. Blank = derived from the Stream URL\'s host. Type a URL, or just host[:port], when ONVIF lives on another port or path - e.g. 192.168.1.64:8000.',
      },
      order: {
        type: 'number', label: 'Order', $width: 70,
        helperText: 'Optional sort position, compared as a number (2 comes before 10). Unnumbered cameras come after, in list order; use gaps (10, 20, 30) to slot one in later.',
      },
    },
  },
  // Not a value: HFS's 'show_html' field renders static markup inside the plugin's
  // admin form. This is how the admin panel gets a working link to the camera-setup
  // page (web/admin.html) right beside the camera list, which is where it is
  // wanted. Its href is rebuilt from the current web path whenever settings change
  // - see the subscribeConfig handler below, because HFS re-serializes the plugin
  // data on every admin request, so the link always tracks "Web path".
  setupPage: {
    type: 'show_html',
    html: setupLinkHtml('/hfs-nvr'),
  },
}
exports.configDialog = { maxWidth: 'lg' }

// ---------------------------------------------------------------------------
// The camera-setup page (web/admin.html) is now the single place these settings
// are edited, so every VALUE field above is hidden from HFS's own plugin form and
// only the "Open camera setup" link (setupPage) is left there. That is how one
// page replaces Admin -> Plugins -> hfs-nvr without leaving two editors side by
// side.
//
// Hiding rather than removing is deliberate: HFS reads this very schema for each
// field's defaultValue - getPluginConfigFields()/setPluginConfig() use it to
// decide which values are worth storing - and to render the form. A hidden field
// still carries its default and is still served by api.getConfig().
//
// Mechanism: admin/src/pluginOptions.ts drops any field whose showIf(values) is
// falsy, and api.plugins.ts serializes a function-valued showIf to a string for
// the browser to eval. The loop below therefore assigns one showIf() - a function
// that always returns false - to every value field, which hides the field in every
// case, including a brand-new install. The schema stays the contract: the
// setup page renders its form from it (see settingsSchema() below), so the two can
// never disagree about what a setting is.
//
// Not hidden: setupPage, which is markup (type 'show_html') rather than a setting.
for (const key of Object.keys(exports.config)) {
  const field = exports.config[key]
  if (!field || field.type === 'show_html') continue
  field.showIf = () => false
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const WEB_DIR = path.join(__dirname, 'web')
const RECORDER_JS = path.join(__dirname, 'bin', 'recorder', 'nvr_recorder.js')
// The bundled build that actually exists for THIS machine, '' when there is none.
// The heavy lifting -- choosing the build for the host's operating system and CPU,
// and downloading one when it is missing -- lives in bin/ffmpeg/ffmpeg-provider.js,
// which keeps a single source of truth for the platform/arch mapping.
function findBundledFfmpeg() {
  for (const p of ffmpegProvider.candidates()) {
    try { if (fs.existsSync(p)) return p } catch (e) { /* keep looking */ }
  }
  return ''
}
const CONFIG_NAME = 'nvr_config.json'
// The recorder config lives in the local config/ subfolder, next to the state
// JSON. It is never served. NOTE the guard has to be CASE-INSENSITIVE: Windows
// and (by default) macOS resolve filenames case-insensitively, so a deny-list
// keyed on one spelling could be walked around with state/NVR_CONFIG.JSON and the
// config - every camera URL with its credentials - would be served.
// Belt and braces: the state/ branch in the middleware only ever serves the exact
// files in SERVABLE_STATE_FILES, so nothing else under config/ is reachable at
// all, whatever it is called.
const SERVABLE_STATE_FILES = new Set([
  // access.json is generated per request and never read from disk, but it is
  // listed so the stale copy the plugin writes as a fallback is unreachable too.
  'access.json', 'cameras.json', 'recordings.json', 'health.json', 'config_error.json',
])
function configFilePath(storageDir) {
  return path.join(storageDir, 'config', CONFIG_NAME)
}
// The editable camera list lives here, NOT in HFS's config file. The name is
// deliberately different from config/cameras.json, which the recorder daemon
// rewrites continuously with per-camera status. 0600 because it carries camera
// credentials; state/ serving is allow-listed, so this file is never published.
const CAMERA_LIST_NAME = 'camera_list.json'
function cameraListPath(storageDir) {
  return path.join(storageDir || '', 'config', CAMERA_LIST_NAME)
}
let cameraListCache = null
let cameraListStamp = ''
function readCameraList(storageDir) {
  const p = cameraListPath(storageDir)
  let stamp
  try {
    const st = fs.statSync(p)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch (e) {
    if (cameraListStamp !== 'missing:' + p) {
      cameraListCache = []
      cameraListStamp = 'missing:' + p
    }
    return cameraListCache
  }
  if (cameraListCache && cameraListStamp === stamp + ':' + p) return cameraListCache
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
    cameraListCache = Array.isArray(parsed) ? parsed : []
  } catch (e) {
    console.error('[hfs-nvr] cannot read ' + p + ': ' + ((e && e.message) || e))
    // Keep the last good list rather than blanking the recorder config on a
    // transient read/parse error.
    if (!Array.isArray(cameraListCache)) cameraListCache = []
  }
  cameraListStamp = stamp + ':' + p
  return cameraListCache
}
function writeCameraList(storageDir, rows) {
  const p = cameraListPath(storageDir)
  const list = Array.isArray(rows) ? rows : []
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = p + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, p)
  try { fs.chmodSync(p, 0o600) } catch (e) { /* Windows / no-op */ }
  cameraListCache = list
  try {
    const st = fs.statSync(p)
    cameraListStamp = `${st.mtimeMs}:${st.size}:${p}`
  } catch (e) { cameraListStamp = 'written:' + p }
  return list
}
// One-time migration from older versions that kept the camera list in HFS's config.
function migrateCameraList(api) {
  try {
    const legacy = api.getConfig ? api.getConfig('cameras') : null
    if (!Array.isArray(legacy) || !legacy.length) return
    const p = cameraListPath(api.storageDir)
    if (!fs.existsSync(p) || !readCameraList(api.storageDir).length)
      writeCameraList(api.storageDir, legacy)
    api.setConfig('cameras', null)
    api.log('[hfs-nvr] camera list moved from the HFS config file to ' + p)
  } catch (e) {
    try { api.log('[hfs-nvr] camera list migration failed: ' + ((e && e.message) || e)) } catch (_) { /* ignore */ }
  }
}
// One-time migration: older builds wrote nvr_config.json at the storage root.
// Move it into config/ so an upgrade keeps working. Best effort -- the next
// settings save rewrites the file at the new location regardless.
async function migrateConfigFile(storageDir) {
  try {
    const next = configFilePath(storageDir)
    const legacy = path.join(storageDir, CONFIG_NAME)
    if (next === legacy || fs.existsSync(next) || !fs.existsSync(legacy)) return
    await fsp.mkdir(path.dirname(next), { recursive: true })
    await fsp.rename(legacy, next)
  } catch (e) { /* non-fatal: writeConfigAndRestart recreates it */ }
}

// ---------------------------------------------------------------------------
// One-time access-scheme migration
// ---------------------------------------------------------------------------
// Older builds had a single site-wide gate ("Who can open the NVR site") that
// each page could defer to with "Same as site gate". That gate is gone: the
// three page audiences are now the only rules. This moves the retired gate into
// them, ONCE per install.
//
// HFS stores only values that DIFFER from the schema default (see
// setPluginConfig in HFS's src/plugins.ts), so a site left at its old default
// "open" has no stored value at all -- an absent legacy value therefore means
// "was open", and is preserved by granting every page. A brand-new install also
// has no legacy value, but it has no prior plugin state either (no recorder
// config yet), so it is left at the new "No one" default instead. A marker file
// records that the move happened, so the legacy keys are never consulted again.
const ACCESS_SCHEME_VERSION = 2

function accessSchemePath(storageDir) {
  return path.join(storageDir || '', 'config', 'access_scheme')
}
function readAccessScheme(storageDir) {
  try { return parseInt(String(fs.readFileSync(accessSchemePath(storageDir), 'utf8')).trim(), 10) || 0 }
  catch (e) { return 0 }
}
function writeAccessScheme(storageDir) {
  try {
    const p = accessSchemePath(storageDir)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, String(ACCESS_SCHEME_VERSION))
  } catch (e) { /* best effort: read-only storage just re-checks next start */ }
}

// Called from init(), BEFORE the settings subscription, so the first event
// already carries the migrated values. Never throws.
function migrateAccessScheme(api) {
  try {
    if (readAccessScheme(api.storageDir) >= ACCESS_SCHEME_VERSION) return
    // Was this install running before the change? The recorder config is written
    // on the very first settings pass, so its presence means "not brand new". Check
    // BOTH locations: an install that predates the storage move still has the file
    // at the storage root (migrateConfigFile relocates it only later).
    let priorState = false
    try {
      priorState = fs.existsSync(configFilePath(api.storageDir)) ||
                   fs.existsSync(path.join(api.storageDir || '', CONFIG_NAME))
    } catch (e) { /* treat as fresh */ }
    // Record the attempt first: prefer failing closed (a page left at "No one")
    // over re-deriving a grant on the next start.
    writeAccessScheme(api.storageDir)
    if (!priorState) return   // fresh install keeps the new "No one" default

    const legacy = api.getConfig('accessMode')             // undefined when it was the old 'open' default
    const legacyUsers = parseUserList(api.getConfig('allowed_users'))
    const target = legacy === 'none' ? 'none'
      : legacy === 'any' ? 'hfs'
      : legacy === 'hfs' ? (legacyUsers.length ? 'users' : 'hfs')
      : 'open'   // absent, 'open', or any stale value = the old "no gate"
    for (const k of ['liveAccess', 'recAccess', 'ptzAccess']) api.setConfig(k, target)
    if (target === 'users')
      for (const k of ['liveUsers', 'recUsers', 'ptzUsers']) api.setConfig(k, legacyUsers)
    // drop the retired keys so nothing consults them again
    api.setConfig('accessMode', null)
    api.setConfig('allowed_users', null)
    S.log('access: moved the retired site gate to per-page audiences (' + target + ')')
  } catch (e) {
    S.log('access: migration skipped: ' + (e && e.message))
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp3': 'audio/mpeg', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
  '.wasm': 'application/wasm',
}

// current, live state -------------------------------------------------------
const S = {
  base: '/hfs-nvr',
  enabled: true,
  child: null,          // recorder child process
  restartTimer: null,
  framesSeen: 0,        // live frames received from the recorder (0 = not relaying)
  stopping: false,
  configPath: '',
  lastConfigJson: '',   // last recorder config written (for change detection)
  timezone: '',         // configured IANA zone for the recorder ('' = server default)
  ffmpeg: 'ffmpeg',     // the binary the recorder uses, reused by the diagnostics
  transport: 'tcp',     // RTSP transport, reused by the diagnostics
  fails: 0,
  // Per-page audiences. 'none' is the default, so a page nobody was granted is
  // administrator-only. There is no site-wide gate: these three ARE the rules.
  pageAccess: {
    live:       { mode: 'none', users: [] },
    recordings: { mode: 'none', users: [] },
    ptz:        { mode: 'none', users: [] },
  },
  delAccess: 'none',      // 'inherit' | 'users' | 'none'  (combined write control: clip delete + PTZ preset edit; default off)
  delUsers: [],
  getUser: null,          // ctx => username, bound in init()
  belongs: null,          // (ctx, list) => boolean, bound in init()
  isAdmin: null,          // ctx => boolean, bound in init()
  // Settings access for the setup page's HTTP endpoint (see handleConfig). Every
  // read and write goes through HFS's own api.getConfig/api.setConfig, so there is
  // exactly one settings model and one apply path (subscribeConfig).
  getConfig: null,        // key => current value, bound in init()
  setConfig: null,        // (key, value) => void, bound in init()
  getAccount: null,       // username => HFS account, bound in init()
  getUsernames: null,     // () => every HFS account/group name, bound in init()
  recordingsRoot: '',   // filesystem root the recordings/ URL prefix maps to
  liveRoot: '',         // filesystem root the live/ URL prefix maps to
  configDir: '',        // where the state JSON lives (always local)
  log: (...a) => console.log('[hfs-nvr]', ...a),
  setError: () => {},
}

// Live JPEG stills, held in MEMORY. The recorder streams each camera's snapshot
// frames over its stdout (spawned with HFS_NVR_FRAME_RELAY=1) and we keep only
// the newest frame per camera. Every viewer is served from that one buffer, so
// there is no per-frame disk write and any number of users can watch at once --
// the "virtual loop" the cameras themselves do, but with a single RTSP session.
// Frame wire format: [uint32 camIdLen][camId][uint32 jpegLen][jpeg].
const LIVE = { frames: {}, buf: Buffer.alloc(0) }
const FRAME_MAX_ID = 64
const FRAME_MAX_JPEG = 4 * 1024 * 1024
function onRecorderFrame(chunk) {
  LIVE.buf = LIVE.buf.length ? Buffer.concat([LIVE.buf, chunk]) : chunk
  for (;;) {
    if (LIVE.buf.length < 8) break
    const idLen = LIVE.buf.readUInt32BE(0)
    if (idLen === 0 || idLen > FRAME_MAX_ID || LIVE.buf.length < 4 + idLen + 4) break
    const camId = LIVE.buf.toString('utf8', 4, 4 + idLen)
    const off = 4 + idLen
    const jlen = LIVE.buf.readUInt32BE(off)
    if (jlen === 0 || jlen > FRAME_MAX_JPEG) { LIVE.buf = Buffer.alloc(0); break }
    if (LIVE.buf.length < off + 4 + jlen) break
    const jpg = LIVE.buf.subarray(off + 4, off + 4 + jlen)
    const prev = LIVE.frames[camId]
    LIVE.frames[camId] = { buf: jpg, seq: prev ? prev.seq + 1 : 1, at: Date.now() }
    S.framesSeen++
    LIVE.buf = LIVE.buf.subarray(off + 4 + jlen)
  }
  // never let a desynchronised stream grow without bound
  if (LIVE.buf.length > 16 * 1024 * 1024) LIVE.buf = Buffer.alloc(0)
}

function slug(s) {
  return String(s || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'camera'
}

function normalizeBase(b) {
  if (typeof b !== 'string' || !b.startsWith('/') || b === '/') return '/hfs-nvr'
  return b.length > 1 ? b.replace(/\/+$/, '') : b
}

// Markup for the admin-panel link to the camera-setup page. HFS's 'show_html'
// config field renders this verbatim, and the plugin data is re-serialized on
// every admin request, so re-assigning exports.config.setupPage.html when the web
// path changes keeps the link correct. Plain markup only: HFS inserts it with
// range.createContextualFragment(), where a <script> would not run anyway.
function setupLinkHtml(base) {
  const b = normalizeBase(base)
  return '<a href="' + b + '/admin.html" target="_blank" rel="noopener"'
    + ' style="font-weight:700">Open camera setup &rarr;</a>'
    + '<div style="opacity:.7;font-size:12px;margin-top:4px;line-height:1.5">'
    + 'Probe a camera over ONVIF, test its stream URL and read what the camera answered. '
    + 'HFS administrator only. Opens in a new tab.</div>'
}

// The NVR entry in HFS's own user panel (the dialog behind the username button)
// is rendered in the browser rather than as a static html section, for two
// reasons:
//   - sections are assembled without any request context, so a static link
//     cannot be hidden from users who are not allowed to open the NVR;
//   - only the browser knows HFS.prefixUrl, needed when HFS is mounted under a
//     sub-path by a reverse proxy.
// The script asks the backend first (customRest 'nvrAccess', which reuses the
// very same authorize() the site itself uses) and renders the entry only when
// allowed. It uses HFS's own Btn component, so it looks like the Change password
// and Logout buttons next to it, and it navigates on click because the dashboard
// is a separate site rather than an HFS page. normalizeBase() output is embedded
// via JSON.stringify, which is the correct escaping for a JS string literal.
function userPanelScript(base) {
  const literal = JSON.stringify(normalizeBase(base) + '/')
  return `;(function () {
  var nvrPath = ${literal}
  HFS.onEvent('userPanelAfterInfo', function () {
    return HFS.customRestCall('nvrAccess').then(function (allowed) {
      if (!allowed) return ''
      return HFS.h(HFS.Btn, {
        id: 'hfs-nvr-link',
        icon: 'video',
        label: 'HFS NVR',
        tooltip: 'Open the HFS NVR camera wall',
        onClickAnimation: false,
        onClick: function () { location.href = (HFS.prefixUrl || '') + nvrPath }
      })
    }, function () { return '' })
  })
})()`
}

// An external recordings folder must be an absolute path; anything else (blank,
// or a relative path the admin typed by mistake) means "use the storage folder".
function absoluteOrEmpty(p) {
  const s = String(p == null ? '' : p).trim()
  return s && path.isAbsolute(s) ? path.resolve(s) : ''
}

// Folder name for this instance's data, derived from the public web path so a
// second NVR instance (different base path) never shares folders:
// /hfs-nvr -> hfs_nvr, /cameras/nvr -> cameras_nvr. slug() lowercases and strips
// everything that is not [a-z0-9_], then trims the edges, so the key can never
// contain a path separator or '..' and can never escape its parent folder.
function siteKey(base) {
  return slug(normalizeBase(base)) || 'nvr'
}

// Resolve every filesystem root from the admin settings. The chosen folder is
// treated as a PARENT: the data lives in <chosen>/<web path>/{live,logs,
// recordings}. With no folder chosen everything stays in the plugin storage
// folder. The state JSON (config) is always local, so a missing external disk
// cannot take the dashboard down.
function resolveRoots(values, storageDir) {
  values = values || {}
  const picked = absoluteOrEmpty(values.storagePick)
    || absoluteOrEmpty(values.storageDir) || absoluteOrEmpty(values.recordingsDir)
  const store = storageDir || ''
  const key = siteKey(values.basePath)
  const dataRoot = picked ? path.join(picked, key) : ''
  return {
    key,
    chosen: picked,
    externalRoot: dataRoot,
    live: dataRoot ? path.join(dataRoot, 'live') : path.join(store, 'live'),
    recordings: dataRoot ? path.join(dataRoot, 'recordings') : path.join(store, 'recordings'),
    logs: dataRoot ? path.join(dataRoot, 'logs') : path.join(store, 'logs'),
  }
}

// Candidate folders for the "Storage volume (detected)" dropdown. Two rules
// shape this list:
//   1. build it from the OS the plugin actually runs on -- /proc only exists on
//      Linux, a host drive is invisible inside a container unless it is
//      bind-mounted in, and Windows/macOS expose volumes in different ways;
//   2. probe every entry for writability, because an unmounted path still
//      *looks* writable: writes simply land on the system disk instead.
// The list is a convenience only. The manual path field below always works on
// every platform and is the authoritative setting.
function fmtSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return ''
  const gb = n / (1024 ** 3)
  return gb >= 1 ? `${Math.round(gb)} GB` : `${Math.round(n / (1024 ** 2))} MB`
}

// Writable? and how much is free? Both tolerate old Node and unusual
// filesystems by returning a safe fallback instead of throwing.
function writableDir(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return true } catch (e) { return false }
}
function freeBytes(p) {
  try { const st = fs.statfsSync(p); return Number(st.bavail) * Number(st.bsize) }
  catch (e) { return null } // older Node, or a filesystem without statfs
}

// Linux (native, Docker/Podman, WSL2): /proc/self/mountinfo is the only view
// that matches what the storage setting can actually resolve against. The
// pseudo-filesystem list is declared INSIDE the function on purpose: the admin
// config at the top of this file calls storagePickOptions() while the module is
// still being evaluated, so a module-level const here would be in its temporal
// dead zone (ReferenceError: cannot access before initialization) and the
// plugin would fail to load.
function linuxMounts() {
  const virtualFs = new Set([
    'overlay', 'tmpfs', 'proc', 'sysfs', 'devtmpfs', 'devpts', 'cgroup', 'cgroup2',
    'mqueue', 'shm', 'nsfs', 'autofs', 'securityfs', 'tracefs', 'debugfs', 'pstore',
    'efivarfs', 'bpf', 'fusectl', 'configfs', 'ramfs', 'binfmt_misc', 'squashfs',
  ])
  const out = []
  try {
    const txt = fs.readFileSync('/proc/self/mountinfo', 'utf8')
    for (const line of txt.split('\n')) {
      if (!line) continue
      const f = line.split(' ')
      const sep = f.indexOf('-')            // separates the optional fields
      if (sep === -1 || f.length < sep + 3) continue
      const mountPoint = String(f[4] || '').replace(/\\040/g, ' ')
      const opts = f[5] || ''
      const fstype = f[sep + 1]
      if (!mountPoint) continue
      if (virtualFs.has(fstype)) continue                     // container layer, pseudo fs
      if (opts.split(',').includes('ro')) continue            // read-only
      if (/^\/(proc|sys|dev|run|etc)(\/|$)/.test(mountPoint)) continue
      if (!writableDir(mountPoint)) continue
      out.push({ path: mountPoint, fstype, free: freeBytes(mountPoint) })
    }
  } catch (e) { /* not Linux, or unreadable: no candidates */ }
  return out
}

// One list, whatever the OS. storagePickOptions() always keeps a manual entry,
// so the dropdown is never empty even if every probe comes back empty.
function detectVolumes() {
  const out = []
  if (process.platform === 'win32') {
    // Windows has no /proc: walk the drive letters. This needs no shell, so it
    // cannot be blocked by PowerShell policy and it never spawns a process.
    for (let i = 0; i < 26; i++) {
      const root = String.fromCharCode(65 + i) + ':\\'
      let exists = false
      try { exists = fs.existsSync(root) } catch (e) { exists = false }
      if (!exists || !writableDir(root)) continue
      out.push({ path: root, fstype: 'drive', free: freeBytes(root) })
    }
  } else if (process.platform === 'darwin') {
    // macOS has no /proc either: disks appear under /Volumes, the boot volume is '/'.
    try {
      for (const name of fs.readdirSync('/Volumes')) {
        const p = path.join('/Volumes', name)
        let dir = false
        try { dir = fs.statSync(p).isDirectory() } catch (e) { dir = false }
        if (!dir || !writableDir(p)) continue
        out.push({ path: p, fstype: 'volume', free: freeBytes(p) })
      }
    } catch (e) { /* no /Volumes: nothing to add */ }
    if (writableDir('/')) out.push({ path: '/', fstype: 'root', free: freeBytes('/') })
  } else {
    out.push(...linuxMounts())
  }
  return out
}

// Built when HFS loads the plugin, so a newly added disk needs a plugin reload.
// The first entry is always "Use the path typed below", so the list stays usable
// even when every probe comes back empty (old Node, strange filesystem, or a
// container with no extra mounts).
function storagePickOptions() {
  const opts = { 'Use the path typed below': '' }
  const seen = new Set()
  const add = (p, fstype, free) => {
    if (!p || seen.has(p) || seen.size >= 25) return
    seen.add(p)
    const size = free != null ? `, ${fmtSize(free)} free` : ''
    opts[`${p}  (${fstype}${size})`] = p
  }
  for (const m of detectVolumes()) add(m.path, m.fstype, m.free)
  const home = os.homedir()
  if (home && writableDir(home)) add(home, 'home', freeBytes(home))
  return opts
}

// A timezone must be a zone Node recognises (an IANA name like America/New_York,
// or 'UTC'). Anything blank or unknown means "follow the server's own zone".
// Named zones carry DST rules, so unlike a fixed offset they stay correct all
// year -- which is why the admin setting offers names, not +HH:MM.
function safeTimezone(tz) {
  const s = String(tz == null ? '' : tz).trim()
  if (!s) return ''
  try { new Intl.DateTimeFormat('en-US', { timeZone: s }); return s }
  catch (e) { return '' }
}

function within(root, full) {
  const r = path.resolve(root)
  const f = path.resolve(full)
  return f === r || f.startsWith(r + path.sep)
}

// Find a working ffmpeg on the system (PATH or common locations), so a
// container/system-installed ffmpeg is preferred when one is available.
function detectSystemFfmpeg() {
  const isWin = process.platform === 'win32'
  const name = isWin ? 'ffmpeg.exe' : 'ffmpeg'
  const cands = []
  if (process.env.PATH)
    for (const dir of process.env.PATH.split(path.delimiter))
      if (dir) cands.push(path.join(dir, name))
  cands.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  for (const c of cands) {
    if (!c) continue
    let ok = false
    try { ok = fs.existsSync(c) } catch (e) { continue }
    if (!ok) continue
    try {
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      if (r.status === 0 && /ffmpeg version/i.test(String(r.stdout || ''))) return c
    } catch (e) { /* keep looking */ }
  }
  return ''
}

// Pick the ffmpeg to use: an explicit config value wins; otherwise prefer a
// working system ffmpeg (PATH, /usr/bin, /usr/local/bin); then fall back to the
// build for THIS machine in bin/ -- a pre-seeded one, or the one ensureFfmpegReady()
// just downloaded (great for containers that lack ffmpeg); and as a last resort
// the plain 'ffmpeg' command. Runs AFTER ensureFfmpegReady(), so a download has
// already completed by the time this resolves.
function pickFfmpeg(pref) {
  const p = (typeof pref === 'string' && pref.trim()) || ''
  const explicit = p && p !== 'auto' && p !== 'ffmpeg'
  if (explicit) return p
  const sys = detectSystemFfmpeg()
  if (sys) return sys
  // The build ensureFfmpegReady() proved runnable (already present, chmodded, or
  // just downloaded) beats a bare existence check: it is the only one that has
  // actually been executed, so a stale or noexec copy is never handed over.
  const ready = ffmpegProvider.chosen()
  if (ready) return ready
  const bundled = findBundledFfmpeg()
  if (bundled) return bundled
  // Nothing found: fall back to the plain command name so the failure is a
  // normal "ffmpeg not found" rather than an attempt to run 'auto'.
  return 'ffmpeg'
}

// Best-effort: make sure the chosen ffmpeg is executable. Copying the plugin
// folder around (e.g. from Windows/Downloads) routinely drops the +x bit,
// which made the recorder fail with "spawn .../ffmpeg EACCES". Harmless if it
// is already executable and a no-op on noexec mounts, but fixes the common
// "forgot to chmod after copying" case automatically.
function ensureExecutable(full) {
  try { if (full && fs.existsSync(full)) fs.chmodSync(full, 0o755) } catch (e) { /* ignore */ }
}

// Make sure a working ffmpeg exists for THIS machine before the recorder config is
// written. A system ffmpeg and a build already in bin/ffmpeg/ are found first; only
// when neither exists AND the admin has allowed it ("Allow automatic download &
// install of ffmpeg") does the provider download the prebuilt binary for
// process.platform + process.arch into the plugin -- or into the plugin storage
// folder when the plugin directory itself is read-only (a baked container image).
// Never throws: a failed or disabled download must not stop HFS loading the plugin,
// and the recorder then reports "ffmpeg not found" exactly as it did before.
async function ensureFfmpegReady(values) {
  try {
    ffmpegProvider.setStorageDir(S.storageDir)
    const pref = (values && typeof values.ffmpeg === 'string') ? values.ffmpeg.trim() : ''
    if (pref && pref !== 'auto' && pref !== 'ffmpeg') return null   // user pinned a path
    if (detectSystemFfmpeg()) return null                           // a system build wins
    // Downloading runs a third-party binary fetched over the network, so it happens
    // only when the admin has explicitly allowed it. Default off.
    const auto = !!(values && values.ffmpegAutoInstall === true)
    // Let the provider decide whether a usable build is already here rather than
    // trusting a bare existsSync(): it PROBES the file (so a stale, wrong-arch or
    // noexec one does not count), chmods it 0755, and fetches the right build when
    // needed. That chmod is what removes the manual "chmod +x" step in Podman.
    const res = await ffmpegProvider.ensure({
      enabled: auto,
      log: S.log,
    })
    if (!res.ok) {
      if (auto)
        S.log('ffmpeg auto-install: ' + res.reason + ' (set a full ffmpeg path in the plugin settings if needed)')
      else
        S.log('no usable ffmpeg: automatic download is OFF. Install ffmpeg yourself and put the binary in '
          + 'bin/ffmpeg/, or turn on "Allow automatic download & install of ffmpeg" in the plugin settings. '
          + 'Run "node bin/ffmpeg/ffmpeg-provider.js" for the file name, download URL and steps for this machine.')
    }
    return res
  } catch (e) {
    S.log('ffmpeg auto-install error: ' + (e && e.message))
    return null
  }
}

// Merge an optional camera username/password into the stream URL (so it is not
// typed into the URL and can live in the HFS config as its own field). If the
// URL already contains credentials, they win.
function urlWithCreds(raw, user, pass) {
  const url = String(raw || '').trim()
  const u = user != null ? String(user).trim() : ''
  if (!u) return url
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(url)) return url // already has user:pass@
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/.exec(url)
  if (!m) return url
  const enc = s => encodeURIComponent(s == null ? '' : String(s))
  return m[1] + enc(u) + ':' + enc(pass) + '@' + url.slice(m[1].length)
}

// A camera-reported stream URL carries whatever login the camera chose to put in it -- a blank
// password, a placeholder, or a built-in 'admin' account -- and that is NOT the login the
// recorder will use: the recorder is handed the camera's Username/Password settings. So a
// diagnostics test must apply those settings the same way a saved URL is built, or a perfectly
// good stream reports "wrong username or password" simply because the camera's own embedded
// login is not the account you configured. A path login (Xiongmai/iCSee: .../user=.._password=..)
// is overwritten in place from the settings, then user:pass@ is added when the URL has no
// userinfo -- reproducing urlWithCreds() for a URL that will be saved. Returns the URL
// unchanged when no username is configured (nothing to apply).
function withSettingsCreds(raw, user, pass) {
  const u = user == null ? '' : String(user).trim()
  if (!u) return String(raw || '')
  const p = pass == null ? '' : String(pass)
  const enc = s => encodeURIComponent(s)
  let url = String(raw || '')
  url = url.replace(/([?&_/](?:user|username|login)=)[^&_\s]*/gi, (m, k) => k + enc(u))
  url = url.replace(/([?&_/](?:password|passwd|pwd|pass)=)[^&_\s]*/gi, (m, k) => k + enc(p))
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(url)) return url
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/.exec(url)
  return m ? m[1] + enc(u) + ':' + enc(p) + '@' + url.slice(m[1].length) : url
}

// Map the global "Record encoding" settings onto each camera's
// extra_record_args. The recorder appends these AFTER its hardcoded "-c:v copy"
// for the recording output, and ffmpeg's last output option wins, so
// "-c:v libx264" here overrides the copy. It applies to the recording output
// only; the live JPEG stills are unaffected.
const RECORD_PRESETS = ['ultrafast', 'veryfast', 'fast', 'medium', 'slow']
function clampInt(v, min, max, dflt) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, n))
}
function recordArgsFor(values) {
  if (values.recordEncode === 'off') return []
  const crf = clampInt(values.recordCrf, 0, 51, 28)
  const preset = RECORD_PRESETS.includes(values.recordPreset) ? values.recordPreset : 'veryfast'
  const fps = clampInt(values.recordFps, 0, 60, 12)
  const args = ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf)]
  if (fps > 0) args.push('-vf', `fps=${fps}`)
  // force a keyframe at least every 2s so the segment muxer cuts cleanly and
  // clips stay independently playable / seekable
  args.push('-force_key_frames', 'expr:gte(t,n_forced*2)')
  return args
}

// Every place that names a camera has to agree on the name: the recorder
// config, the PTZ table and the dashboard all use this id, because the live
// snapshot URL is built from the id the recorder published. So the slug plus
// the _1/_2 duplicate suffix rule lives here, once.
function cameraIds(cams) {
  const seen = new Set()
  const ids = new Map()          // index in the admin array -> unique id
  ;(cams || []).forEach((c, i) => {
    if (!c || typeof c.url !== 'string' || !c.url.trim()) return
    const id = slug(c.id || c.name || 'camera')
    ids.set(i, seen.has(id) ? `${id}_${seen.size}` : id)
    seen.add(id)
  })
  return ids
}

// build the recorder daemon config (mirrors nvr/recorder config schema) ------
function buildRecorderConfig(values, storageDir) {
  const recArgs = recordArgsFor(values)
  const roots = resolveRoots(values, storageDir)
  const ids = cameraIds(values.cameras)
  const cameras = (values.cameras || [])
    .map((c, i) => ({ c, id: ids.get(i) }))
    .filter(x => x.id)                       // camera with no usable stream URL
    .map(({ c, id: uniq }) => {
      const entry = {
        id: uniq,
        // the unique id, so two rows that slug to the same name stay distinct
        name: (c.name && c.name.trim()) || uniq,
        url: urlWithCreds(c.url, c.username, c.password),
        enabled: c.enabled !== false,
        live: c.live !== false,
        record: c.record !== false,
      }
      // only emitted when re-encoding is on, so "copy" keeps the config byte
      // identical to previous versions (no spurious recorder restart)
      if (recArgs.length) entry.extra_record_args = recArgs
      // Optional dashboard sort position. Emitted ONLY when it is actually set,
      // so cameras without one keep the config byte-identical (and a blank field
      // never causes a spurious recorder restart).
      const ord = Number(c.order)
      if (String(c.order == null ? '' : c.order).trim() !== '' && Number.isFinite(ord))
        entry.order = ord
      return entry
    })
  return {
    config_title: 'HFS NVR',
    public_root: storageDir,
    // '' = keep live/logs/recordings in the plugin storage folder; an absolute
    // path puts the whole tree on that volume instead, under a subfolder named
    // after the public web path (e.g. /hfs-nvr -> <chosen>/hfs_nvr). One root
    // covers live + logs + recordings; the state JSON always stays local.
    storage_root: roots.externalRoot,
    ffmpeg: pickFfmpeg(values.ffmpeg),
    rtsp_transport: values.rtsp_transport === 'udp' ? 'udp' : 'tcp',
    // Seconds; 0 disables each guard. Clamped so a typo can neither set a
    // multi-day socket timeout nor make the watchdog fire on every tick.
    rtsp_timeout: clampInt(values.rtspTimeout, 0, 300, 15),
    stall_timeout: clampInt(values.stallTimeout, 0, 3600, 90),
    audio_mode: values.audioMode === 'copy' ? 'copy' : (values.audioMode === 'off' ? 'off' : 'aac'),
    record_segment_seconds: Math.max(60, Math.round((Number(values.clipMinutes) || 10) * 60)),
    retention_days: Number.isFinite(values.retention_days) ? values.retention_days : 7,
    snap_fps: clampInt(values.liveSnapFps, 1, 10, 5),
    // '' lets the recorder keep the server's zone
    timezone: safeTimezone(values.timezone),
    cameras,
  }
}

// ---------------------------------------------------------------------------
// recorder daemon supervision
// ---------------------------------------------------------------------------
function stopChild(reason) {
  if (S.restartTimer) { clearTimeout(S.restartTimer); S.restartTimer = null }
  const c = S.child
  S.child = null
  if (c) {
    S.log(`stopping recorder daemon (${reason})`)
    try { c.kill('SIGTERM') } catch (e) { /* ignore */ }
    const hard = setTimeout(() => {
      try { c.kill('SIGKILL') } catch (e) { /* ignore */ }
    }, 8000)
    if (typeof hard.unref === 'function') hard.unref()
    c.once('exit', () => clearTimeout(hard))
  }
}

function scheduleRestart(delayMs) {
  if (S.stopping || !S.enabled || S.child) return
  if (S.restartTimer) return
  // exponential back-off so a broken setup doesn't spin
  const ms = delayMs || Math.min(60000, 5000 * Math.pow(2, S.fails))
  S.restartTimer = setTimeout(() => {
    S.restartTimer = null
    if (!S.stopping && S.enabled && !S.child) startRecorder()
  }, ms)
  if (S.restartTimer.unref) S.restartTimer.unref()
}

function startRecorder() {
  if (S.stopping || !S.enabled || S.child) return
  if (!fs.existsSync(RECORDER_JS)) {
    S.log(`recorder script not found: ${RECORDER_JS}`)
    S.setError('hfs-nvr: recorder script is missing from the plugin folder')
    return
  }
  // run the recorder on the very Node.js runtime that is hosting HFS
  // (process.execPath) => no Python required
  S.fails = 0
  S.framesSeen = 0
  S.setError('')
  S.log(`starting recorder daemon (node ${process.version})`)
  let child
  try {
    // Hand the recorder its configured timezone via the environment (the
    // plugin's own process is deliberately left alone so HFS's behaviour is
    // unchanged). The ffmpeg children inherit it, so clip filenames land in the
    // same zone as the folder dates and state files.
    const env = { ...process.env }
    if (S.timezone) env.TZ = S.timezone
    // Ask the recorder to stream the live JPEG stills over stdout instead of
    // writing them to disk. We keep the newest frame per camera in memory.
    env.HFS_NVR_FRAME_RELAY = '1'
    child = spawn(process.execPath, [RECORDER_JS, '--config', S.configPath], {
      cwd: __dirname,
      env,
      windowsHide: true,
      // stdout = binary frame stream, stderr = the recorder's log lines
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    S.log(`failed to spawn recorder: ${e && e.message}`)
    S.fails++
    S.setError('hfs-nvr: cannot start recorder (' + (e && e.message) + ')')
    scheduleRestart()
    return
  }
  // stdout carries the live JPEG frames; stderr carries the recorder's own log
  // lines (which went to stdout before frame relay existed). Both must be
  // drained or the child would block once a pipe filled up.
  if (child.stdout) child.stdout.on('data', onRecorderFrame)
  if (child.stderr) {
    child.stderr.setEncoding('utf8')
    let pendingErr = ''
    child.stderr.on('data', chunk => {
      pendingErr += chunk
      let nl
      while ((nl = pendingErr.indexOf('\n')) >= 0) {
        const line = pendingErr.slice(0, nl).trim()
        pendingErr = pendingErr.slice(nl + 1)
        if (line) S.log(line)
      }
      if (pendingErr.length > 65536) pendingErr = pendingErr.slice(-4096)
    })
  }
  child.on('error', err => {
    S.log(`recorder spawn error: ${err && err.message}`)
    S.fails++
    S.child = null
    LIVE.frames = {}
    LIVE.buf = Buffer.alloc(0)
    S.setError('hfs-nvr: cannot run the recorder (' + (err && err.message) + ')')
    scheduleRestart()
  })
  child.on('exit', (code, sig) => {
    S.log(`recorder daemon exited (code=${code} signal=${sig})`)
    // drop the cached frames so a stale picture is never shown as "live"
    LIVE.frames = {}
    LIVE.buf = Buffer.alloc(0)
    if (S.child === child) S.child = null
    if (!S.stopping && S.enabled) scheduleRestart()
  })
  S.child = child
  // If the recorder never relays a frame, the deployed bin/recorder/nvr_recorder.js
  // is almost certainly an older build that ignores HFS_NVR_FRAME_RELAY and still
  // writes snap.jpg to disk. Say so once, plainly, rather than leaving it silent.
  const relayProbe = setTimeout(() => {
    if (S.child === child && S.framesSeen === 0 && !S.stopping && S.enabled)
      S.log('note: the recorder has sent no live frames — if JPEGs are still appearing under live/, the deployed bin/recorder/nvr_recorder.js is an older build (it ignores the in-memory relay)')
  }, 25000)
  if (typeof relayProbe.unref === 'function') relayProbe.unref()
}

async function writeConfigAndRestart(api, values) {
  S.configPath = configFilePath(api.storageDir)
  // the config folder is where the TLS pins live, so reload them if it moved
  TLS_PINS.loaded = false
  TLS_PINS.pins = {}
  loadPinsSync()
  await migrateConfigFile(api.storageDir)
  // Make the ffmpeg for THIS machine available BEFORE the config is built, so
  // pickFfmpeg() below resolves to the freshly downloaded/copied build.
  await ensureFfmpegReady(values)
  const cfg = buildRecorderConfig(values, api.storageDir)
  S.timezone = cfg.timezone || ''
  ensureExecutable(cfg.ffmpeg)
  // The diagnostics test a URL with the same ffmpeg and transport the recorder
  // uses, so "it works in the probe" means "it works when recorded".
  S.ffmpeg = cfg.ffmpeg
  S.transport = cfg.rtsp_transport
  // Rebuild the PTZ table on every settings change, so a camera that loses its
  // PTZ tick (or its URL) stops accepting commands immediately. Cached ONVIF
  // endpoints are dropped with it, so a re-enabled camera re-discovers cleanly.
  PTZ.cams = buildPtzCams(values)
  PTZ.cache = {}
  PTZ.failed = {}
  PROBE.cams = buildProbeCams(values)
  PROBE.found = {}
  // Write a static access.json as a FALLBACK. The live answer is now generated
  // per request (see capabilities()), because what a caller may do depends on
  // WHO they are, not just on the settings. The file is kept so a tool that
  // reads the config folder directly still finds a sane default; over HTTP it is
  // always superseded by the dynamic endpoint.
  try {
    await fsp.mkdir(S.configDir, { recursive: true })
    await fsp.writeFile(
      path.join(S.configDir, 'access.json'),
      JSON.stringify({
        allow_delete: S.delAccess === 'inherit',
        allow_presets: S.delAccess === 'inherit',
        ptz_cameras: Object.keys(PTZ.cams),
        // every configured camera can be diagnosed, not just the PTZ-enabled
        // ones: this is the tool you reach for when a camera will not come up.
        probe_cameras: Object.keys(PROBE.cams),
        base: S.base,
      }, null, 2),
      'utf8'
    )
  } catch (e) { /* non-fatal: the UI hides Delete and PTZ */ }
  // an external recordings folder must exist and be writable. Log the resolved
  // path so a missing mount is visible rather than silently diverting footage.
  if (cfg.storage_root) {
    try {
      await fsp.mkdir(cfg.storage_root, { recursive: true })
      const probe = path.join(cfg.storage_root, '.hfs-nvr-write-test')
      await fsp.writeFile(probe, '', 'utf8')
      await fsp.unlink(probe)
      S.log(`external storage: ${cfg.storage_root} (writable)`)
    } catch (e) {
      S.log(`cannot write to external storage '${cfg.storage_root}': ${e && e.message}`)
    }
  }
  const json = JSON.stringify(cfg, null, 2)
  const changed = json !== S.lastConfigJson
  try {
    await fsp.mkdir(path.dirname(S.configPath), { recursive: true })
    // 0600: the recorder config carries every camera URL with its credentials, so
    // keep it owner-only. Best effort - the mode is ignored on Windows and an
    // existing file keeps its own mode, hence the chmod after the rename.
    await fsp.writeFile(S.configPath + '.tmp', json, { encoding: 'utf8', mode: 0o600 })
    await fsp.rename(S.configPath + '.tmp', S.configPath)
    try { await fsp.chmod(S.configPath, 0o600) } catch (e) { /* Windows / no-op */ }
    S.lastConfigJson = json
  } catch (e) {
    S.log(`cannot write recorder config to ${S.configPath}: ${e && e.message}`)
    S.setError('hfs-nvr: cannot write recorder config (' + (e && e.message) + ')')
    return
  }
  if (!S.enabled) { stopChild('disabled') ; return }
  if (!S.child) { startRecorder() ; return }
  // config changed while daemon is running: restart so transport/ffmpeg and
  // camera edits are applied immediately (a plain edit would be hot-reloaded
  // by the daemon, but restarting is simpler and deterministic)
  if (changed) { stopChild('config changed'); startRecorder() }
}

// ---------------------------------------------------------------------------
// ONVIF PTZ
// The dashboard never talks to a camera itself: cameras usually sit on a LAN
// only the HFS host can reach, and their credentials must stay on the server.
// So the browser posts a direction to <base>/ptz and this code turns it into an
// ONVIF SOAP call to the camera.
// ---------------------------------------------------------------------------
const PTZ = {
  cams: {},         // id -> { id, name, onvif, user, pass, invertX, invertY } (PTZ rows)
  cache: {},        // id -> { at, media, ptz, token } discovered endpoints/profile
  moveTimer: {},    // id -> timeout that stops a move nobody refreshed
  discovering: {},  // id -> in-flight discovery promise, so one runs at a time
  failed: {},       // id -> { at, error } from the last failed discovery
}
// Diagnostics state. Deliberately NOT limited to PTZ cameras: the whole point is
// to help with a camera that will not come up, which is exactly the camera whose
// PTZ tick is still off.
// How many camera tests may run at once across ALL cameras and callers. Each live
// test is an ffmpeg process, so this bounds the plugin's share of the host's CPU:
// the per-camera guard stops one camera being tested twice, and this stops ten
// cameras being tested at once.
const PROBE_MAX_ACTIVE = 3
const PROBE = {
  cams: {},         // id -> every configured camera, with the URL the recorder gets
  found: {},        // id -> stream URLs the camera itself reported (never sent by the browser)
  busy: new Set(),  // cameras with an ffmpeg test in flight
  active: 0,        // tests in flight across every camera (see PROBE_MAX_ACTIVE)
}
const ONVIF_NS = {
  envelope: 'http://www.w3.org/2003/05/soap-envelope',
  wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  device: 'http://www.onvif.org/ver10/device/wsdl',
  media: 'http://www.onvif.org/ver10/media/wsdl',
  ptz: 'http://www.onvif.org/ver20/ptz/wsdl',
  schema: 'http://www.onvif.org/ver10/schema',
}
const ONVIF_PASSWORD_TYPE =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest'
const ONVIF_NONCE_TYPE =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary'
const PTZ_CACHE_MS = 10 * 60 * 1000   // how long a discovered endpoint/profile is reused
const PTZ_TIMEOUT_MS = 6000           // per ONVIF request
const PTZ_FAIL_MS = 30000             // how long a failed discovery is remembered
const PTZ_MOVE_MS = 3000              // a move nobody refreshed is stopped after this
const PTZ_RESP_MAX = 512 * 1024       // refuse to buffer more than this per reply

// XML-escape a value before it goes into a SOAP body. The entity text is
// assembled from parts (the same trick js/common.js uses) so this source file
// never has to contain a literal entity sequence.
const XML_ENTS = {
  '&': '&' + 'amp;',
  '<': '&' + 'lt;',
  '>': '&' + 'gt;',
  '"': '&' + 'quot;',
  "'": '&' + 'apos;',
}
function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => XML_ENTS[c])
}

// <tag>...</tag>, with or without a namespace prefix, case-insensitive. The
// replies are small and fixed-shape, which is what makes this enough - and it
// keeps the plugin dependency-free, the whole point of a drop-in HFS plugin.
function onvifTag(xml, tag) {
  const re = new RegExp('<(?:[A-Za-z0-9_.-]+:)?' + tag + '\\b[^>]*>([\\s\\S]*?)'
    + '</(?:[A-Za-z0-9_.-]+:)?' + tag + '>', 'i')
  const m = re.exec(String(xml || ''))
  return m ? m[1].trim() : ''
}

// A fault explains itself far better than "HTTP 500", so surface its text.
function onvifFaultText(xml) {
  const s = String(xml || '')
  if (!/Fault/i.test(s)) return ''
  const reason = onvifTag(onvifTag(s, 'Reason'), 'Text')
    || onvifTag(s, 'faultstring')
    || onvifTag(s, 'Fault')
  return reason.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

// WS-Security UsernameToken with a PasswordDigest, which is what ONVIF defines
// and what cameras expect. The credentials only ever go into the SOAP header
// (never into a URL), and the digest means the password itself is not sent.
function onvifEnvelope(bodyXml, cam) {
  let header = ''
  if (cam.user) {
    const nonce = crypto.randomBytes(16)
    const created = new Date().toISOString()
    const digest = crypto.createHash('sha1')
      .update(Buffer.concat([
        nonce,
        Buffer.from(created, 'utf8'),
        Buffer.from(String(cam.pass == null ? '' : cam.pass), 'utf8'),
      ]))
      .digest('base64')
    header = '<s:Header>'
      + '<wsse:Security s:mustUnderstand="1"'
      + ' xmlns:wsse="' + ONVIF_NS.wsse + '" xmlns:wsu="' + ONVIF_NS.wsu + '">'
      + '<wsse:UsernameToken>'
      + '<wsse:Username>' + xmlEsc(cam.user) + '</wsse:Username>'
      + '<wsse:Password Type="' + ONVIF_PASSWORD_TYPE + '">' + digest + '</wsse:Password>'
      + '<wsse:Nonce EncodingType="' + ONVIF_NONCE_TYPE + '">'
      + nonce.toString('base64') + '</wsse:Nonce>'
      + '<wsu:Created>' + created + '</wsu:Created>'
      + '</wsse:UsernameToken>'
      + '</wsse:Security></s:Header>'
  }
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="' + ONVIF_NS.envelope + '"'
    + ' xmlns:tds="' + ONVIF_NS.device + '"'
    + ' xmlns:trt="' + ONVIF_NS.media + '"'
    + ' xmlns:tptz="' + ONVIF_NS.ptz + '"'
    + ' xmlns:tt="' + ONVIF_NS.schema + '">'
    + header + '<s:Body>' + bodyXml + '</s:Body></s:Envelope>'
}

// ---- ONVIF TLS certificate pinning (trust on first use) ---------------------
// Most cameras serve ONVIF over plain HTTP, where none of this applies. When an
// https:// ONVIF URL IS configured, Node cannot CA-verify a self-signed camera
// certificate, and the previous behaviour - rejectUnauthorized: false with no
// further check - let any endpoint on the path impersonate the camera.
// That is worse than it first sounds: the request carries the camera login as an
// HTTP Basic header (some firmware insists on it), so a spoofed endpoint is handed
// the camera username and password in clear, not merely able to replay the digest.
// So the first certificate seen for a host:port is remembered by fingerprint256,
// and every later connection must present the same one. A re-flashed camera has a
// new certificate: delete <config>/tls_pins.json to trust it again, which is what
// the refusal message tells the admin to do. The check runs BEFORE the request is
// written (see tlsConnectPinned), so the camera login is never sent to an endpoint
// whose certificate has not been accepted.
const TLS_PINS = { loaded: false, pins: {}, dirty: false }
function pinsFilePath() { return path.join(S.configDir || '', 'tls_pins.json') }
function loadPinsSync() {
  if (TLS_PINS.loaded) return
  TLS_PINS.loaded = true
  try {
    const j = JSON.parse(fs.readFileSync(pinsFilePath(), 'utf8'))
    if (j && typeof j === 'object') TLS_PINS.pins = j
  } catch (e) { /* nothing pinned yet */ }
}
async function savePins() {
  if (!TLS_PINS.dirty) return
  TLS_PINS.dirty = false
  const file = pinsFilePath()
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file + '.tmp', JSON.stringify(TLS_PINS.pins, null, 2),
      { encoding: 'utf8', mode: 0o600 })
    await fsp.rename(file + '.tmp', file)
  } catch (e) { S.log('cannot write TLS pins: ' + ((e && e.message) || e)) }
}
// '' when the certificate is acceptable (pinning it the first time), otherwise a
// reason to refuse. Never throws.
function pinCheckSync(host, port, socket) {
  loadPinsSync()
  let fp = ''
  try {
    fp = socket && typeof socket.getPeerCertificate === 'function'
      ? String((socket.getPeerCertificate() || {}).fingerprint256 || '')
      : ''
  } catch (e) { fp = '' }
  if (!fp) return 'the camera presented no TLS certificate'
  const key = host + ':' + port
  const known = TLS_PINS.pins[key]
  if (!known) {
    TLS_PINS.pins[key] = fp
    TLS_PINS.dirty = true
    S.log('tls: pinned certificate for ' + key + ' (' + fp + ')')
    void savePins()
    return ''
  }
  if (known !== fp)
    return 'the TLS certificate for ' + key + ' has changed. If the camera was'
      + ' re-flashed, delete the pin file config/tls_pins.json and try again.'
  return ''
}

// Open the TLS connection and decide trust BEFORE a single request byte is sent.
// Doing the check in the response handler (as this code used to) was too late: the
// SOAP request - and with it the camera login in an Authorization: Basic header -
// was already on the wire by then. So an on-path attacker who presented a wrong
// certificate still read the password, and on the very first call the attacker's
// own certificate got pinned instead of the camera's.
// Here the handshake completes with rejectUnauthorized:false (a self-signed camera
// certificate is the norm and there is no CA to check it against), and the pin is
// decided in the secureConnect callback - which runs before the socket is handed to
// the HTTP client. A mismatched certificate destroys the socket there, so the
// request (and the login) is never written. The verified socket is then reused for
// the request, so there is no window between the check and its use.
function tlsConnectPinned(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const opts = { host, port, rejectUnauthorized: false }
    if (net.isIP(host) === 0) opts.servername = host   // SNI must be a name, never a bare IP
    const socket = tls.connect(opts, () => {
      const reason = pinCheckSync(host, port, socket)
      if (reason) return fail(new Error(reason))
      if (settled) return
      settled = true
      socket.setTimeout(0)          // the request sets its own (longer) budget
      resolve(socket)
    })
    // Kept attached after resolve() too: the `settled` guard makes it a no-op then,
    // but while it is the only listener it also stops an early error from being
    // "unhandled". The HTTP client adds its own listener once it takes the socket.
    function fail(e) {
      if (settled) return
      settled = true
      try { socket.destroy() } catch (_) { /* already gone */ }
      reject(e instanceof Error ? e : new Error(String(e)))
    }
    socket.once('error', fail)
    socket.setTimeout(timeoutMs || PTZ_TIMEOUT_MS, () =>
      fail(new Error('the camera did not answer in time')))
  })
}

// One ONVIF call. SOAP 1.2 (application/soap+xml) is what the ONVIF core spec
// mandates, so there is no SOAP 1.1 fallback here to get wrong.
async function onvifRequest(url, xml, cam, timeoutMs) {
  let target
  try { target = new URL(url) } catch (e) {
    throw new Error('bad ONVIF URL for ' + cam.name)
  }
  const isTls = target.protocol === 'https:'
  const hostname = target.hostname.replace(/^\[|\]$/g, '')   // IPv6 literals
  const port = target.port || (isTls ? 443 : 80)
  const body = Buffer.from(xml, 'utf8')
  const headers = {
    'Content-Type': 'application/soap+xml; charset=utf-8',
    'Content-Length': body.length,
    'Accept': 'application/soap+xml, text/xml, */*',
    'User-Agent': 'hfs-nvr',
    'Connection': 'close',
  }
  // ONVIF normally authenticates with WS-Security above; some cameras also
  // insist on HTTP auth for the device service, so send both. This header is the
  // credential the old ordering exposed - see tlsConnectPinned().
  if (cam.user)
    headers.Authorization = 'Basic '
      + Buffer.from(cam.user + ':' + (cam.pass || '')).toString('base64')

  // https: verify the camera's certificate on a connection we hold, then reuse that
  // exact socket for the request, so the Authorization header is never written to an
  // endpoint whose certificate has not been accepted. A fresh connection is opened
  // every call, so the certificate is always presented rather than resumed. http has
  // no TLS to pin, so it stays a plain request on a fresh connection (agent: false).
  let verifiedSocket = null
  if (isTls) verifiedSocket = await tlsConnectPinned(hostname, port, timeoutMs)

  return new Promise((resolve, reject) => {
    const opts = {
      protocol: target.protocol,
      hostname,
      port,
      path: target.pathname + target.search,
      method: 'POST',
      headers,
    }
    if (verifiedSocket) opts.createConnection = () => verifiedSocket
    else opts.agent = false
    const req = (isTls ? https : http).request(opts, res => {
      const chunks = []
      let size = 0
      res.on('data', c => {
        size += c.length
        if (size <= PTZ_RESP_MAX) chunks.push(c)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode === 401)
          return reject(new Error('the camera rejected the ONVIF login'))
        const fault = onvifFaultText(text)
        if (fault) return reject(new Error(fault))
        if (res.statusCode >= 400)
          return reject(new Error('the camera answered HTTP ' + res.statusCode))
        resolve(text)
      })
    })
    req.setTimeout(timeoutMs || PTZ_TIMEOUT_MS, () =>
      req.destroy(new Error('the camera did not answer in time')))
    req.on('error', e => reject(e instanceof Error ? e : new Error(String(e))))
    req.end(body)
  })
}

// ONVIF lives on the camera's HTTP port, not its RTSP one, so only the host is
// taken from the stream URL. An explicit ONVIF URL always wins.
function deriveOnvifUrl(streamUrl, override) {
  const o = String(override == null ? '' : override).trim()
  if (o) {
    if (/^https?:\/\//i.test(o)) return o
    return 'http://' + o.replace(/^\/+/, '') + '/onvif/device_service'
  }
  let host = ''
  try { host = new URL(String(streamUrl || '')).hostname } catch (e) { host = '' }
  return host ? 'http://' + host + '/onvif/device_service' : ''
}

// Credentials typed into the Stream URL itself, used when the camera's
// Username/Password fields are empty.
function credsFromUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.username || u.password)
      return { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) }
  } catch (e) { /* not a URL: no creds to take */ }
  return null
}

// The cameras the /ptz endpoint will act on. Ids come from cameraIds() so they
// match the recorder's, which is what the live snapshot URLs are built from.
function buildPtzCams(values) {
  const cams = (values && values.cameras) || []
  const ids = cameraIds(cams)
  const out = {}
  cams.forEach((c, i) => {
    const id = ids.get(i)
    if (!id || c.ptz !== true) return
    const onvif = deriveOnvifUrl(c.url, c.onvifUrl)
    if (!onvif) return
    const creds = c.username
      ? { user: String(c.username).trim(), pass: c.password == null ? '' : String(c.password) }
      : credsFromUrl(c.url)
    out[id] = {
      id,
      name: (c.name && c.name.trim()) || id,
      onvif,
      user: creds ? creds.user : '',
      pass: creds ? creds.pass : '',
      // Per-camera direction fixes (see the "Invert ◀▶ / ▲▼" switches). Kept on
      // the camera object so every move for this camera is corrected in one place.
      invertX: c.invertX === true,
      invertY: c.invertY === true,
    }
  })
  return out
}

// .../device_service -> .../<name>: the layout ONVIF firmware usually follows,
// and the one the Xiongmai units we measured use (.../media_service,
// .../ptz_service) on a port that is not 80.
function siblingService(deviceUrl, name) {
  return String(deviceUrl || '').replace(/\/[^/]*$/, '/' + name)
}

// Ask the camera where its services are, once per PTZ_CACHE_MS. `ptz` may come
// back empty: plenty of cameras answer ONVIF for streaming and offer no PTZ
// service at all, and the diagnostics have to be able to report that instead of
// failing. An explicit endpoint is used by the port sweep (see onvifCandidates).
async function onvifServices(cam, endpoint, timeoutMs) {
  const hit = PTZ.cache[cam.id]
  const fresh = hit && (Date.now() - hit.at) < PTZ_CACHE_MS
  if (fresh && (!endpoint || hit.device === endpoint)) return hit
  const device = endpoint || cam.onvif
  const res = await onvifRequest(device, onvifEnvelope(
    '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>', cam),
  cam, timeoutMs)
  // HTTP 200 is NOT proof of ONVIF. A camera's web UI -- or anything else
  // listening on that port -- answers 200 with HTML, and accepting that as a
  // capability set is what made every camera report "no ONVIF media service":
  // the candidate sweep "succeeded" on the web port and never reached the port
  // ONVIF really listens on. So the reply has to prove what it is.
  if (!/GetCapabilitiesResponse/i.test(res)) {
    throw new Error('answered, but not with ONVIF - that address looks like a web page')
  }
  const body = onvifTag(res, 'Body') || res
  const found = {
    at: Date.now(),
    device,
    // Some firmware omits the Media XAddr entirely even though the service is
    // right next to the device one, so fall back to the sibling path. PTZ is
    // deliberately NOT invented: that block is the authoritative "this camera
    // can be moved" signal, and the whole feature hangs off it.
    media: onvifTag(onvifTag(body, 'Media'), 'XAddr') || siblingService(device, 'media_service'),
    ptz: onvifTag(onvifTag(body, 'PTZ'), 'XAddr'),
    token: '',
  }
  PTZ.cache[cam.id] = found
  return found
}

// Find a working ONVIF endpoint without being told which one. The configured or
// derived address is tried first; if that fails, the port sweep runs, and the
// winner is cached. This is what makes the arrow pad work on a camera that keeps
// ONVIF on a non-default port without the admin having to know the port -- the
// probe reports it, but PTZ must also work before anyone presses Probe.
async function onvifServicesAny(cam) {
  const hit = PTZ.cache[cam.id]
  if (hit && (Date.now() - hit.at) < PTZ_CACHE_MS) return hit
  // One discovery per camera at a time. A held arrow key re-sends every ~1.2s,
  // and without this a camera that answers nowhere would have five ports swept
  // over and over, in parallel.
  if (PTZ.discovering[cam.id]) return PTZ.discovering[cam.id]
  const failed = PTZ.failed[cam.id]
  if (failed && (Date.now() - failed.at) < PTZ_FAIL_MS) throw new Error(failed.error)
  const run = (async () => {
    const candidates = onvifCandidates(cam)
    let firstError = null
    for (const url of candidates) {
      try {
        const svc = await onvifServices(cam, url, PROBE_PORT_TIMEOUT_MS)
        delete PTZ.failed[cam.id]
        return svc
      } catch (e) {
        if (!firstError) firstError = e
      }
    }
    const err = firstError || new Error('no ONVIF answer from ' + cam.name)
    // Remember the failure briefly, so pressing and holding an arrow does not
    // re-sweep the whole port list on every re-send.
    PTZ.failed[cam.id] = { at: Date.now(), error: err.message }
    throw err
  })()
  PTZ.discovering[cam.id] = run
  try {
    return await run
  } finally {
    delete PTZ.discovering[cam.id]
  }
}

// What the PTZ commands need: a device that really exposes a PTZ service.
async function onvifEndpoints(cam) {
  const svc = await onvifServicesAny(cam)
  if (!svc.ptz) throw new Error('this camera reports no ONVIF PTZ service')
  return svc
}

// A media profile token, needed by both the PTZ commands and GetStreamUri --
// so this deliberately asks only for the media service, and works on cameras
// that have no PTZ at all.
async function onvifProfile(cam) {
  const ep = await onvifServicesAny(cam)
  if (ep.token) return ep.token
  if (!ep.media) throw new Error('this camera reports no ONVIF media service')
  const res = await onvifRequest(ep.media, onvifEnvelope('<trt:GetProfiles/>', cam), cam)
  if (!/GetProfilesResponse|Profiles/i.test(res)) {
    throw new Error('the media service answered, but not with ONVIF profiles')
  }
  const m = /<(?:[A-Za-z0-9_.-]+:)?Profiles\b[^>]*\btoken="([^"]+)"/i.exec(res)
  if (!m) throw new Error('this camera reports no ONVIF media profile')
  ep.token = m[1]
  return ep.token
}

// Send one PTZ command. A failure drops the cached endpoints, so the next
// attempt re-discovers them (a camera that rebooted may have moved its services).
async function ptzSend(cam, bodyXml) {
  try {
    const ep = await onvifEndpoints(cam)
    return await onvifRequest(ep.ptz, onvifEnvelope(bodyXml, cam), cam)
  } catch (e) {
    delete PTZ.cache[cam.id]
    throw e
  }
}

function clearMoveWatch(camId) {
  const t = PTZ.moveTimer[camId]
  if (t) { clearTimeout(t); delete PTZ.moveTimer[camId] }
}

// The browser re-sends a move while a button is held, so a camera can never be
// left panning because a tab was closed or a phone lost Wi-Fi mid-press.
function armMoveWatch(camId) {
  clearMoveWatch(camId)
  const t = setTimeout(() => {
    delete PTZ.moveTimer[camId]
    const cam = PTZ.cams[camId]
    if (cam) ptzStop(cam).catch(() => {})
  }, PTZ_MOVE_MS)
  if (typeof t.unref === 'function') t.unref()
  PTZ.moveTimer[camId] = t
}

async function ptzStop(cam) {
  clearMoveWatch(cam.id)
  const token = await onvifProfile(cam)
  await ptzSend(cam, '<tptz:Stop><tptz:ProfileToken>' + xmlEsc(token) + '</tptz:ProfileToken>'
    + '<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>')
}

async function ptzMove(cam, x, y, z) {
  const token = await onvifProfile(cam)
  let velocity = '<tt:PanTilt x="' + x.toFixed(3) + '" y="' + y.toFixed(3) + '"/>'
  // A Zoom of exactly 0 is rejected by some cameras, so it is only sent when the
  // command actually zooms.
  if (z) velocity += '<tt:Zoom x="' + z.toFixed(3) + '"/>'
  await ptzSend(cam, '<tptz:ContinuousMove><tptz:ProfileToken>' + xmlEsc(token)
    + '</tptz:ProfileToken><tptz:Velocity>' + velocity + '</tptz:Velocity></tptz:ContinuousMove>')
  armMoveWatch(cam.id)
}

async function ptzHome(cam) {
  clearMoveWatch(cam.id)
  const token = await onvifProfile(cam)
  await ptzSend(cam, '<tptz:GotoHomePosition><tptz:ProfileToken>' + xmlEsc(token)
    + '</tptz:ProfileToken></tptz:GotoHomePosition>')
}

// The other half of home: store where the camera is now as home. This is the only
// PTZ call that rewrites how the camera behaves by itself (on most units home is
// also the idle/reboot park position), and ONVIF has no way to READ a home back,
// so the previous one cannot be restored. That is why the dashboard puts a
// confirmation in front of it instead of firing it straight off a held button.
// Cameras that refuse it answer with a SOAP fault; that fault is reported to the
// page rather than papered over with a guessed fallback, because silently
// writing a preset instead would change the camera in a way nobody asked for.
async function ptzHomeSet(cam) {
  clearMoveWatch(cam.id)
  const token = await onvifProfile(cam)
  await ptzSend(cam, '<tptz:SetHomePosition><tptz:ProfileToken>' + xmlEsc(token)
    + '</tptz:ProfileToken></tptz:SetHomePosition>')
}

async function ptzPresets(cam) {
  const token = await onvifProfile(cam)
  const res = await ptzSend(cam, '<tptz:GetPresets><tptz:ProfileToken>' + xmlEsc(token)
    + '</tptz:ProfileToken></tptz:GetPresets>')
  const named = /<(?:[A-Za-z0-9_.-]+:)?Preset\b[^>]*\btoken="([^"]+)"[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Preset>/gi
  const empty = /<(?:[A-Za-z0-9_.-]+:)?Preset\b[^>]*\btoken="([^"]+)"[^>]*\/>/gi
  const out = []
  const seen = new Set()
  let m
  while ((m = named.exec(res))) {
    seen.add(m[1])
    out.push({ token: m[1], name: onvifTag(m[2], 'Name') || m[1] })
    if (out.length >= 24) break
  }
  while ((m = empty.exec(res))) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    out.push({ token: m[1], name: m[1] })
    if (out.length >= 24) break
  }
  return out
}

async function ptzGotoPreset(cam, presetToken) {
  clearMoveWatch(cam.id)
  const profile = await onvifProfile(cam)
  await ptzSend(cam, '<tptz:GotoPreset><tptz:ProfileToken>' + xmlEsc(profile)
    + '</tptz:ProfileToken><tptz:PresetToken>' + xmlEsc(presetToken)
    + '</tptz:PresetToken></tptz:GotoPreset>')
}

// The write side of presets: store where the camera is now as a preset. With a
// token it overwrites that slot; without one the camera allocates a free slot and
// replies with its token, which is why the answer is handed back to the page. The
// name is optional to ONVIF and some cameras ignore it, so the page resends the
// existing name when overwriting and the plugin never invents one.
async function ptzSetPreset(cam, presetToken, presetName) {
  clearMoveWatch(cam.id)
  const profile = await onvifProfile(cam)
  let body = '<tptz:SetPreset><tptz:ProfileToken>' + xmlEsc(profile) + '</tptz:ProfileToken>'
  if (presetToken) body += '<tptz:PresetToken>' + xmlEsc(presetToken) + '</tptz:PresetToken>'
  if (presetName) body += '<tptz:PresetName>' + xmlEsc(presetName) + '</tptz:PresetName>'
  body += '</tptz:SetPreset>'
  const res = await ptzSend(cam, body)
  return onvifTag(res, 'PresetToken') || presetToken || ''
}

// The third preset write, and the only one with nothing to hand back: the camera
// just drops the slot. Nothing can restore it afterwards either, since ONVIF offers
// no way to read a preset's stored position - so the page confirms this one too.
async function ptzRemovePreset(cam, presetToken) {
  clearMoveWatch(cam.id)
  const profile = await onvifProfile(cam)
  await ptzSend(cam, '<tptz:RemovePreset><tptz:ProfileToken>' + xmlEsc(profile)
    + '</tptz:ProfileToken><tptz:PresetToken>' + xmlEsc(presetToken)
    + '</tptz:PresetToken></tptz:RemovePreset>')
}

/* ---------- diagnostics: find the stream URL, prove it works --------------- */
// Guessing "the address" is the biggest single cause of a camera that never comes
// up: the host can be right while the port, the path or the ONVIF endpoint are
// wrong, and every one of those looks identical on the Live page. So this asks
// the camera for its own stream URL (ONVIF GetStreamUri) and then proves the
// answer by decoding three seconds of it with the same ffmpeg the recorder uses.
const ONVIF_PORT_SWEEP = [80, 8899, 8000, 8080, 2020]
// Per-candidate budget for the port sweep. 2.5s was too tight: a camera that
// answers ONVIF on a non-default port can be slow to do it, and a timeout turns
// a working port into a dead one.
const PROBE_PORT_TIMEOUT_MS = 4000
const PROBE_TEST_TIMEOUT_MS = 12000
const PROBE_OUTPUT_MAX = 4000

// The cameras the diagnostics will act on: every configured camera with a URL.
function buildProbeCams(values) {
  const cams = (values && values.cameras) || []
  const ids = cameraIds(cams)
  const out = {}
  cams.forEach((c, i) => {
    const id = ids.get(i)
    if (!id) return
    const creds = c.username
      ? { user: String(c.username).trim(), pass: c.password == null ? '' : String(c.password) }
      : credsFromUrl(c.url)
    out[id] = {
      id,
      name: (c.name && c.name.trim()) || id,
      // exactly the URL the recorder is handed, so a passing test means the
      // recorder can use it too
      stream: urlWithCreds(c.url, c.username, c.password),
      onvif: deriveOnvifUrl(c.url, c.onvifUrl),
      user: creds ? creds.user : '',
      pass: creds ? creds.pass : '',
    }
  })
  return out
}

// ONVIF endpoints worth trying, most likely first: whatever is configured or
// derived, then the usual ports on the same host. The sweep exists because
// several firmwares -- Xiongmai/iCSee units among them -- answer ONVIF somewhere
// other than the default port.
function onvifCandidates(cam) {
  const out = []
  const add = (u) => { if (u && out.indexOf(u) < 0) out.push(u) }
  add(cam.onvif)
  let host = ''
  try { host = new URL(cam.onvif).hostname.replace(/^\[|\]$/g, '') } catch (e) { host = '' }
  if (host)
    for (const port of ONVIF_PORT_SWEEP)
      add('http://' + host + ':' + port + '/onvif/device_service')
  return out.slice(0, 6)
}

// GetProfiles, with each profile's name and resolution. The media service
// returns the video encoder configuration inline, so this needs no second call.
function parseOnvifProfiles(xml) {
  const out = []
  const re = /<(?:[A-Za-z0-9_.-]+:)?Profiles\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Profiles>/gi
  let m
  while ((m = re.exec(String(xml || '')))) {
    const token = (/\btoken="([^"]+)"/i.exec(m[1]) || [])[1] || ''
    const body = m[2]
    const resolution = onvifTag(body, 'Resolution')
    out.push({
      token,
      name: onvifTag(body, 'Name') || token,
      width: Number(onvifTag(resolution, 'Width')) || 0,
      height: Number(onvifTag(resolution, 'Height')) || 0,
      // a profile carrying a PTZConfiguration is the one PTZ commands want
      ptz: new RegExp('<(?:[A-Za-z0-9_.-]+:)?PTZConfiguration\\b', 'i').test(body),
    })
    if (out.length >= 16) break
  }
  return out
}

async function onvifProfiles(cam) {
  const svc = await onvifServicesAny(cam)
  if (!svc.media) throw new Error('this camera reports no ONVIF media service')
  const res = await onvifRequest(svc.media, onvifEnvelope('<trt:GetProfiles/>', cam), cam)
  if (!/GetProfilesResponse|Profiles/i.test(res)) {
    throw new Error('the media service answered, but not with ONVIF profiles')
  }
  return parseOnvifProfiles(res)
}

// The camera's own answer to "what is my stream URL?" -- which is the whole
// point: it cannot be guessed wrong, and it tells you which profile is which.
async function onvifStreamUri(cam, token) {
  const svc = await onvifServicesAny(cam)
  if (!svc.media) throw new Error('this camera reports no ONVIF media service')
  const body = '<trt:GetStreamUri><trt:StreamSetup>'
    + '<tt:Stream>RTP-Unicast</tt:Stream>'
    + '<tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>'
    + '</trt:StreamSetup><trt:ProfileToken>' + xmlEsc(token) + '</trt:ProfileToken>'
    + '</trt:GetStreamUri>'
  const res = await onvifRequest(svc.media, onvifEnvelope(body, cam), cam)
  return onvifTag(res, 'Uri') || onvifTag(onvifTag(res, 'Body'), 'Uri')
}

// ffmpeg echoes the input URL -- credentials included -- into its own errors, so
// everything that leaves this module for the browser is redacted first.
function redactUrls(text) {
  return String(text == null ? '' : text)
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/@\s:]+):([^/@\s]*)@/gi, '$1:***@')
    // Xiongmai-style firmware puts the login in the PATH (user=..._password=PASS_),
    // which the userinfo rule above cannot see. Both the password and the account
    // are masked: an ffmpeg log line may quote the URL several times, and the pair
    // together is the credential.
    .replace(/([?&_/](?:password|passwd|pwd|pass)=)[^&_\s/]*/gi, '$1***')
    .replace(/([?&_/](?:user|username|login)=)[^&_\s/]*/gi, '$1***')
}

// Second layer for the diagnostics: ffmpeg's output is echoed back to the browser,
// so beyond redactUrls() (which can only guess at credential SHAPES) strip the
// exact secrets we already hold for this camera - its stream URL and the login
// pair - by literal replacement. Same idea as the recorder's scrubLog().
function scrubProbeText(text, cam) {
  let s = redactUrls(text)
  const secrets = [cam && cam.stream, cam && cam.user, cam && cam.pass]
  for (const sec of secrets) {
    if (sec && String(sec).length >= 3) s = s.split(String(sec)).join('***')
  }
  return s
}

// Cameras hand back their stream URL with the login inside it. The browser never
// gets that -- but it must not get a "***" mask either: urlWithCreds() treats any
// URL that already contains an @ as "credentials supplied", so a masked password
// would be pasted into the config as if it were the real one and the login would
// fail. Stripping the userinfo leaves a URL the Username/Password fields can fill
// in properly, which is exactly how the recorder gets its credentials.
function stripUrlCreds(url) {
  return String(url == null ? '' : url)
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1')
    // the same path form as redactUrls: mask it rather than drop it, because a
    // path-embedded login cannot be re-supplied by the Username/Password fields
    .replace(/([?&_]password=)[^&_\s]*/gi, '$1***')
}

// Run the real thing: the same ffmpeg and transport the recorder uses, against a
// URL the SERVER resolved (see handleProbe), for three seconds of null output.
// Asynchronous on purpose -- spawnSync would freeze all of HFS while it waits.
function ffmpegProbe(url) {
  return new Promise(resolve => {
    const args = ['-hide_banner', '-nostdin']
    if (/^rtsps?:\/\//i.test(url)) args.push('-rtsp_transport', S.transport || 'tcp')
    args.push('-i', url, '-t', '3', '-f', 'null', '-')
    let child = null
    let settled = false
    const chunks = []
    const finish = (ok, note) => {
      if (settled) return
      settled = true
      try { if (child) child.kill('SIGKILL') } catch (e) { /* already gone */ }
      resolve({
        ok,
        note,
        output: redactUrls(chunks.join('')).slice(-PROBE_OUTPUT_MAX).trim(),
      })
    }
    const collect = buf => { if (chunks.length < 200) chunks.push(buf.toString('utf8')) }
    try {
      child = spawn(S.ffmpeg || 'ffmpeg', args, { windowsHide: true })
    } catch (e) {
      finish(false, 'cannot run ffmpeg: ' + (e && e.message))
      return
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', e => finish(false, 'cannot run ffmpeg: ' + (e && e.message)))
    child.on('exit', code => finish(code === 0, code === 0 ? 'stream decoded' : 'ffmpeg exit ' + code))
    const timer = setTimeout(() =>
      finish(false, 'no answer within ' + Math.round(PROBE_TEST_TIMEOUT_MS / 1000) + 's'),
      PROBE_TEST_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

// ffmpeg's own words, for the one-line verdict the page shows. This mirrors the
// recorder's friendlyError(): it lives in a separate process, so the mapping
// cannot be shared without a new module, and a second copy is cheaper.
function probeVerdict(text) {
  const t = String(text || '')
  const has = re => re.test(t)
  if (has(/Unauthorized/i)) return 'Rejected: wrong username or password'
  if (has(/404 Not Found/i)) return 'Rejected: that stream path does not exist'
  if (has(/Connection refused/i)) return 'Rejected: nothing listening on that port'
  if (has(/timed out|No route to host|Network is unreachable/i)) return 'Unreachable from the HFS host'
  if (has(/Invalid data found|could not find codec parameters/i)) return 'Answered, but not a video stream'
  if (has(/pcm_alaw|pcm_mulaw|not currently supported in container/i))
    return 'Video is fine, but the audio codec cannot be stored in MP4'
  if (has(/Operation not permitted/i)) return 'Refused: the camera may allow only one client at a time'
  return ''
}

// Walk the candidates until one answers GetCapabilities, then report everything
// the page needs to explain what this camera is and is not.
async function probeOnvif(cam) {
  const tried = []
  let svc = null
  for (const url of onvifCandidates(cam)) {
    try {
      // short timeout per candidate: sweeping six dead ports must not leave the
      // browser waiting for the full per-request budget six times over
      svc = await onvifServices(cam, url, PROBE_PORT_TIMEOUT_MS)
      tried.push({ url, ok: true, error: '' })
      break
    } catch (e) {
      tried.push({ url, ok: false, error: (e && e.message) || 'no answer' })
    }
  }
  if (!svc) return { onvif: false, tried, media: '', ptz: '', profiles: [], uris: [] }

  let profiles = []
  let profiles_error = ''
  try {
    profiles = await onvifProfiles(cam)
  } catch (e) {
    profiles_error = (e && e.message) || 'could not read the media profiles'
  }

  const uris = []
  const real = []
  for (const p of profiles) {
    const entry = {
      token: p.token, name: p.name, width: p.width, height: p.height,
      ptz: p.ptz, uri: '', error: '',
    }
    if (!p.token) entry.error = 'the profile has no token'
    else {
      try {
        const uri = await onvifStreamUri(cam, p.token)
        if (uri) real.push(uri)
        entry.uri = stripUrlCreds(uri)      // login removed, see stripUrlCreds()
      } catch (e) {
        entry.error = (e && e.message) || 'GetStreamUri failed'
      }
    }
    uris.push(entry)
  }
  // The URLs WITH their logins stay server-side: the test action looks them up
  // here, so the browser can never hand this endpoint a URL to fetch.
  PROBE.found[cam.id] = { at: Date.now(), uris: real }
  return {
    onvif: true,
    tried: tried.map(t => ({ url: stripUrlCreds(t.url), ok: t.ok, error: t.error })),
    endpoint: stripUrlCreds(svc.device),
    media: stripUrlCreds(svc.media),
    ptz: svc.ptz,
    profiles,
    profiles_error,
    uris,
  }
}

// Query string of the request, whatever the middleware hands us.
function ptzQuery(ctx) {
  if (ctx.query && typeof ctx.query === 'object') return ctx.query
  const out = {}
  const raw = String((ctx.querystring != null ? ctx.querystring : ctx.search) || '')
    .replace(/^\?/, '')
  for (const pair of raw.split('&')) {
    if (!pair) continue
    const i = pair.indexOf('=')
    try {
      const k = decodeURIComponent(i < 0 ? pair : pair.slice(0, i))
      const v = i < 0 ? '' : decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '))
      if (k) out[k] = v
    } catch (e) { /* malformed pair: ignore it */ }
  }
  return out
}

// A request from the dashboard itself, not from another site. The marker header
// already forces a CORS preflight that this middleware refuses, so this is the
// second lock on the same door - and it now FAILS CLOSED, which it did not before:
// a missing Origin, an Origin that will not parse, or a request with no Host to
// compare against each used to pass. Every one of those is a request this code
// cannot prove came from the dashboard, and these endpoints move cameras and
// delete files, so "cannot prove" has to mean "refuse".
// This is safe for the dashboard itself: a browser attaches Origin to every
// non-GET/HEAD request, so the pages' own fetch() calls always carry it. A script
// calling these endpoints must send an Origin that matches the site; that is the
// point rather than an obstacle, since the endpoints are dashboard-only by design.
// Returns '' when the request is acceptable, otherwise a short reason to report.
function sameSite(ctx) {
  const origin = String(ctx.headers.origin || '')
  if (!origin) return 'the request carries no Origin'
  let oh = ''
  try { oh = new URL(origin).host } catch (e) { return 'the Origin will not parse' }
  if (!oh) return 'the Origin will not parse'
  // Host first; X-Forwarded-Host as well, because a reverse proxy that rewrites
  // Host is legitimate and would otherwise look like a mismatch.
  const here = [ctx.headers.host, ctx.headers['x-forwarded-host']]
    .filter(Boolean).map(v => String(v).split(',')[0].trim()).filter(Boolean)
  if (!here.length) return 'the request carries no Host to compare the Origin with'
  return here.includes(oh) ? '' : 'the Origin (' + oh + ') does not match this site ('
    + here.join(' / ') + ')'
}

// ---- light per-caller rate limiting (SEC-12) --------------------------------
// For the dashboard's state-changing endpoints. This is a token bucket, not a wall:
// a held arrow button re-sends a move about every 1.2 seconds, which is far under
// the refill rate, so ordinary use never notices it. It exists so that a script -
// or a tab stuck in a retry loop - cannot turn one account into a flood of ffmpeg
// spawns or camera commands. Keyed by account where there is one, by address
// otherwise, since an open site has no accounts to distinguish callers by.
const RATE = {
  buckets: new Map(),   // key -> { tokens, at }
  perSec: 10,           // sustained rate a caller may keep up
  burst: 40,            // what a click-heavy moment may spend at once
  maxKeys: 64,          // a busy or open site must not grow this without bound
}
function callerKey(ctx) {
  const u = (S.getUser && S.getUser(ctx)) || ''
  if (u) return 'user:' + u
  const ip = ctx.ip || (ctx.socket && ctx.socket.remoteAddress)
    || (ctx.request && ctx.request.ip) || ''
  return 'addr:' + (ip || 'unknown')
}
function rateAllows(key) {
  const now = Date.now()
  let b = RATE.buckets.get(key)
  if (!b) {
    // Rather than track eviction, clear the map when it is full: the cost of that
    // is one extra burst of allowance for everyone, once.
    if (RATE.buckets.size >= RATE.maxKeys) RATE.buckets.clear()
    b = { tokens: RATE.burst, at: now }
    RATE.buckets.set(key, b)
  }
  b.tokens = Math.min(RATE.burst, b.tokens + ((now - b.at) / 1000) * RATE.perSec)
  b.at = now
  if (b.tokens < 1) return false
  b.tokens -= 1
  return true
}

const PTZ_ACTIONS = new Set(['move', 'stop', 'home', 'sethome', 'presets', 'preset', 'setpreset',
  'removepreset'])

function clampVelocity(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(-1, n))
}

// POST <base>/ptz?cam=<id>&action=<move|stop|home|sethome|presets|preset|setpreset|removepreset>
// This endpoint moves physical hardware, so it is deliberately awkward to reach
// from anywhere but the dashboard itself:
//   - POST only, so a crawler or an <img> tag can never trigger a move;
//   - a custom request header, which forces a CORS preflight that the middleware
//     refuses (it answers 405 to anything but GET/HEAD/POST/DELETE), so a
//     cross-origin page cannot reach it even when the site itself is open;
//   - and a matching Origin, when the browser sends one.
async function handlePtz(ctx) {
  const reply = (code, obj) => {
    ctx.status = code
    ctx.type = 'application/json; charset=utf-8'
    ctx.body = JSON.stringify(obj)
    ctx.stop()
  }
  if (String(ctx.headers['x-hfs-nvr'] || '').toLowerCase() !== 'ptz') {
    reply(403, { ok: false, error: 'missing request marker' })
    return
  }
  const crossOrigin = sameSite(ctx)
  if (crossOrigin) {
    reply(403, { ok: false, error: 'cross-origin request refused - ' + crossOrigin })
    return
  }
  const q = ptzQuery(ctx)
  const cam = PTZ.cams[String(q.cam || '')]
  if (!cam) {
    reply(404, { ok: false, error: 'PTZ is not enabled for that camera' })
    return
  }
  const action = String(q.action || '')
  if (!PTZ_ACTIONS.has(action)) {
    reply(400, { ok: false, error: 'unknown PTZ action' })
    return
  }
  // Only 'move' is throttled, and 'stop' never is: a held arrow re-sends a move
  // about every 1.2s (well inside the budget), while a 429 on 'stop' could leave a
  // camera panning - the one outcome worth avoiding, so stop is always allowed.
  if (action === 'move' && !rateAllows('ptz:' + callerKey(ctx))) {
    reply(429, { ok: false, error: 'too many PTZ commands at once - slow down' })
    return
  }
  // Saving, overwriting or deleting a preset and setting a new home all WRITE
  // to the camera, so they answer to the combined write setting; moving,
  // stopping, going home and reading presets stay open to anyone who can reach
  // this page. Enforced here on the server, so hiding the buttons is convenience
  // only -- never the security boundary.
  if ((action === 'sethome' || action === 'setpreset' || action === 'removepreset')
      && !canEditPresets(ctx)) {
    reply(403, { ok: false, error: 'Editing presets is not permitted for this account.' })
    return
  }
  try {
    if (action === 'move') {
      let x = clampVelocity(q.x), y = clampVelocity(q.y)
      const z = clampVelocity(q.z)
      // Per-camera direction inversion. Done here, on the way to the camera, so
      // it applies to the arrow pad and the keyboard alike and the page needs no
      // knowledge of it. A zero stays zero either way.
      if (cam.invertX) x = -x
      if (cam.invertY) y = -y
      if (!x && !y && !z) await ptzStop(cam)     // a move with no direction stops it
      else await ptzMove(cam, x, y, z)
      reply(200, { ok: true })
      return
    }
    if (action === 'stop') { await ptzStop(cam); reply(200, { ok: true }); return }
    if (action === 'home') { await ptzHome(cam); reply(200, { ok: true }); return }
    // 'home' parks at a position the camera already knows; 'sethome' is the write.
    // Kept separate actions so the page can ask before the destructive one.
    if (action === 'sethome') { await ptzHomeSet(cam); reply(200, { ok: true }); return }
    if (action === 'presets') {
      reply(200, { ok: true, presets: await ptzPresets(cam) })
      return
    }
    // The name is cut to 64 chars and escapes to the camera's own field size; an
    // empty name is left out entirely rather than sent as an empty element.
    if (action === 'setpreset') {
      const newToken = await ptzSetPreset(cam, String(q.token || ''),
        String(q.name || '').slice(0, 64))
      reply(200, { ok: true, token: newToken })
      return
    }
    if (action === 'removepreset') {
      const delToken = String(q.token || '')
      if (!delToken) { reply(400, { ok: false, error: 'no preset given' }); return }
      await ptzRemovePreset(cam, delToken)
      reply(200, { ok: true })
      return
    }
    const token = String(q.token || '')
    if (!token) { reply(400, { ok: false, error: 'no preset given' }); return }
    await ptzGotoPreset(cam, token)
    reply(200, { ok: true })
  } catch (e) {
    S.log('ptz', cam.id, action, (e && e.message) || String(e))
    reply(502, { ok: false, error: (e && e.message) || 'PTZ command failed' })
  }
}

// POST <base>/probe?cam=<id>&action=<streams|test>&target=<config|index>
// Same guard shape as the PTZ endpoint (POST, marker header, same-origin), for
// the same reason: this one talks to the camera too. Two things it never does:
//   - accept a URL from the browser (the test target is resolved from our own
//     records, so this cannot be turned into a way to make HFS fetch anything);
//   - return credentials (URLs and ffmpeg output go through redactUrls first).
async function handleProbe(ctx) {
  const reply = (code, obj) => {
    ctx.status = code
    ctx.type = 'application/json; charset=utf-8'
    ctx.body = JSON.stringify(obj)
    ctx.stop()
  }
  if (String(ctx.headers['x-hfs-nvr'] || '').toLowerCase() !== 'probe') {
    reply(403, { ok: false, error: 'missing request marker' })
    return
  }
  const crossOrigin = sameSite(ctx)
  if (crossOrigin) {
    reply(403, { ok: false, error: 'cross-origin request refused - ' + crossOrigin })
    return
  }
  // A per-caller budget: a probe spawns ffmpeg and sweeps ports, so a loop that
  // fires it off is the thing worth discouraging here.
  if (!rateAllows('probe:' + callerKey(ctx))) {
    reply(429, { ok: false, error: 'too many probes at once - slow down' })
    return
  }
  const q = ptzQuery(ctx)
  const cam = PROBE.cams[String(q.cam || '')]
  if (!cam) {
    reply(404, { ok: false, error: 'unknown camera' })
    return
  }
  const action = String(q.action || 'streams')
  try {
    if (action === 'streams') {
      if (!cam.onvif) {
        reply(200, {
          ok: true, onvif: false, tried: [], media: '', ptz: '', profiles: [], uris: [],
          error: 'the stream URL carries no host, so ONVIF cannot be reached',
        })
        return
      }
      reply(200, Object.assign({ ok: true }, await probeOnvif(cam)))
      return
    }
    if (action === 'test') {
      // Which URL gets tested is decided here, not by the caller: 'config' is the
      // saved Stream URL (exactly what the recorder is given), a number indexes
      // the URLs the camera itself reported.
      const which = String(q.target == null ? 'config' : q.target)
      let url = ''
      if (which === 'config') url = cam.stream
      else {
        const found = PROBE.found[cam.id]
        const i = Number(which)
        const raw = (found && Number.isInteger(i) && i >= 0) ? (found.uris[i] || '') : ''
        // Test the URL the recorder WOULD open, not the camera's raw report: the login a camera
        // embeds is usually a placeholder or a built-in 'admin' account, while the recorder uses
        // the camera's Username/Password settings. Testing the raw URL made every stream report
        // "wrong username or password" on a camera that is fine (see withSettingsCreds).
        url = raw ? withSettingsCreds(raw, cam.user, cam.pass) : ''
      }
      if (!url) {
        reply(400, { ok: false, error: 'nothing to test yet - probe the camera first' })
        return
      }
      if (PROBE.busy.has(cam.id)) {
        reply(429, { ok: false, error: 'a test is already running for this camera' })
        return
      }
      if (PROBE.active >= PROBE_MAX_ACTIVE) {
        reply(429, { ok: false, error: 'too many camera tests are running - wait for one to finish' })
        return
      }
      PROBE.busy.add(cam.id)
      PROBE.active++
      try {
        const r = await ffmpegProbe(url)
        // scrub against this camera's own known credentials before anything is
        // echoed to the browser (redactUrls alone can miss a URL shape)
        const safeOut = scrubProbeText(r.output, cam)
        reply(200, {
          ok: true,
          target: which,
          tested: redactUrls(url),
          passed: r.ok,
          note: r.note,
          verdict: r.ok ? '' : probeVerdict(safeOut),
          output: safeOut,
        })
      } finally {
        PROBE.busy.delete(cam.id)
        PROBE.active--
      }
      return
    }
    reply(400, { ok: false, error: 'unknown probe action' })
  } catch (e) {
    S.log('probe', cam.id, action, (e && e.message) || String(e))
    reply(502, { ok: false, error: (e && e.message) || 'probe failed' })
  }
}

/* ---------- network scan: find cameras you do not know about yet ----------- */
// The setup page's other half. /probe asks a camera you already configured; this
// looks for cameras you have not. It is deliberately narrow, because a scanner is
// the one feature whose design IS its safety:
//   - administrator only: area 'admin', the same gate the setup page uses;
//   - PRIVATE targets only (isPrivateAddress), checked before any socket opens, so
//     the HFS host can never be turned into an internet port scanner and the cloud
//     metadata address 169.254.169.254 is out of reach by construction;
//   - a scan covers at most a /24 and is split into small batches by the page, so
//     no single request runs long and the page can show progress;
//   - one scan at a time across all callers;
//   - reports only. It never writes config: a found camera yields a copyable URL
//     the admin pastes into the camera row themselves.
const SCAN_PORTS_COMMON = [554, 80, 8000, 8080, 8899, 2020, 34567, 37777, 81, 88, 8554, 9000]
const SCAN_PORTS_EXTENDED = SCAN_PORTS_COMMON.concat(
  [82, 83, 8001, 8002, 8081, 8088, 10554, 5000, 5001, 10080, 1935])
const SCAN_RTSP_PORTS = new Set([554, 8554, 10554])
const SCAN_BARE_PORTS = new Set([34567, 37777, 9000, 1935])
const SCAN_PORT_LABEL = {
  554: 'RTSP', 8554: 'RTSP', 10554: 'RTSP',
  80: 'HTTP', 81: 'HTTP', 82: 'HTTP', 83: 'HTTP', 88: 'HTTP',
  8000: 'HTTP/ONVIF', 8001: 'HTTP', 8002: 'HTTP', 8080: 'HTTP', 8081: 'HTTP',
  8088: 'HTTP', 8899: 'HTTP/ONVIF', 2020: 'HTTP/ONVIF', 5000: 'HTTP/UPnP',
  5001: 'HTTP', 10080: 'HTTP',
  34567: 'Xiongmai SDK', 37777: 'Dahua SDK', 9000: 'SDK', 1935: 'RTMP',
}
const SCAN_BATCH_MAX = 64        // hosts the page may send in one request
const SCAN_CONCURRENCY = 48      // simultaneous connection attempts
const SCAN_CONNECT_MS = 700      // per-attempt timeout
const SCAN_REQUEST_MS = 12000    // budget for the ONVIF-confirmation pass; the sweep
                                 // itself is bounded by hosts x ports and the
                                 // per-attempt guard, and reports timed_out if this
                                 // budget was passed while finishing up
const SCAN_BANNER_MAX = 700      // bytes of banner we keep per port
const SCAN_ONVIF_PER_HOST = 2    // ONVIF confirmation requests per found host
const DISCOVERY_MS = 4000        // how long WS-Discovery collects replies
const DISCOVERY_MAX_HOSTS = 64   // most replies we will remember from one probe
const SCAN = { busy: false }     // one scan at a time, whichever admin asked

// Private / non-routable targets only. 169.254.0.0/16 is deliberately NOT allowed
// (it holds the cloud metadata address), and neither is anything public.
function isPrivateAddress(host) {
  const h = String(host || '').trim()
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const p = m.slice(1).map(Number)
    if (p.some(n => n > 255)) return false
    if (p[0] === 10) return true
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true
    if (p[0] === 192 && p[1] === 168) return true
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true   // CGNAT / Tailscale
    return false
  }
  const s = h.toLowerCase()                                       // IPv6
  if (/^f[cd][0-9a-f]{2}:/.test(s)) return true                   // unique-local
  if (/^fe[89ab][0-9a-f]{0,2}:/.test(s)) return true              // link-local
  return false
}

// Bracket an IPv6 literal so it can go into a URL.
function hostForUrl(h) {
  const s = String(h || '')
  return s.includes(':') ? '[' + s + ']' : s
}

// The host's own IPv4 subnets, offered as the default scan target. Only /24 or
// narrower: the whole point of the cap is that a scan stays a LAN sweep.
function localSubnets() {
  const out = []
  try {
    const ifs = os.networkInterfaces()
    for (const name of Object.keys(ifs)) {
      for (const a of ifs[name] || []) {
        if (a.family !== 'IPv4' || a.internal || !a.cidr) continue
        const [ip, prefix] = String(a.cidr).split('/')
        if (!isPrivateAddress(ip)) continue
        // Always offer the host's own /24: that is the unit a scan is allowed to
        // cover, and a container interface is usually a /16 (which the size cap
        // would refuse anyway).
        out.push(Number(prefix) >= 24 ? a.cidr : ip.replace(/\.\d+$/, '.0') + '/24')
      }
    }
  } catch (e) { /* no interfaces to read */ }
  return Array.from(new Set(out)).slice(0, 8)
}

// Ask one TCP port what it is, so the report says "RTSP, Server: X" rather than
// just "open". RTSP ports get an OPTIONS, HTTP ports a GET, and the vendor SDK
// ports (Dahua, Xiongmai, ...) are simply reported open.
function tcpProbe(host, port, ms) {
  return new Promise(resolve => {
    const sock = new net.Socket()
    let buf = ''
    let open = false
    let done = false
    let idle = null
    let guard = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(idle)
      clearTimeout(guard)
      try { sock.destroy() } catch (e) { /* already gone */ }
      resolve({ open, banner: bannerText(buf) })
    }
    sock.setTimeout(ms)
    sock.once('connect', () => {
      open = true
      if (SCAN_BARE_PORTS.has(port)) return finish()
      if (SCAN_RTSP_PORTS.has(port))
        sock.write('OPTIONS rtsp://' + hostForUrl(host) + ':' + port + '/ RTSP/1.0\r\n'
          + 'CSeq: 1\r\nUser-Agent: hfs-nvr\r\n\r\n')
      else
        sock.write('GET / HTTP/1.0\r\nHost: ' + hostForUrl(host) + '\r\n'
          + 'User-Agent: hfs-nvr\r\nConnection: close\r\n\r\n')
      idle = setTimeout(finish, ms)      // a service that says nothing is still open
    })
    sock.on('data', d => {
      buf += d.toString('latin1')
      if (buf.length >= SCAN_BANNER_MAX) return finish()
      clearTimeout(idle)
      idle = setTimeout(finish, 250)     // stop as soon as the reply goes quiet
    })
    sock.once('timeout', finish)
    sock.once('error', finish)
    sock.once('close', finish)
    // Absolute guard: this entry ALWAYS resolves. A socket that is never told to
    // connect, or a service that accepts and then says nothing, must not leave the
    // whole batch waiting on it.
    guard = setTimeout(finish, ms + 500)
    if (typeof guard.unref === 'function') guard.unref()
    try { sock.connect({ host, port }) } catch (e) { finish() }
  })
}

// Any HTTP answer from /onvif/device_service - 200, 400, 401, even a SOAP fault -
// proves an ONVIF endpoint is there. A connection error proves nothing.
function onvifProbe(host, port, ms) {
  return new Promise(resolve => {
    const sock = new net.Socket()
    let done = false
    let saw = false
    let guard = null
    const finish = ok => {
      if (done) return
      done = true
      clearTimeout(guard)
      try { sock.destroy() } catch (e) { /* already gone */ }
      resolve(!!ok)
    }
    sock.setTimeout(ms)
    sock.once('connect', () => {
      sock.write('POST /onvif/device_service HTTP/1.0\r\nHost: ' + hostForUrl(host) + '\r\n'
        + 'Content-Type: application/soap+xml\r\nContent-Length: 0\r\n'
        + 'User-Agent: hfs-nvr\r\nConnection: close\r\n\r\n')
    })
    sock.on('data', () => { saw = true; finish(true) })
    sock.once('timeout', () => finish(saw))
    sock.once('error', () => finish(false))
    sock.once('close', () => finish(saw))
    guard = setTimeout(() => finish(saw), ms + 500)
    if (typeof guard.unref === 'function') guard.unref()
    try { sock.connect({ host, port }) } catch (e) { finish(false) }
  })
}

// One short, human line out of a banner blob: the Server header if there is one
// (cameras name themselves there), otherwise the first non-empty line.
function bannerText(buf) {
  const s = String(buf || '')
  const m = /^\s*(?:Server|WWW-Authenticate|Location)\s*:\s*(.+)$/im.exec(s)
  if (m) return m[1].trim().slice(0, 120)
  const first = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0] || ''
  return first.slice(0, 120)
}

// Run `fn` over items with a fixed number of workers, preserving order.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const n = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: n }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

function discoveryProbe() {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"'
    + ' xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"'
    + ' xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"'
    + ' xmlns:dn="http://www.onvif.org/ver10/network/wsdl">'
    + '<e:Header>'
    + '<w:MessageID>uuid:' + crypto.randomUUID() + '</w:MessageID>'
    + '<w:To e:mustUnderstand="1">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>'
    + '<w:Action e:mustUnderstand="1">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>'
    + '</e:Header>'
    + '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>'
    + '</e:Envelope>'
}

// ONVIF WS-Discovery: one multicast Probe and every camera on the same segment
// answers with its name and its device-service URL. Fast, and it finds cameras on
// ports we would never have guessed. It needs multicast to reach the LAN, which a
// default Docker bridge network blocks - the port sweep is the fallback for that.
function wsDiscovery() {
  return new Promise(resolve => {
    const found = new Map()
    let sock = null
    let done = false
    let timer = null
    const finish = (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { if (sock) sock.close() } catch (e) { /* already closed */ }
      resolve({ found: Array.from(found.values()), error: error || '' })
    }
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }) }
    catch (e) { return resolve({ found: [], error: 'no UDP socket available' }) }
    sock.on('error', () => finish(''))
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8')
      if (!/ProbeMatch|NetworkVideoTransmitter/i.test(text)) return
      const ip = String((rinfo && rinfo.address) || '').replace(/^::ffff:/, '')
      if (!ip || !isPrivateAddress(ip)) return          // never report anything public
      // Cap the set: nothing here authenticates a reply, so a talker on the LAN
      // could otherwise grow this list page by page. (A source-port check would not
      // help - binding 3702 is trivial for anyone who can send on the LAN - so the
      // discovery list is a HINT and the per-camera probe is the authority.)
      if (found.size >= DISCOVERY_MAX_HOSTS && !found.has(ip)) return
      const xaddrs = onvifTag(text, 'XAddrs') || ''
      const first = xaddrs.split(/\s+/).filter(Boolean)[0] || ''
      const scopes = onvifTag(text, 'Scopes') || ''
      const rawName = (/\/(?:name|hardware)\/([^/\s]+)/i.exec(scopes) || [])[1] || ''
      let name = rawName
      try { name = decodeURIComponent(rawName) } catch (e) { /* leave as-is */ }
      const prev = found.get(ip) || {}
      found.set(ip, {
        ip,
        name: name || prev.name || '',
        endpoint: first || prev.endpoint || '',
      })
    })
    timer = setTimeout(() => finish(''), DISCOVERY_MS)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      sock.bind(() => {
        try { sock.send(Buffer.from(discoveryProbe()), 3702, '239.255.255.250', () => {}) }
        catch (e) { finish('could not send the multicast probe') }
      })
    } catch (e) { finish('could not open a UDP socket') }
  })
}

// POST <base>/scan?action=<suggest|discovery|ports>
// Same guard shape as /probe and /ptz (POST, marker header, same-site), plus the
// administrator-only 'admin' area, because this one touches every host it is told
// about rather than a single configured camera.
async function handleScan(ctx) {
  const reply = (code, obj) => {
    ctx.status = code
    ctx.type = 'application/json; charset=utf-8'
    ctx.body = JSON.stringify(obj)
    ctx.stop()
  }
  if (String(ctx.headers['x-hfs-nvr'] || '').toLowerCase() !== 'scan') {
    reply(403, { ok: false, error: 'missing request marker' })
    return
  }
  const crossOrigin = sameSite(ctx)
  if (crossOrigin) {
    reply(403, { ok: false, error: 'cross-origin request refused - ' + crossOrigin })
    return
  }
  // A budget per caller, like /probe and /ptz. SCAN.busy bounds how much runs at
  // ONCE, but on its own it leaves throughput unbounded: a loop could issue batch
  // after batch, and hold the single-flight lock against every other admin while
  // doing it. Checked BEFORE that lock, so a spammer is refused without taking it.
  if (!rateAllows('scan:' + callerKey(ctx))) {
    reply(429, { ok: false, error: 'too many scans at once - slow down' })
    return
  }
  const q = ptzQuery(ctx)
  const action = String(q.action || 'suggest')
  if (SCAN.busy) {
    reply(429, { ok: false, error: 'a scan is already running — wait for it to finish' })
    return
  }
  try {
    if (action === 'suggest') {
      reply(200, { ok: true, subnets: localSubnets() })
      return
    }
    if (action === 'discovery') {
      SCAN.busy = true
      try {
        const r = await wsDiscovery()
        reply(200, { ok: true, found: r.found, error: r.error })
      } finally { SCAN.busy = false }
      return
    }
    if (action === 'ports') {
      const ports = q.set === 'extended' ? SCAN_PORTS_EXTENDED : SCAN_PORTS_COMMON
      const hosts = String(q.hosts || '').split(',').map(s => s.trim()).filter(Boolean)
      if (!hosts.length) { reply(400, { ok: false, error: 'no hosts given' }); return }
      if (hosts.length > SCAN_BATCH_MAX) {
        reply(400, { ok: false, error: 'too many hosts in one batch (max ' + SCAN_BATCH_MAX + ')' })
        return
      }
      const bad = hosts.find(h => !isPrivateAddress(h))
      if (bad) {
        reply(400, { ok: false, error: 'only private addresses may be scanned: ' + bad })
        return
      }
      SCAN.busy = true
      try {
        const started = Date.now()
        const deadline = started + SCAN_REQUEST_MS
        // one pool over every (host, port) pair, so a batch finishes in parallel
        const pairs = []
        for (const host of hosts) for (const port of ports) pairs.push({ host, port })
        const probed = await mapPool(pairs, SCAN_CONCURRENCY, async (p) => {
          const r = await tcpProbe(p.host, p.port, SCAN_CONNECT_MS)
          return { host: p.host, port: p.port, open: r.open, banner: r.banner }
        })
        const byHost = new Map()
        for (const r of probed) {
          if (!r.open) continue
          let e = byHost.get(r.host)
          if (!e) { e = { ip: r.host, open: [] }; byHost.set(r.host, e) }
          e.open.push({ port: r.port, label: SCAN_PORT_LABEL[r.port] || 'open', banner: r.banner })
        }
        // confirm ONVIF on a couple of HTTP ports per found host, then derive the
        // URLs the admin can copy into a camera row
        for (const e of byHost.values()) {
          const httpish = e.open
            .filter(o => !SCAN_RTSP_PORTS.has(o.port) && !SCAN_BARE_PORTS.has(o.port))
            .slice(0, SCAN_ONVIF_PER_HOST)
          for (const o of httpish) {
            if (Date.now() > deadline) break
            if (await onvifProbe(e.ip, o.port, SCAN_CONNECT_MS)) { o.onvif = true; e.onvif = true }
          }
          const rtsp = e.open.find(o => SCAN_RTSP_PORTS.has(o.port))
          if (rtsp) e.stream_url = 'rtsp://' + hostForUrl(e.ip) + ':' + rtsp.port + '/'
          const web = e.open.find(o => !SCAN_RTSP_PORTS.has(o.port) && !SCAN_BARE_PORTS.has(o.port))
          if (web) e.web_url = 'http://' + hostForUrl(e.ip) + ':' + web.port + '/'
          const hinted = e.open.map(o => o.banner).find(b => b)
          if (hinted) e.hint = hinted
        }
        reply(200, {
          ok: true,
          results: Array.from(byHost.values()),
          scanned: hosts.length,
          elapsed_ms: Date.now() - started,
          timed_out: Date.now() > deadline,
        })
      } finally { SCAN.busy = false }
      return
    }
    reply(400, { ok: false, error: 'unknown scan action' })
  } catch (e) {
    S.log('scan', action, (e && e.message) || String(e))
    reply(502, { ok: false, error: (e && e.message) || 'scan failed' })
  }
}

/* ---------- plugin settings over HTTP (the setup page's Settings panel) ------ */
// Everything the HFS admin panel used to edit is edited here instead. The page
// (web/admin.html) is served to administrators only, so this endpoint answers to
// the same gate as /probe and /scan - POST, the x-hfs-nvr marker, a same-site
// Origin, and the administrator-only 'admin' area (see areaFor) - plus a rate
// budget, because a save writes the recorder config and can bounce the recorder.
//
// Nothing here invents its own settings model: values are read with api.getConfig
// and written with api.setConfig, so a save takes exactly the same path as a save
// from the HFS admin panel, and the plugin's subscribeConfig handler applies it
// (storage roots, page audiences, PTZ/probe tables, recorder config, restart).

// Every value field in the plugin schema. setupPage is markup, not a setting.
function settingsKeys() {
  return Object.keys(exports.config).filter(k => k !== 'setupPage')
}

// A browser-safe view of the schema: what the page needs to draw the form and
// nothing else (no functions). storagePick's options are re-detected here rather
// than reused from module load, so a disk added since start shows up as soon as
// the page is (re)opened.
function settingsSchema() {
  const fields = {}
  for (const k of settingsKeys()) {
    const o = exports.config[k] || {}
    const type = o.type || 'string'
    const f = { type, label: o.label || k }
    if (o.helperText) f.helperText = String(o.helperText)
    if (o.options) f.options = k === 'storagePick' ? storagePickOptions() : o.options
    if (o.min != null) f.min = o.min
    if (o.max != null) f.max = o.max
    if (o.multiple) f.multiple = true
    if (type === 'array' && o.fields) f.fields = cameraFieldSchema(o.fields)
    fields[k] = f
  }
  return { order: settingsKeys(), fields }
}

// The camera row's own fields, reduced to plain data: only what the page draws.
// $width (an HFS form hint) is dropped; defaultValue is kept for a blank row and
// inputProps so the password input stays a password input.
function cameraFieldSchema(fields) {
  return Object.keys(fields).map(k => {
    const o = fields[k] || {}
    const out = { k, label: o.label || k, type: o.type || 'string' }
    if (o.helperText) out.helperText = String(o.helperText)
    if (o.defaultValue !== undefined) out.defaultValue = o.defaultValue
    if (o.inputProps) out.inputProps = o.inputProps
    return out
  })
}

// Current values for the form. Everything comes from api.getConfig except the
// camera list, which lives in storage/config/camera_list.json (see readCameraList).
function settingsValues() {
  const out = {}
  for (const k of settingsKeys()) out[k] = S.getConfig ? S.getConfig(k) : null
  if (!Array.isArray(out.cameras)) out.cameras = []
  return out
}

// HFS accounts and groups, for the "who can open it" pickers. An account counts
// as a group when some other account belongs to it - the same rule the HFS admin
// form's own account picker follows, without needing its admin-only API.
function settingsAccounts() {
  try {
    if (typeof S.getUsernames !== 'function') return []
    const names = S.getUsernames() || []
    const groups = new Set()
    for (const n of names) {
      const a = S.getAccount && S.getAccount(n)
      for (const g of (a && a.belongs) || []) groups.add(String(g))
    }
    return names.map(n => {
      const a = (S.getAccount && S.getAccount(n)) || {}
      return { name: String(n), isGroup: groups.has(String(n)), admin: !!a.admin }
    })
  } catch (e) { return [] }
}

function clampNumber(n, field) {
  let v = Number(n)
  if (!Number.isFinite(v)) v = Number(field.defaultValue)
  if (!Number.isFinite(v)) v = 0
  if (typeof field.min === 'number' && v < field.min) v = field.min
  if (typeof field.max === 'number' && v > field.max) v = field.max
  return v
}

// One camera row, reduced to the object the schema defines. A camera row is the
// only nested structure the page writes, so it gets its own guard: a stray key
// must never reach the config file.
function sanitizeCameraRow(row, fields) {
  const src = row && typeof row === 'object' ? row : {}
  const out = {}
  for (const k of Object.keys(fields)) {
    const o = fields[k] || {}
    const type = o.type || 'string'
    const v = src[k]
    if (type === 'boolean')
      out[k] = v === undefined ? o.defaultValue === true : (v === true || v === 'true')
    else if (type === 'number') {
      const s = v == null ? '' : String(v).trim()
      const n = Number(s)
      out[k] = s !== '' && Number.isFinite(n) ? n : ''
    } else
      out[k] = v == null ? '' : String(v)
  }
  return out
}

// One setting, coerced to its declared type. Returns { value } or { error }, so
// the caller can report a bad field instead of writing it.
function sanitizeSetting(key, raw) {
  const field = exports.config[key] || {}
  const type = field.type || 'string'
  if (type === 'boolean') return { value: raw === true || raw === 'true' || raw === 1 }
  if (type === 'number') return { value: clampNumber(raw, field) }
  if (type === 'username') {
    const list = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',')
    const clean = Array.from(new Set(list.map(s => String(s).trim()).filter(Boolean)))
    return { value: field.multiple ? clean : (clean[0] || '') }
  }
  if (type === 'array') {
    if (!Array.isArray(raw)) return { error: 'expected a list of cameras' }
    const fields = field.fields || {}
    return { value: raw.map(r => sanitizeCameraRow(r, fields)) }
  }
  // string, and every select: keep the text as it is. A select is deliberately NOT
  // checked against its options, because the storage picker's list is detected at
  // run time and a value saved from a disk that is currently absent must survive a
  // save untouched.
  return { value: raw == null ? '' : String(raw) }
}

// Apply a partial update. Returns the keys written plus any field that was
// refused, so the page can say which one and why.
function applySettingsChanges(changes) {
  const allowed = new Set(settingsKeys())
  const applied = []
  const errors = []
  for (const key of Object.keys(changes || {})) {
    if (!allowed.has(key)) { errors.push('unknown setting: ' + key); continue }
    const r = sanitizeSetting(key, changes[key])
    if (r.error) { errors.push(key + ': ' + r.error); continue }
    try { S.setConfig(key, r.value); applied.push(key) }
    catch (e) { errors.push(key + ': ' + ((e && e.message) || e)) }
  }
  return { applied, errors }
}

// The request body, as JSON. HFS parses a body only for its own API paths (see
// paramsDecoder in HFS's middlewares), so a plugin endpoint has to read the
// stream itself - which is why the other endpoints here pass their parameters in
// the query string instead. A settings save can be large (the camera list), so it
// travels in the body, with a query-string form (?data=<json>) kept as a fallback
// for curl. Never throws; resolves to { data } or { error }.
function readJsonBody(ctx, maxBytes) {
  return new Promise(resolve => {
    const q = ptzQuery(ctx)
    if (typeof q.data === 'string' && q.data) {
      try { return resolve({ data: JSON.parse(q.data) }) }
      catch (e) { return resolve({ error: 'the data parameter is not valid JSON' }) }
    }
    const req = ctx.req
    if (!req || typeof req.on !== 'function') return resolve({ error: 'no request body available' })
    const chunks = []
    let size = 0
    let done = false
    const finish = v => {
      if (done) return
      done = true
      clearTimeout(guard)
      resolve(v)
    }
    // Belt and braces: if the stream is never ended (a stalled or half-open
    // connection), the request must still fail instead of hanging the page.
    const guard = setTimeout(() => finish({ error: 'the request body did not arrive in time' }), 15000)
    if (typeof guard.unref === 'function') guard.unref()
    req.on('data', c => {
      size += c.length
      if (size > maxBytes) {
        try { req.destroy() } catch (e) { /* already gone */ }
        finish({ error: 'the settings payload is too large' })
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return finish({ data: {} })
      try {
        const j = JSON.parse(text)
        finish(j && typeof j === 'object' && !Array.isArray(j)
          ? { data: j } : { error: 'the request body must be a JSON object' })
      } catch (e) { finish({ error: 'the request body is not valid JSON' }) }
    })
    req.on('error', () => finish({ error: 'the request body could not be read' }))
    req.on('aborted', () => finish({ error: 'the request was aborted' }))
  })
}

// POST <base>/config?action=<get|set>
async function handleConfig(ctx) {
  const reply = (code, obj) => {
    ctx.status = code
    ctx.type = 'application/json; charset=utf-8'
    ctx.body = JSON.stringify(obj)
    ctx.stop()
  }
  if (String(ctx.headers['x-hfs-nvr'] || '').toLowerCase() !== 'config') {
    reply(403, { ok: false, error: 'missing request marker' })
    return
  }
  const crossOrigin = sameSite(ctx)
  if (crossOrigin) {
    reply(403, { ok: false, error: 'cross-origin request refused - ' + crossOrigin })
    return
  }
  if (!rateAllows('config:' + callerKey(ctx))) {
    reply(429, { ok: false, error: 'too many settings changes at once - slow down' })
    return
  }
  // Both directions must work: a write with no readable current values would let
  // the page save a form it drew from nulls.
  if (typeof S.setConfig !== 'function' || typeof S.getConfig !== 'function') {
    reply(503, { ok: false, error: 'the plugin is still starting up' })
    return
  }
  const action = String(ptzQuery(ctx).action || 'get')
  try {
    if (action === 'get') {
      const schema = settingsSchema()
      reply(200, {
        ok: true,
        base: S.base,
        order: schema.order,
        fields: schema.fields,
        values: settingsValues(),
        accounts: settingsAccounts(),
      })
      return
    }
    if (action === 'set') {
      const body = await readJsonBody(ctx, 512 * 1024)
      if (body.error) { reply(400, { ok: false, error: body.error }); return }
      const payload = body.data || {}
      // accept { values: {...} } as well as a bare {...} of setting keys
      const changes = payload.values && typeof payload.values === 'object' && !Array.isArray(payload.values)
        ? payload.values : payload
      const res = applySettingsChanges(changes)
      if (!res.applied.length && res.errors.length) {
        reply(400, { ok: false, error: res.errors.join('; ') })
        return
      }
      reply(200, { ok: true, applied: res.applied, warnings: res.errors, values: settingsValues() })
      return
    }
    reply(400, { ok: false, error: 'unknown config action' })
  } catch (e) {
    S.log('config', action, (e && e.message) || String(e))
    reply(502, { ok: false, error: (e && e.message) || 'settings change failed' })
  }
}

// ---------------------------------------------------------------------------
// http file serving (static dashboard from plugin web/, runtime data from
// storageDir). Runs as HFS plugin middleware => BEFORE the per-account VFS
// layer, which is exactly what lets the site be public at the chosen path.
// ---------------------------------------------------------------------------
async function statIsFile(full) {
  try {
    const st = await fsp.stat(full)
    return st.isFile() ? st : null
  } catch (e) { return null }
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!m) return null
  let start = m[1] === '' ? 0 : parseInt(m[1], 10)
  let end = (m[2] === undefined || m[2] === '') ? size - 1 : parseInt(m[2], 10)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  start = Math.max(0, start)
  end = Math.min(size - 1, end)
  if (start > end || start >= size) return { invalid: true }
  return { start, end }
}

async function sendFile(ctx, full, headOnly) {
  const st = await statIsFile(full)
  if (!st) return false
  const ext = path.extname(full).toLowerCase()
  ctx.type = MIME[ext] || 'application/octet-stream'
  ctx.set('Accept-Ranges', 'bytes')
  // The live slideshow re-requests snap.jpg / thumb.jpg every frame with a
  // cache-buster; caching those would just pile up hundreds of near-identical
  // entries in the browser, so tell it not to store them at all.
  const b = path.basename(full).toLowerCase()
  const liveFrame = (b === 'snap.jpg' || b === 'thumb.jpg')
  // 'private', never 'public': recordings and stills are access-controlled per
  // account, so a shared or intermediary cache must not retain and re-serve them.
  ctx.set('Cache-Control',
    (liveFrame || ext === '.m3u8' || ext === '.json') ? 'no-store' : 'private, max-age=30')

  const range = ctx.headers.range
  if (headOnly) {
    ctx.status = 200
    ctx.length = st.size
    return true
  }
  if (!range) {
    ctx.status = 200
    ctx.length = st.size
    ctx.body = fs.createReadStream(full)
    return true
  }
  const r = parseRange(range, st.size)
  if (!r || r.invalid) {
    ctx.status = 416
    ctx.set('Content-Range', `bytes */${st.size}`)
    ctx.body = ''
    return true
  }
  ctx.status = 206
  ctx.length = r.end - r.start + 1
  ctx.set('Content-Range', `bytes ${r.start}-${r.end}/${st.size}`)
  ctx.body = fs.createReadStream(full, { start: r.start, end: r.end })
  return true
}

// ---- access control ---------------------------------------------------------
// Access is decided PER PAGE. There is no site-wide gate any more: the three
// page audiences below are the only rules, and 'none' is the default, so the
// NVR is administrator-only until a page is granted. Identity comes from HFS
// accounts and groups; the former shared HTTP user/password was removed earlier.
const PAGE_AREAS = ['live', 'recordings', 'ptz']
const ACCESS_MODES = ['open', 'none', 'hfs', 'users']

function parseUserList(v) {
  return Array.isArray(v) ? v.filter(x => x).map(x => String(x))
    : String(v || '').split(',').map(s => s.trim()).filter(Boolean)
}
// Anything unrecognised -- including the retired 'inherit' -- resolves to
// 'none', which is the safe direction.
function parseAccessMode(v) {
  return ACCESS_MODES.includes(v) ? v : 'none'
}

// Does the caller belong to any of these accounts/groups? ctxBelongsTo expands
// groups; the plain-name fallback keeps this working if HFS omits the helper.
function belongsTo(ctx, list) {
  if (!list || !list.length) return false
  if (typeof S.belongs === 'function') {
    try { return !!S.belongs(ctx, list) } catch (e) { return false }
  }
  const user = S.getUser ? (S.getUser(ctx) || '') : ''
  return !!user && list.includes(user)
}

function isAdminCtx(ctx) {
  if (typeof S.isAdmin !== 'function') return false
  try { return !!S.isAdmin(ctx) } catch (e) { return false }
}

// May this caller open one page? Each page is decided on its own -- there is no
// site gate to defer to. The administrator is handled in authorize(), one level
// up, so it never reaches here.
function pageAllowed(ctx, area) {
  const cfg = (S.pageAccess && S.pageAccess[area]) || { mode: 'none', users: [] }
  const mode = ACCESS_MODES.includes(cfg.mode) ? cfg.mode : 'none'
  if (mode === 'none') return false
  if (mode === 'open') return true
  const user = S.getUser ? (S.getUser(ctx) || '') : ''
  if (!user) return false
  if (mode === 'hfs') return true
  return belongsTo(ctx, cfg.users)   // 'users'
}

// Shared assets (css/ and js/) are needed by whichever page the caller CAN open,
// so they pass when any page does. The state JSON no longer rides on this rule:
// each file follows the page that actually reads it (see areaFor below), so a
// viewer cannot read one page's data by asking for its JSON.
function siteAllowed(ctx) {
  return PAGE_AREAS.some((a) => pageAllowed(ctx, a))
}

// Which page does this request belong to? Live frames feed both the Live wall
// and the PTZ preview, so either page's audience may fetch them.
function areaFor(segs) {
  const first = segs[0] || ''
  if (first === 'live') return 'live+ptz'
  if (first === 'recordings' || first === 'recordings.html') return 'recordings'
  if (first === 'ptz' || first === 'ptz.html') return 'ptz'
  // Camera setup, and the probe it drives, belong to the administrator alone. The
  // page is not a configurable audience: there is no "who can set up cameras"
  // setting, because a camera's credentials must never be reachable by a viewer.
  if (first === 'admin' || first === 'admin.html' || first === 'probe'
      || first === 'scan' || first === 'config') return 'admin'
  if (first === 'index.html') return 'live'
  // state/ JSON belongs to the page that consumes it, not to "whatever the caller
  // can open". Serving them all as 'site' meant a Live-only viewer could fetch
  // state/recordings.json - the whole clip inventory - without access to
  // Recordings. With the page audiences left at their defaults ('none') nothing
  // is exposed anyway; the split only matters once the audiences are actually
  // different, which is the case that was wrong.
  if (first === 'state') {
    const name = String(segs[1] || '').toLowerCase()
    if (name === 'recordings.json') return 'recordings'
    if (name === 'cameras.json' || name === 'health.json') return 'anypage'
    if (name === 'config_error.json') return 'admin'
    return 'site'   // access.json (per-caller, and it leaks nothing) and the rest
  }
  return 'site'   // css/, js/, and anything else shared
}

// The single gate every request passes. The HFS administrator bypasses every
// page rule so the owner can never lock themselves out.
function authorize(ctx, area) {
  if (isAdminCtx(ctx)) return true
  if (!area || area === 'site') return siteAllowed(ctx)
  if (area === 'live+ptz') return pageAllowed(ctx, 'live') || pageAllowed(ctx, 'ptz')
  // 'admin' has no audience to consult: the isAdminCtx() bypass above is the ONLY
  // way through, so every non-administrator falls to the line below.
  if (area === 'admin') return false
  // 'anypage': state files every page reads (the camera list, the clock's health
  // data). Any one page the caller may open is enough, so no page loses the data
  // it needs - but a page they cannot open no longer exposes it either.
  if (area === 'anypage') return PAGE_AREAS.some((a) => pageAllowed(ctx, a))
  return pageAllowed(ctx, area)
}

// 403 when the caller is logged in but not allowed here; 401 when they are not
// logged in at all, so the page can prompt for a login instead of looking broken.
function deniedArea(ctx) {
  const logged = !!(S.getUser && S.getUser(ctx))
  ctx.status = logged ? 403 : 401
  ctx.type = 'text/plain; charset=utf-8'
  ctx.body = logged
    ? 'Your HFS account is not permitted to open this part of the NVR.'
    : 'Log in to HFS first (open the HFS site and sign in), then reopen '
      + (S.base || '/hfs-nvr') + '/.'
}

// Who may make a destructive change on a page: delete a clip (Recordings) or
// edit a PTZ preset / set home (PTZ). ONE setting governs both -- the combined
// "Clips & PTZ — who can delete clips and edit presets" control -- and the page
// the caller is on picks which audience applies:
//   'inherit' = anyone who can open that page, 'users' = the listed
//   accounts/groups, 'none' = nobody but the administrator.
// The page check comes FIRST, so a caller who cannot open the PTZ page can
// never edit a preset however the setting is configured.
function writePermitted(ctx, area) {
  if (isAdminCtx(ctx)) return true
  if (!pageAllowed(ctx, area)) return false
  if (S.delAccess === 'none') return false
  if (S.delAccess === 'users') return belongsTo(ctx, S.delUsers)
  return true
}
function canDeleteClips(ctx) {
  return writePermitted(ctx, 'recordings')
}
function canEditPresets(ctx) {
  return writePermitted(ctx, 'ptz')
}

// Camera ids whose setup row ticked "Hide when not reachable". The Live wall
// drops their cards while they are offline. The ids must match the recorder's,
// so they come from cameraIds(); the flag itself never reaches the recorder --
// it only changes what the wall draws, so ticking it must not bounce a stream.
function hideOfflineCameraIds() {
  let cams = []
  try { cams = (S.getConfig && S.getConfig('cameras')) || [] } catch (e) { cams = [] }
  if (!Array.isArray(cams)) return []
  const ids = cameraIds(cams)
  const out = []
  cams.forEach((c, i) => {
    const id = ids.get(i)
    if (id && c && c.hideOffline === true) out.push(id)
  })
  return out
}

// What THIS caller may do, served at state/access.json. The pages read it to
// show or hide tabs and controls; every rule is enforced again server-side, so
// hiding a control is convenience, never the security boundary.
function capabilities(ctx) {
  const admin = isAdminCtx(ctx)
  const pages = {
    live:       admin || pageAllowed(ctx, 'live'),
    recordings: admin || pageAllowed(ctx, 'recordings'),
    ptz:        admin || pageAllowed(ctx, 'ptz'),
    // the camera-setup page: administrator only, so no pageAllowed() to consult
    admin:      !!admin,
  }
  return {
    is_admin: !!admin,
    user: (S.getUser && S.getUser(ctx)) || '',
    pages,
    allow_delete: canDeleteClips(ctx),
    allow_presets: canEditPresets(ctx),
    // a page the caller cannot open must not expose the cameras it drives
    ptz_cameras: pages.ptz ? Object.keys(PTZ.cams) : [],
    // probing is an administrator tool (areaFor maps /probe and /scan to 'admin'),
    // so its camera list follows that gate rather than the PTZ page's
    probe_cameras: pages.admin ? Object.keys(PROBE.cams) : [],
    // Display-only: cards the Live wall should leave out while they are offline.
    // Not access control, so it is served to whoever may open a page.
    hide_offline_cameras: hideOfflineCameraIds(),
    base: S.base,
  }
}

// Drop one entry from the published index (state/recordings.json) so the UI
// cannot resurrect a clip that was just deleted. The recorder only rescans
// every recordings_scan_interval (20s by default), so without this a page
// refresh -- or the next poll -- re-shows the clip from the stale list, and
// because its poster JPEG is gone it appears with no thumbnail.
async function pruneRecordingIndex(relPath) {
  const idxPath = path.join(S.configDir || '', 'recordings.json')
  let idx
  try { idx = JSON.parse(await fsp.readFile(idxPath, 'utf8')) } catch (e) { return }
  if (!idx || !idx.cameras || typeof idx.cameras !== 'object') return
  // the recorder publishes paths with forward slashes; relPath uses path.sep
  const norm = (s) => String(s || '').split(path.sep).join('/')
  const want = norm(relPath)
  let changed = false
  for (const camId of Object.keys(idx.cameras)) {
    const list = idx.cameras[camId]
    if (!Array.isArray(list)) continue
    const kept = list.filter(e => norm(e && e.file) !== want)
    if (kept.length !== list.length) {
      changed = true
      if (kept.length) idx.cameras[camId] = kept
      else delete idx.cameras[camId]
    }
  }
  if (!changed) return
  try {
    await fsp.mkdir(path.dirname(idxPath), { recursive: true })
    await fsp.writeFile(idxPath + '.tmp', JSON.stringify(idx, null, 2), 'utf8')
    await fsp.rename(idxPath + '.tmp', idxPath)
  } catch (e) { /* the recorder's next scan will correct it anyway */ }
}

// Delete one recording: DELETE /<base>/recordings/<cam>/<date>/<file>.
// Confined to the recordings folder and gated by the same access rules as the
// rest of the site; who may delete is set by the combined
// "Clips & PTZ — who can delete clips and edit presets" control.
async function deleteRecording(ctx, relPath) {
  // Same request guard the PTZ and probe endpoints use: a custom header the
  // dashboard sets (which forces a CORS preflight this middleware refuses, since
  // it answers 405 to anything but GET/HEAD/POST/DELETE) plus a same-site check.
  // DELETE is not a CORS-simple method either, so these are belt-and-braces rather
  // than the only lock - but the protection is now explicit, not incidental.
  if (String(ctx.headers['x-hfs-nvr'] || '').toLowerCase() !== 'delete') {
    ctx.status = 403
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'missing request marker'
    ctx.stop(); return
  }
  const crossOrigin = sameSite(ctx)
  if (crossOrigin) {
    ctx.status = 403
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'cross-origin request refused - ' + crossOrigin
    ctx.stop(); return
  }
  if (!canDeleteClips(ctx)) {
    ctx.status = 403
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'Deleting recordings is not permitted for this account.'
    ctx.stop(); return
  }
  const recRoot = S.recordingsRoot || path.join(S.storageDir || '', 'recordings')
  const rest = relPath.slice('recordings'.length).replace(/^[\\/]+/, '')
  const full = path.join(recRoot, rest)
  if (!within(recRoot, full)) {
    ctx.status = 400
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'Bad path'
    ctx.stop(); return
  }
  try {
    const st = await fsp.stat(full)
    if (!st.isFile()) throw new Error('not a file')
    await fsp.unlink(full)
    // remove the generated poster frame too, if any
    try { await fsp.unlink(full.replace(/\.[^.\\/]+$/, '.jpg')) } catch (e) { /* ignore */ }
    // and drop it from the index right away, otherwise a refresh shows it again
    await pruneRecordingIndex(relPath)
    await bumpRescan() // in case the recorder was mid-scan and rewrites a stale list
    ctx.status = 204
    ctx.body = ''
  } catch (e) {
    ctx.status = 404
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'Not found'
  }
  ctx.stop()
}

// ---------------------------------------------------------------------------
// reindex channel (state/control.json)
// The recorder daemon polls this one small file. The only remaining writer is
// bumpRescan(), used after a clip is deleted so the change appears within
// seconds. Keeping it on disk means the request survives a recorder restart.
// ---------------------------------------------------------------------------
function controlPath() {
  return path.join(S.configDir || '', 'control.json')
}

async function readControl() {
  try {
    const raw = await fsp.readFile(controlPath(), 'utf8')
    const j = JSON.parse(raw)
    if (j && typeof j === 'object') return j
  } catch (e) { /* nothing written yet */ }
  return { version: 1, rescan: 0 }
}

async function writeControl(ctl) {
  const p = controlPath()
  await fsp.mkdir(path.dirname(p), { recursive: true })
  await fsp.writeFile(p + '.tmp', JSON.stringify(ctl, null, 2), 'utf8')
  await fsp.rename(p + '.tmp', p)
}

// Ask the recorder to reindex its recordings folder on its next tick, so a
// deleted clip disappears within seconds instead of after the full
// recordings_scan_interval. This also closes the race where the recorder is
// part-way through a scan when a delete lands: its in-flight write could still
// list the deleted file, and this forces a corrective scan right after.
async function bumpRescan() {
  try {
    const ctl = await readControl()
    // control.json now carries only the rescan counter; drop any per-camera
    // override left over from the removed manual controls.
    delete ctl.cameras
    ctl.rescan = (Number(ctl.rescan) || 0) + 1
    await writeControl(ctl)
  } catch (e) { /* best effort: the periodic scan still corrects it */ }
}

// Serve the newest in-memory live frame for a camera. Returns 404 until the
// recorder has produced one (the browser keeps polling); an ETag lets a viewer
// poll at full rate and still get a cheap 304 when the picture has not changed.
function serveLiveFrame(ctx, camId) {
  const fr = LIVE.frames[camId]
  if (!fr) {
    ctx.status = 404
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'no live frame yet'
    ctx.stop()
    return
  }
  const etag = '"' + camId + '-' + fr.seq + '"'
  if (ctx.headers['if-none-match'] === etag) {
    ctx.status = 304
    ctx.body = ''
    ctx.stop()
    return
  }
  ctx.status = 200
  ctx.type = 'image/jpeg'
  ctx.set('Cache-Control', 'no-store')
  ctx.set('ETag', etag)
  ctx.length = fr.buf.length
  if (ctx.method !== 'HEAD') ctx.body = fr.buf
  ctx.stop()
}

async function middleware(ctx) {
  const base = S.base
  const inBase = base === '/' ? true
    : (ctx.path === base || ctx.path.startsWith(base + '/'))
  if (!inBase) return // let HFS handle it

  // /hfs-nvr  ->  /hfs-nvr/  (so relative links resolve under the folder). This
  // redirect carries no data, so it is answered before the access gate.
  if (ctx.path === base) {
    ctx.status = 301
    ctx.set('Location', (ctx.state && ctx.state.revProxyPath || '') + base + '/')
    ctx.body = ''
    ctx.stop()
    return
  }

  let rel = ctx.path.slice(base.length).replace(/^\/+/, '')
  if (!rel) rel = 'index.html'
  let segs
  try {
    segs = rel.split('/').map(s => decodeURIComponent(s))
  } catch (e) {
    ctx.status = 400; ctx.body = 'Bad path'; ctx.stop(); return
  }
  if (segs.some(s => s === '..' || s === '')) {
    ctx.status = 404; ctx.body = 'Not found'; ctx.stop(); return
  }
  const first = segs[0]

  // Access is decided PER AREA now, so the path must be understood before the
  // gate runs. A logged-in caller who may not open this area gets 403; a caller
  // not logged in at all gets 401, so the page can prompt a login.
  const area = areaFor(segs)
  if (!authorize(ctx, area)) {
    deniedArea(ctx)
    ctx.stop()
    return
  }

  const lowerSegs = segs.map(s => s.toLowerCase())
  if (lowerSegs[0] === 'logs' || lowerSegs[0] === 'storage'
      || lowerSegs.includes(CONFIG_NAME)) {
    // never expose logs, or the recorder config (anywhere in the path, in any case
    // - see the note at CONFIG_NAME)
    ctx.status = 404; ctx.body = 'Not found'; ctx.stop(); return
  }
  const relPath = segs.join(path.sep)

  // non-GET/HEAD methods: delete one recording, drive a PTZ camera, or run the
  // camera diagnostics
  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
    if (ctx.method === 'POST' && first === 'ptz') {
      await handlePtz(ctx)
    } else if (ctx.method === 'POST' && first === 'probe') {
      await handleProbe(ctx)
    } else if (ctx.method === 'POST' && first === 'scan') {
      await handleScan(ctx)
    } else if (ctx.method === 'POST' && first === 'config') {
      await handleConfig(ctx)
    } else if (ctx.method === 'DELETE' && first === 'recordings') {
      await deleteRecording(ctx, relPath)
    } else {
      ctx.status = 405
      ctx.set('Allow', 'GET, HEAD, POST, DELETE')
      ctx.type = 'text/plain; charset=utf-8'
      ctx.body = 'Method not allowed'
      ctx.stop()
    }
    return
  }

  // Live stills are served from the in-memory frame buffer (see onRecorderFrame)
  // rather than from disk, so EVERY viewer shares the same JPEG and nothing is
  // written while the camera is merely being watched. Both snap.jpg and thumb.jpg
  // are intercepted; when there is no in-memory frame yet (a standalone recorder,
  // or a camera that has not produced one) the request falls through to the file
  // on disk, which is how a standalone run still works.
  if (first === 'live' && segs.length === 3 && (segs[2] === 'snap.jpg' || segs[2] === 'thumb.jpg')
      && LIVE.frames[segs[1]]) {
    serveLiveFrame(ctx, segs[1])
    return
  }

  const headOnly = ctx.method === 'HEAD'

  // Per-request capabilities. The same URL answers differently per caller now,
  // so it is generated here rather than read from the static file on disk.
  if (first === 'state' && segs[1] === 'access.json') {
    ctx.status = 200
    ctx.type = 'application/json; charset=utf-8'
    ctx.set('Cache-Control', 'no-store')
    ctx.body = JSON.stringify(capabilities(ctx), null, 2)
    ctx.stop(); return
  }

  // dashboard static assets live in the plugin's web/ folder
  const fromWeb = path.join(WEB_DIR, relPath)
  if (within(WEB_DIR, fromWeb) && await sendFile(ctx, fromWeb, headOnly)) {
    ctx.stop(); return
  }
  // Runtime data. live/ and recordings/ may sit on an external disk -- the public
  // URL prefixes stay identical, only the filesystem root changes. The state JSON
  // always comes from the local config folder. Each branch is explicit, so
  // nothing else under the plugin storage folder is reachable over HTTP.
  const restOf = (prefix) => relPath.slice(prefix.length).replace(/^[\\/]+/, '')
  for (const [prefix, root] of [
    ['live', S.liveRoot],
    ['recordings', S.recordingsRoot],
    ['state', S.configDir], // on disk this is the config/ folder
  ]) {
    if (first !== prefix || !root) continue
    // state/ is served from an ALLOW-LIST: the same folder holds the recorder
    // config, and a filename deny-list is bypassable on a case-insensitive
    // filesystem. Only the exact files the dashboard reads are ever sent.
    if (prefix === 'state' && !SERVABLE_STATE_FILES.has(restOf(prefix).toLowerCase())) continue
    const full = path.join(root, restOf(prefix))
    if (within(root, full) && await sendFile(ctx, full, headOnly)) { ctx.stop(); return }
  }

  ctx.status = 404
  ctx.type = 'text/plain; charset=utf-8'
  ctx.body = 'Not found: /' + rel
  ctx.stop()
}
exports.middleware = middleware

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------
exports.init = api => {
  S.log = (...a) => api.log('[hfs-nvr]', ...a)
  S.setError = msg => api.setError(msg || '')
  S.storageDir = api.storageDir
  S.configPath = configFilePath(api.storageDir)
  // let the ffmpeg provider fall back to the storage folder when the plugin
  // directory itself is not writable (e.g. a read-only container image)
  ffmpegProvider.setStorageDir(api.storageDir)
  S.liveRoot = path.join(api.storageDir, 'live')
  S.recordingsRoot = path.join(api.storageDir, 'recordings')
  S.configDir = path.join(api.storageDir, 'config')
  S.stopping = false
  // make sure the bundled build for this CPU can be executed even if a folder
  // copy dropped the +x bit (spawn would otherwise fail with EACCES)
  ensureExecutable(findBundledFfmpeg())

  // Build the HFS-account gate from the api functions provided by HFS.
  // getCurrentUsername(ctx) returns '' when no user is logged in; ctxBelongsTo
  // expands groups. Both are part of the documented plugin API.
  const apiGetCurrentUsername = typeof api.getCurrentUsername === 'function'
    ? api.getCurrentUsername.bind(api) : null
  const apiCtxBelongsTo = typeof api.ctxBelongsTo === 'function'
    ? api.ctxBelongsTo.bind(api) : null
  const apiGetAccount = typeof api.getAccount === 'function'
    ? api.getAccount.bind(api) : null
  S.getUser = apiGetCurrentUsername
  S.belongs = apiCtxBelongsTo
  // The settings endpoint mostly reads and writes through HFS itself, so a value
  // saved on the setup page is indistinguishable from one saved in the admin panel.
  // The camera list is the exception: it lives in storage/config/camera_list.json,
  // not in HFS's config file, so it is read/written here instead and pushed through
  // the same apply path a normal config change takes. Read defensively: an HFS that
  // lacks one must not break plugin load.
  const apiGetConfig = typeof api.getConfig === 'function' ? api.getConfig.bind(api) : null
  const apiSetConfig = typeof api.setConfig === 'function' ? api.setConfig.bind(api) : null
  S.getConfig = apiGetConfig
    ? (key => {
        if (key !== 'cameras') return apiGetConfig(key)
        const stored = readCameraList(S.storageDir)
        if (stored.length) return stored
        // Storage not written yet (or not writable): keep using a legacy list that
        // is still in HFS's config rather than silently showing no cameras.
        const legacy = apiGetConfig('cameras')
        return Array.isArray(legacy) ? legacy : stored
      })
    : null
  S.setConfig = apiSetConfig
    ? ((key, value) => {
        if (key === 'cameras') {
          writeCameraList(S.storageDir, value)
          queueSettings(settingsValues())
          return
        }
        apiSetConfig(key, value)
      })
    : null
  S.getAccount = apiGetAccount
  S.getUsernames = typeof api.getUsernames === 'function' ? api.getUsernames.bind(api) : null
  // Administrator detection. HFS keeps `admin` on the account and lets it be
  // INHERITED through `belongs` groups (see accountCanLoginAdmin / getFromAccount
  // in HFS's perm.ts), so walk the group chain exactly as HFS does. This is the
  // bypass that guarantees the owner can always reach every page and action.
  S.isAdmin = ctx => {
    if (!apiGetCurrentUsername || !apiGetAccount) return false
    const me = apiGetCurrentUsername(ctx)
    if (!me) return false
    const start = apiGetAccount(me)
    if (!start || start.disabled) return false
    const seen = new Set()
    const q = [me]
    while (q.length) {
      const name = q.shift()
      if (!name || seen.has(name)) continue
      seen.add(name)
      const a = apiGetAccount(name)
      if (!a) continue
      if (a.admin) return true
      for (const g of a.belongs || []) q.push(g)
    }
    return false
  }
  // Move a camera list that older versions kept in HFS's config file into the
  // plugin's storage folder, and drop it from the config. Runs BEFORE the
  // subscription, so the first settings snapshot already sees the stored list.
  migrateCameraList(api)

  // Move the retired site-wide access gate into the three page audiences, once.
  // Runs BEFORE the subscription, so the first settings event already carries
  // the migrated values.
  migrateAccessScheme(api)

  // One settings snapshot, applied in full. subscribeConfig fires once per
  // setConfig() call and does NOT await its callback, so a burst - the setup page
  // saving several fields at once, or a slow ffmpeg download still in progress -
  // would otherwise start overlapping writeConfigAndRestart() runs, each rewriting
  // the recorder config and possibly restarting the recorder. queueSettings() below
  // keeps at most one run in flight and lets the newest values win, so no change is
  // lost and none is half-applied. The two `let`s must be initialised BEFORE the
  // subscription, because subscribeConfig calls the callback immediately.
  let pendingSettings = null
  let applyingSettings = false

  async function applySettings(values) {
    values = values || {}
    // The camera list is not part of HFS's config any more: take it from the
    // storage-backed getter, so a snapshot built from config defaults (cameras: [])
    // cannot blank it out.
    values.cameras = S.getConfig ? S.getConfig('cameras') : readCameraList(S.storageDir)
    S.enabled = values.recorderEnabled !== false
    S.base = normalizeBase(values.basePath)
    // keep the admin-panel "Open camera setup" link on the current web path
    exports.config.setupPage.html = setupLinkHtml(S.base)
    // One chosen folder holds the bulky trees; the JSON always stays local.
    // (recordingsDir was the old name for storageDir and is still honoured.)
    // The chosen folder gets a subfolder named after the web path, so two
    // instances (different base paths) never share live/logs/recordings.
    const roots = resolveRoots(values, S.storageDir)
    const store = S.storageDir || ''
    S.liveRoot = roots.live
    S.recordingsRoot = roots.recordings
    S.configDir = path.join(store, 'config')
    // Per-page audiences. Anything unset or unrecognised resolves to 'none',
    // so a page nobody granted stays administrator-only.
    S.pageAccess = {
      live:       { mode: parseAccessMode(values.liveAccess), users: parseUserList(values.liveUsers) },
      recordings: { mode: parseAccessMode(values.recAccess),  users: parseUserList(values.recUsers) },
      ptz:        { mode: parseAccessMode(values.ptzAccess),  users: parseUserList(values.ptzUsers) },
    }
    S.delAccess = ['inherit', 'users', 'none'].includes(values.delAccess)
      ? values.delAccess : 'inherit'
    S.delUsers = parseUserList(values.delUsers)
    await writeConfigAndRestart(api, values)
  }

  async function queueSettings(values) {
    pendingSettings = values
    if (applyingSettings) return
    applyingSettings = true
    try {
      while (pendingSettings) {
        const v = pendingSettings
        pendingSettings = null
        // A failure must not escape: subscribeConfig does not await this callback,
        // so a rejection here would be unhandled and could take HFS down.
        try { await applySettings(v) }
        catch (e) { S.log('settings: ' + ((e && e.message) || e)) }
      }
    } finally { applyingSettings = false }
  }

  // subscribe to all settings; fires immediately with current values, then on
  // every admin change. Auto-unsubscribed when HFS unloads the plugin.
  const sub = api.subscribeConfig([
    'recorderEnabled', 'basePath',
    'liveAccess', 'liveUsers', 'recAccess', 'recUsers',
    'ptzAccess', 'ptzUsers', 'delAccess', 'delUsers',
    'ffmpeg', 'ffmpegAutoInstall',
    'rtsp_transport', 'rtspTimeout', 'stallTimeout',
    'audioMode', 'retention_days', 'clipMinutes',
    'recordEncode', 'recordCrf', 'recordPreset', 'recordFps',
    'storagePick', 'storageDir', 'recordingsDir',
    'liveSnapFps', 'timezone',
  ], queueSettings)

  return {
    // Link to the NVR site inside HFS's own user panel. A function rather than a
    // plain object on purpose: HFS re-evaluates it on each GUI page load, so the
    // href tracks the "Web path" setting and toggling the option takes effect on
    // the next page load, with no extra bookkeeping. Opt-in (=== true), so an
    // unset value -- including a config saved before this option existed -- stays
    // off. Returning {} means "no sections": no script injected, no button.
    customHtml: () => api.getConfig('userPanelLink') === true
      ? { script: userPanelScript(api.getConfig('basePath')) }
      : {},
    // Asked by that script before the link is shown, so only users who are
    // actually allowed to open the NVR ever see it. The ctx here is the real
    // request context, so this is the same check the middleware applies.
    customRest: {
      nvrAccess: (_params, ctx) => authorize(ctx),
    },
    unload() {
      S.stopping = true
      if (typeof sub === 'function') sub()
      stopChild('plugin unloaded')
      // a pending PTZ stop timer must not fire into an unloaded plugin
      for (const camId of Object.keys(PTZ.moveTimer)) clearMoveWatch(camId)
      PTZ.cams = {}
      PTZ.cache = {}
      PTZ.failed = {}
      PROBE.cams = {}
      PROBE.found = {}
      S.setError('')
    },
  }
}
