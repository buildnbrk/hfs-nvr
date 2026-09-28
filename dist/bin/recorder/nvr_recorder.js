#!/usr/bin/env node
/*
 * nvr_recorder.js - HFS-NVR recorder daemon (Node.js version)
 * ============================================================================
 * Companion daemon for the HFS-NVR system. It needs ONLY the Node runtime that
 * HFS itself already ships (no Python, no npm packages) plus the ffmpeg binary
 * the plugin resolves (a config path, a system build, or the bundled download).
 *
 * Responsibilities
 *   - read a JSON config listing cameras,
 *   - launch ONE ffmpeg per camera that opens the RTSP stream a single time and
 *     fans it out to the live JPEG stills and/or SEGMENTED MP4 recording
 *     (required for cameras that allow only one RTSP session),
 *   - restart crashed streams with exponential back-off,
 *   - hot-reload the config when the file changes on disk,
 *   - publish sanitized state (written under config/, served as state/*.json) that the
 *     web dashboard reads,
 *   - prune recordings older than a retention window.
 *
 * Usage
 *   node nvr_recorder.js --config nvr_config.json
 *   node nvr_recorder.js --config nvr_config.json --check-config
 */

'use strict'

const { spawn, spawnSync } = require('child_process')
const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const crypto = require('crypto')

const APP_VERSION = '2.0.0'

const DEFAULTS = {
  tick_interval: 3,
  state_write_interval: 3,
  recordings_scan_interval: 20,
  restart_backoff_min: 10,
  restart_backoff_max: 180,
  restart_backoff_growth: 1.8,
  ffmpeg: 'ffmpeg',
  rtsp_transport: 'tcp',
  rtsp_timeout: 15,     // seconds of socket silence before ffmpeg gives up; 0 = no timeout
  stall_timeout: 90,    // seconds without video before the camera is recycled; 0 = off
  live_default: true,
  record_default: true,
  thumb_interval_seconds: 10,
  thumb_width: 640,
  // Live JPEG frames for the browser viewer: the web page simply re-requests
  // snap.jpg with a cache-buster, which works in every browser without hls.js
  // and needs no extra RTSP session (it is one more output on the same ffmpeg).
  // 0 falls back to the thumbnail cadence.
  snap_fps: 5,
  snap_width: 960,
  record_segment_seconds: 600,
  audio_mode: 'aac', // 'copy' | 'aac' | 'off'  (how to handle the camera's audio)
  retention_days: 0,
  live_subdir: 'live',
  recordings_subdir: 'recordings',
  // Absolute path for the bulky, volatile trees -- live stills, logs and
  // recordings -- so they can live on an external disk or NAS. '' keeps them inside
  // public_root. (recordings_root was the old name for this and is still read as
  // an alias, so an existing config keeps working.)
  storage_root: '',
  recordings_root: '',
  // The small JSON that the dashboard reads over HTTP. This ALWAYS stays local,
  // under public_root, even when storage_root is set -- a
  // missing external disk must not take the web UI down with it.
  config_subdir: 'config',
  state_subdir: 'state', // legacy alias for config_subdir
  logs_subdir: 'logs',
  // IANA timezone used for recording folder dates, clip filenames, log lines
  // and the state JSON. '' follows the server's own zone (often UTC inside a
  // container). The plugin also passes TZ in the spawn environment, so ffmpeg
  // inherits the same zone.
  timezone: '',
}

// camera keys that change the generated ffmpeg command
const RUNTIME_KEYS = [
  // rtsp_timeout changes the ffmpeg command line, so it must restart cameras.
  // stall_timeout is read live by the watchdog each tick, so it deliberately
  // stays out of here: tweaking it should not bounce every stream.
  'url', 'rtsp_transport', 'rtsp_timeout', 'live', 'record',
  'audio_mode',
  'extra_input_args', 'extra_record_args',
  'thumb_interval_seconds', 'thumb_width', 'snap_fps', 'snap_width',
  'record_segment_seconds',
  // globals, but folded in here so moving the storage trees restarts the
  // cameras (otherwise running ffmpegs would keep writing to the old folders)
  'storage_root', 'recordings_root',
]
// Identity/ordering keys: copied onto the spec but deliberately NOT part of
// RUNTIME_KEYS, so changing them never restarts that camera's ffmpeg.
const CAMERA_ID_KEYS = ['id', 'name', 'enabled', 'order']

// ---------------- helpers ----------------------------------------------------
// Mask camera credentials in any URL or log line. TWO shapes have to be caught,
// because cameras use both:
//   1. userinfo     rtsp://user:pass@host/...        (the standard form the plugin
//                                                    builds when Username/Password
//                                                    are set - see urlWithCreds())
//   2. path/query   .../user=admin_password=secret   (Xiongmai/iCSee-style firmware,
//                                                    which the plugin also understands
//                                                    - see credsFromUrl())
// Masking only (1) was a real leak: state/cameras.json is served to whoever can
// open the NVR site. The userinfo rule replaces the whole userinfo; each token rule
// stops at the next '&', '_' or '/', which is where these vendors delimit the next
// field. rule (2) is a display-only mask here -- the URL itself is never rewritten.
function redact(text) {
  return text ? String(text)
    .replace(/(:\/\/)[^/@\s]*@/g, '$1***@')
    .replace(/([?&_/](?:password|passwd|pwd|pass)=)[^&_\s/]*/gi, '$1***')
    .replace(/([?&_/](?:user|username|login)=)[^&_\s/]*/gi, '$1***')
    : text
}

// Pull every credential value out of a camera URL, so a log line can be scrubbed
// by LITERAL replacement (which no regex has to get right). Percent-encoded
// values are decoded first, because that is how they were written into the URL.
function credentialValues(url) {
  const s = String(url == null ? '' : url)
  const dec = v => { try { return decodeURIComponent(v) } catch (e) { return v } }
  const out = []
  // userinfo:  scheme://user:pass@host
  const um = /^[a-z][a-z0-9+.-]*:\/\/([^/@\s:]+):([^/@\s]*)@/i.exec(s)
  if (um) out.push(dec(um[1]), dec(um[2]))
  // path/query tokens:  user=...  password=...  (Xiongmai/iCSee-style firmware)
  const re = /[?&_](?:user|username|login|password|passwd|pwd|pass)=([^&_\s/]*)/gi
  let m
  while ((m = re.exec(s))) if (m[1]) out.push(dec(m[1]))
  // Very short values are dropped: replacing a 1-2 character secret everywhere
  // would mangle unrelated text, and those forms are already covered by redact().
  return out.filter(v => v && v.length >= 3)
}

// Make a line of ffmpeg output safe to write to the on-disk camera log. ffmpeg
// quotes the input URL in shapes a single regex may miss, so this removes the
// exact URL, its already-masked form, and every credential value parsed out of it
// by literal replacement, then runs redact() for anything left (a login shape this
// function could not parse). Belt and braces: the log is local, but a password
// sitting in it is still a password on disk.
function scrubLog(text, url) {
  let t = String(text == null ? '' : text)
  const secrets = [url, redact(url)].concat(credentialValues(url))
  for (const sec of secrets) if (sec) t = t.split(sec).join('***')
  return redact(t)
}

// scheme://host only -- no userinfo, no path, no query. A log line can then say
// WHICH address was used without ever being able to contain a login: a
// Xiongmai-style password lives in the PATH, so the path has to go as well as the
// userinfo. Falls back to a bare placeholder when the URL does not parse.
function safeUrlForLog(url) {
  try {
    const u = new URL(String(url))
    return u.protocol + '//' + u.host
  } catch (e) { return '<camera-url>' }
}

// Turn ffmpeg's own complaint into a short sentence for the dashboard. The camera
// log's first line is our own "cmd: ..." entry (the URL in it is reduced to
// scheme://host by safeUrlForLog(), so it carries no credential); readLastError()
// drops it anyway as it is the invocation, not a failure reason. Everything that
// survives is passed through redact() once more, because this text is published in
// state/cameras.json, which is served to whoever can open the NVR site.
function friendlyError(lines) {
  const all = lines.join('\n')
  const has = re => re.test(all)
  if (has(/Operation not permitted/i)) return 'Camera refused the connection — it may allow only one client at a time'
  if (has(/401|Unauthorized/i)) return 'Camera rejected the username or password'
  if (has(/404|Not Found/i)) return 'Stream path not found — check the camera URL'
  if (has(/Connection refused/i)) return 'Camera refused the connection — check the IP and port'
  if (has(/timed out|No route to host|Network is unreachable/i)) return 'Camera unreachable on the network'
  if (has(/pcm_alaw|pcm_mulaw|not currently supported in container/i))
    return 'Camera audio format not supported in MP4 — set Audio stream to Convert to AAC'
  if (has(/No space left on device/i)) return 'Disk is full — free space to resume recording'
  if (has(/Invalid data found|could not find codec parameters/i)) return 'Unrecognised stream — not a valid video source'
  if (has(/Input\/output error/i)) return 'Disk or I/O error while writing'
  if (has(/Permission denied/i)) return 'Permission denied — check the storage folder'
  if (has(/Conversion failed/i)) return 'Encoding failed — see the camera log for details'
  // nothing recognised: ffmpeg prints the specific cause last
  const last = redact(lines[lines.length - 1] || '').trim()
  return last.length > 160 ? last.slice(0, 157) + '...' : last
}

// Read the tail of a camera log and extract a reportable reason. The file is
// opened 'w' at spawn, so it holds only the most recent attempt.
const ERROR_TAIL_BYTES = 8192
function readLastError(logPath) {
  if (!logPath) return ''
  let text = ''
  try {
    const fd = fs.openSync(logPath, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const start = Math.max(0, size - ERROR_TAIL_BYTES)
      const buf = Buffer.allocUnsafe(size - start)
      const n = fs.readSync(fd, buf, 0, buf.length, start)
      text = buf.subarray(0, n).toString('utf8')
    } finally { fs.closeSync(fd) }
  } catch (e) { return '' }
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('cmd:'))
  return lines.length ? friendlyError(lines) : ''
}
function localISO(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// Remove absolute filesystem paths from any text that is published over HTTP.
// state/ is served to anyone who can open the NVR site, so a Node error message
// ("ENOENT: no such file or directory, open '/var/lib/hfs/.../nvr_config.json'")
// would otherwise leak the server layout for free.
function scrubPaths(text) {
  let t = String(text == null ? '' : text)
  const roots = [S.configPath, S.paths && S.paths.public_root, S.externalRoot]
  for (const p of roots) if (p) t = t.split(p).join('<path>')
  return t
}
// Accept only a zone Node recognises (an IANA name, or 'UTC'); anything blank
// or unknown falls back to '' = "use the server's own zone".
function validTimezone(tz) {
  const s = String(tz == null ? '' : tz).trim()
  if (!s) return ''
  try { new Intl.DateTimeFormat('en-US', { timeZone: s }); return s }
  catch (e) { return '' }
}
// What this process is actually running in, for health.json and the log line.
function timezoneInfo() {
  let zone = ''
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch (e) { /* no ICU data */ }
  return { zone, offsetMin: -new Date().getTimezoneOffset(), tzEnv: process.env.TZ || '' }
}
// minutes east of UTC -> '+HH:MM' / '-HH:MM'
function fmtOffset(min) {
  const sign = min < 0 ? '-' : '+'
  const a = Math.abs(min)
  return sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0')
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex')
}
function mkdirp(p) { return fsp.mkdir(p, { recursive: true }) }
async function atomicWrite(p, data) {
  const tmp = p + '.tmp'
  await mkdirp(path.dirname(p))
  // 0600: state JSON is not secret, but nothing here needs to be world-readable
  // and the same helper writes files that follow the recorder config's folder.
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  await fsp.rename(tmp, p)
}
function parseSegTime(name) {
  const m = /_(\d{6})\.mp4$/.exec(name)
  if (!m) return null
  const t = m[1]
  return `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`
}

// ---------------- runtime state ----------------------------------------------
const S = {
  configPath: '',
  cfg: null,
  paths: {},
  camState: {},          // cam_id -> { spec, key, proc:handle } (handle from spawnCamera)
  controlRescan: 0,      // rescan counter published in state/control.json
  rescanSeen: 0,         // rescan counter already honoured
  lastError: {},         // cam_id -> friendly reason it last failed (for the UI)
  cfgKey: { mtime: 0, size: -1, hash: '' },
  configValid: true,
  configError: '',
  lastStateWrite: 0,
  lastRecScan: 0,
  startedAt: Date.now(),
  stop: false,
  ffmpegVersion: '',
  logFile: null,
  // Frame relay: the HFS plugin supervises us and wants the live stills kept in
  // MEMORY instead of on disk. When set, the snapshot output is streamed to
  // STDOUT as MJPEG and human-readable logging moves to stderr, so the two never
  // mix on the same pipe.
  frameRelay: false,
  lastFrameAt: {},   // cam_id -> ms timestamp of the newest relayed frame
}

function log(...a) {
  const line = `${localISO()} ${a.join(' ')}`
  // In frame-relay mode stdout carries the live JPEG stream to the plugin, so
  // every human-readable line goes to stderr instead (a log line on stdout would
  // corrupt the binary frame protocol).
  if (S.frameRelay) { try { process.stderr.write(line + '\n') } catch (e) { /* ignore */ } }
  else console.log(line)
  if (S.logFile) { try { S.logFile.write(line + '\n') } catch (e) { /* ignore */ } }
}

// ---------------- config ------------------------------------------------------
function buildConfig(data) {
  if (!data || typeof data !== 'object') throw new Error('config root must be a JSON object')
  if (typeof data.public_root !== 'string' || !data.public_root)
    throw new Error("missing string field 'public_root'")
  if (!Array.isArray(data.cameras)) throw new Error("'cameras' must be an array")
  const merged = { ...DEFAULTS }
  for (const k of Object.keys(data)) {
    if (k in DEFAULTS || k === 'public_root' || k === 'config_title' || k === 'ffmpeg')
      merged[k] = data[k]
  }
  merged.timezone = validTimezone(merged.timezone)
  const cams = []
  const seenIds = new Set()
  data.cameras.forEach((c, i) => {
    if (!c || typeof c !== 'object') throw new Error(`cameras[${i}] must be an object`)
    for (const f of ['id', 'name', 'url'])
      if (typeof c[f] !== 'string' || !c[f].trim()) throw new Error(`cameras[${i}] is missing string field '${f}'`)
    // The id becomes a folder name (live/<id>, recordings/<id>), so a path
    // separator or '..' would let a config escape the storage tree. The plugin
    // slugs ids before writing them, but this file can be hand-edited, so refuse
    // anything unsafe here rather than trusting the writer.
    if (/[\\/]/.test(c.id) || c.id.includes('..'))
      throw new Error(`cameras[${i}] has an unsafe 'id' (a path separator or '..'): ${c.id}`)
    if (seenIds.has(c.id)) throw new Error("camera 'id' values must be unique")
    seenIds.add(c.id)
    const spec = { ...merged }
    for (const k of Object.keys(c)) {
      if (k in DEFAULTS || RUNTIME_KEYS.includes(k) || CAMERA_ID_KEYS.includes(k))
        spec[k] = c[k]
    }
    spec._index = i
    cams.push(spec)
  })
  merged.cameras = cams
  return merged
}

function loadConfig(quiet) {
  const raw = fs.readFileSync(S.configPath, 'utf8')
  const cfg = buildConfig(JSON.parse(raw)) // may throw
  S.cfg = cfg
  S.configValid = true
  S.configError = ''
  // Apply the configured timezone to THIS process before any timestamp is made
  // (recording folders, clip filenames, state JSON, log lines). The plugin also
  // passes TZ in the spawn environment; setting it here keeps the daemon correct
  // when it is started by hand. Child ffmpeg processes inherit it too.
  if (cfg.timezone) process.env.TZ = cfg.timezone
  resolvePaths(cfg)
  const st = fs.statSync(S.configPath)
  S.cfgKey = { mtime: st.mtimeMs, size: st.size, hash: sha1(raw) }
  if (!quiet) {
    log(`config loaded: ${cfg.cameras.length} camera(s), public_root=${S.paths.public_root}`)
    log(S.externalRoot
      ? `storage: live=${S.paths.live} logs=${S.paths.logs} recordings=${S.paths.recordings} (external ${S.externalRoot}); config=${S.paths.state}`
      : `storage: everything under ${S.paths.public_root}, config=${S.paths.state}`)
    const ti = timezoneInfo()
    log(`timezone: ${ti.zone || 'unknown'} (UTC${fmtOffset(ti.offsetMin)}${cfg.timezone ? ', configured' : ', server default'})`)
    log(`live stills: ${S.frameRelay ? 'in memory (relayed to the plugin; nothing written to disk)' : 'written to disk (standalone run)'}`)
  }
  return cfg
}

// Where recorder.log lives. This has to work BEFORE resolvePaths() runs, because
// the log file is opened while the config is still being validated -- and it must
// agree with S.paths.logs, or recorder.log would sit locally while the per-camera
// logs went to the external disk.
function logsDirFor(cfg) {
  const ext = String(cfg.storage_root || cfg.recordings_root || '').trim()
  const base = ext ? path.resolve(ext) : path.resolve(cfg.public_root)
  return path.join(base, cfg.logs_subdir || 'logs')
}

function resolvePaths(cfg) {
  // live stills, logs and recordings may live on a separate volume. The small JSON
  // (state) always stays under public_root, so the dashboard keeps working even
  // when that volume is not mounted.
  const extRaw = String(cfg.storage_root || cfg.recordings_root || '').trim()
  const ext = extRaw ? path.resolve(extRaw) : ''
  const pub = path.resolve(cfg.public_root)
  const sub = (name) => (ext ? path.join(ext, name) : path.join(pub, name))
  S.paths = {
    public_root: pub,
    live: sub(cfg.live_subdir),
    recordings: sub(cfg.recordings_subdir),
    logs: logsDirFor(cfg),
    state: path.join(pub, cfg.config_subdir || cfg.state_subdir || 'config'),
  }
  S.externalRoot = ext
}

async function ensureDirs() {
  for (const [name, p] of Object.entries(S.paths)) {
    // Nothing is written under live/ while the stills are relayed in memory, so
    // there is no reason to create it. A standalone run still needs it.
    if (name === 'live' && S.frameRelay) continue
    await mkdirp(p)
  }
}

// Clear leftovers from an older build at startup. HLS is no longer produced at
// all, so any seg_*.ts / *.m3u8 under live/ is stale; JPEGs are stale only when
// the stills are relayed in memory (a standalone run still writes snap.jpg /
// thumb.jpg there). This runs for every camera, including disabled or broken
// ones that never spawn an ffmpeg of their own.
async function pruneStaleLiveFiles() {
  try {
    for (const cam of await fsp.readdir(S.paths.live)) {
      const dir = path.join(S.paths.live, cam)
      const st = await fsp.stat(dir).catch(() => null)
      if (!st || !st.isDirectory()) continue
      for (const name of await fsp.readdir(dir)) {
        const stale = /\.(ts|m3u8)$/i.test(name) || (S.frameRelay && /\.jpe?g$/i.test(name))
        if (!stale) continue
        try { await fsp.unlink(path.join(dir, name)) } catch (e) { /* ignore */ }
      }
    }
  } catch (e) { /* live/ may not exist yet */ }
}

// The HFS plugin asks for an immediate reindex by bumping a counter in
// state/control.json (used after a clip is deleted). Putting the request on
// disk means it survives a recorder or HFS restart, and polling the tiny file
// once per tick is cheaper and more robust than an IPC channel.
function controlPath() {
  return path.join(S.paths.state || '', 'control.json')
}
function loadControl() {
  try {
    const j = JSON.parse(fs.readFileSync(controlPath(), 'utf8'))
    S.controlRescan = Number(j && j.rescan) || 0
  } catch (e) {
    S.controlRescan = 0 // nothing requested yet (or unreadable)
  }
}

function configChanged() {
  try {
    const st = fs.statSync(S.configPath)
    if (st.mtimeMs !== S.cfgKey.mtime || st.size !== S.cfgKey.size) return true
    const raw = fs.readFileSync(S.configPath, 'utf8')
    return sha1(raw) !== S.cfgKey.hash
  } catch (e) { return true }
}

// ---------------- wanted / keys ------------------------------------------------
function keyFor(spec) {
  const sub = {}
  for (const k of RUNTIME_KEYS) sub[k] = spec[k]
  return JSON.stringify(sub)
}
function wanted(spec, role) {
  if (spec.enabled === false) return false
  if (role === 'live') return spec.live === false ? false : spec.live_default !== false
  // Recording is driven purely by the admin config; it runs until disabled.
  return spec.record === false ? false : spec.record_default !== false
}

// Live snapshot rate for this camera; 0 disables the fast snap.jpg output, so the
// thumbnail cadence is used instead (a disk still on a standalone run, or relayed).
function snapFpsFor(spec) {
  const n = Number(spec.snap_fps != null ? spec.snap_fps : S.cfg.snap_fps)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// Age in seconds of the newest live frame (a disk still, or a relayed frame held in
// memory), or null if none exists yet.
function liveFrameAge(spec) {
  // In frame-relay mode the stills live in the parent's memory, not on disk, so
  // their freshness comes from the frame stream (see relayLiveFrame). This holds
  // whatever the configured rate, because relay always emits a stream.
  if (S.frameRelay) {
    const t = S.lastFrameAt[spec.id]
    if (t) return (Date.now() - t) / 1000
  }
  let best = null
  for (const name of ['snap.jpg', 'thumb.jpg']) {
    try {
      const st = fs.statSync(path.join(S.paths.live, spec.id, name))
      const age = (Date.now() - st.mtimeMs) / 1000
      if (best === null || age < best) best = age
    } catch (e) { /* not written yet */ }
  }
  return best
}

// Is video ACTUALLY flowing? An ffmpeg process can sit there alive, connected,
// and producing nothing -- so "the process is up" is not the same as "the
// camera works". This is what keeps the dashboard honest.
function framesAreFresh(spec) {
  const age = liveFrameAge(spec)
  if (age === null) return false
  const snapFps = snapFpsFor(spec)
  const thumbInt = Number(spec.thumb_interval_seconds || S.cfg.thumb_interval_seconds) || 10
  const win = snapFps > 0 ? Math.max(5, 3 / snapFps) : Math.max(15, thumbInt * 2)
  return age <= win
}

// Decide how to handle the camera's audio stream. Many cameras send PCM A-law
// (pcm_alaw), which cannot be muxed into MP4 -- recording aborts at the output
// header with "Could not find tag for codec pcm_alaw" and the camera shows as
// offline. Defaults to 'aac' so A-law/PCM cameras just work; returns 'copy' to
// keep the source audio as-is when the camera already sends a container-friendly
// codec, or '' to drop audio.
function audioCodecFor(spec) {
  const mode = spec.audio_mode || S.cfg.audio_mode || 'aac'
  if (mode === 'copy') return 'copy'
  if (mode === 'off' || mode === 'none') return ''
  return 'aac'
}

// ---------------- ffmpeg process management ------------------------------------
function logFileName(camId, role) {
  const safe = String(camId).replace(/[^A-Za-z0-9_.-]+/g, '_') || 'cam'
  return `${safe}_${role}.log`
}

// Build ONE ffmpeg command that opens the camera stream a single time and fans
// it out to whichever outputs are wanted: the live JPEG stills and/or
// segmented MP4 recording. This is important: many cameras only allow one RTSP
// session per stream, so the old model (a separate ffmpeg for live and another
// for recording = two connections) could never record while live was playing;
// the second connection was refused with "Operation not permitted".
function buildCmd(spec, base, camLiveDir, wantLive, wantRec) {
  const aCodec = audioCodecFor(spec)
  const audioMap = aCodec ? ['-map', '0:a:0?', '-c:a', aCodec] : []
  const cmd = [...base]

  if (wantLive) {
    // The live output is the browser's JPEG slide show and nothing else. The HLS
    // rendition that used to be written here was never consumed by the dashboard
    // (a plain TS playlist no page played), yet it wrote a copied segment to disk
    // every couple of seconds for every Live camera. Dropping it leaves the
    // recordings and their poster thumbnails as the only things written to disk.
    // A standalone run needs the directory for its snap.jpg / thumb.jpg.
    if (!S.frameRelay) fs.mkdirSync(camLiveDir, { recursive: true })
    // Live snapshots for the browser. In frame-relay mode (the HFS plugin runs
    // us) the JPEGs are STREAMED to stdout and NEVER written to disk -- at all,
    // even when snapshots are "off": the plugin keeps the newest frame per camera
    // in memory and serves it for both the snap and the thumb URL. A standalone
    // run keeps the old behaviour of writing snap.jpg (or thumb.jpg, the fallback
    // when the snapshot rate is 0).
    const snapFps = snapFpsFor(spec)
    const snapW = Number(spec.snap_width || S.cfg.snap_width) || 960
    const thumbInt = Number(spec.thumb_interval_seconds || S.cfg.thumb_interval_seconds)
    const thumbW = Number(spec.thumb_width || S.cfg.thumb_width)
    if (S.frameRelay) {
      cmd.push(
        '-map', '0:v:0',
        '-vf', snapFps > 0 ? `fps=${snapFps},scale=${snapW}:-2`
                           : `fps=1/${thumbInt},scale=${thumbW}:-2`,
        '-q:v', '6',
        '-f', 'image2pipe', '-c:v', 'mjpeg', '-',
      )
    } else if (snapFps > 0) {
      cmd.push(
        '-map', '0:v:0',
        '-vf', `fps=${snapFps},scale=${snapW}:-2`,
        '-q:v', '6',
        // atomic_writing writes to a temporary file and renames it into place,
        // so a browser reading the still at this instant can never receive a
        // truncated JPEG.
        '-f', 'image2', '-update', '1', '-atomic_writing', '1',
        path.join(camLiveDir, 'snap.jpg'),
      )
    } else {
      cmd.push(
        '-map', '0:v:0',
        '-vf', `fps=1/${thumbInt},scale=${thumbW}:-2`,
        '-f', 'image2', '-update', '1', '-atomic_writing', '1',
        path.join(camLiveDir, 'thumb.jpg'),
      )
    }
  }

  if (wantRec) {
    // Segments are written straight into <cam>/ and carry their OWN date in the
    // file name. That is what lets ONE ffmpeg run across midnight: when the
    // segment muxer rolls over it simply opens the next file, stamped with the
    // new date. The old design baked the day into a FOLDER at spawn time, which
    // forced a restart at midnight -- and killing ffmpeg mid-segment left the
    // clip truncated and unplayable (an MP4 with no moov atom), which is exactly
    // the "recordings get cut off at midnight" symptom.
    const recDir = path.join(S.paths.recordings, spec.id)
    fs.mkdirSync(recDir, { recursive: true })
    const segTime = Number(spec.record_segment_seconds || S.cfg.record_segment_seconds)
    const token = String(Math.floor(Date.now() / 1000))
    cmd.push(
      '-map', '0:v:0', ...audioMap, '-c:v', 'copy',
      ...(spec.extra_record_args || []),
      '-f', 'segment',
      '-reset_timestamps', '1',
      '-segment_time', String(segTime),
      '-segment_format', 'mp4',
      '-strftime', '1',
      path.join(recDir, `${token}_%Y-%m-%d_%H%M%S.mp4`),
    )
  }
  return cmd
}

// Which socket-timeout option does the ffmpeg IN USE understand for RTSP inputs?
// Releases disagree on the spelling (-stimeout was renamed -timeout), and an
// option the binary does not know makes it reject the whole command line and exit
// at once -- taking every camera down -- so we ask instead of guessing. A build
// that knows neither gets no flag at all: that is the pre-existing behaviour, and
// the stall watchdog still recovers a stuck camera, just more slowly than a
// socket timeout would. Cached per binary path.
let probedBinary = null
let probedTimeoutOption = ''
function rtspTimeoutOption() {
  const bin = String(S.cfg.ffmpeg || 'ffmpeg')
  if (probedBinary === bin) return probedTimeoutOption
  probedBinary = bin
  probedTimeoutOption = ''
  try {
    const r = spawnSync(bin, ['-hide_banner', '-h', 'demuxer=rtsp'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true })
    const out = String((r && r.stdout) || '')
    // match the option line itself, so "-listen_timeout" cannot be mistaken for it
    if (/^\s+-timeout\s/m.test(out)) probedTimeoutOption = '-timeout'
    else if (/^\s+-stimeout\s/m.test(out)) probedTimeoutOption = '-stimeout'
  } catch (e) { /* leave empty: run without a timeout */ }
  log(probedTimeoutOption
    ? `ffmpeg socket timeout via ${probedTimeoutOption}`
    : 'ffmpeg socket timeout not supported by this build (running without one)')
  return probedTimeoutOption
}

// The MJPEG snapshot stream is a run of concatenated JPEGs with no framing, so
// we split it on the SOI/EOI markers and keep only the newest frame. Any number
// of browsers is served from that single in-memory frame.
const JPEG_SOI = Buffer.from([0xFF, 0xD8])
const JPEG_EOI = Buffer.from([0xFF, 0xD9])

// Record that a fresh frame arrived (so the stall watchdog stays accurate even
// when frames are dropped) and, when relaying, push it to the plugin on stdout
// as: [uint32 camIdLen][camId][uint32 jpegLen][jpeg].
function relayLiveFrame(camId, jpg) {
  S.lastFrameAt[camId] = Date.now()
  if (!S.frameRelay) return
  try {
    // Drop rather than block if the parent is behind; freshness is recorded
    // above, so supervision does not depend on every frame getting through.
    if (process.stdout.writableLength > 4 * 1024 * 1024) return
    const id = Buffer.from(String(camId), 'utf8')
    const hdr = Buffer.allocUnsafe(8 + id.length)
    hdr.writeUInt32BE(id.length, 0)
    id.copy(hdr, 4)
    hdr.writeUInt32BE(jpg.length, 4 + id.length)
    process.stdout.write(hdr)
    process.stdout.write(jpg)
  } catch (e) { /* parent gone: keep recording regardless */ }
}

// Returns a chunk handler that extracts complete JPEGs from the ffmpeg stdout
// stream. Keeps a small carry-over buffer for frames split across chunks.
function makeFrameSplitter(camId) {
  let buf = Buffer.alloc(0)
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    let consumed = 0
    for (;;) {
      const soi = buf.indexOf(JPEG_SOI, consumed)
      if (soi < 0) break
      const eoi = buf.indexOf(JPEG_EOI, soi + 2)
      if (eoi < 0) break
      relayLiveFrame(camId, buf.subarray(soi, eoi + 2))
      consumed = eoi + 2
    }
    if (consumed > 0) buf = buf.subarray(consumed)
    if (buf.length > 8 * 1024 * 1024) buf = Buffer.alloc(0)   // runaway guard
  }
}

// Start the single ffmpeg for a camera. wantLive / wantRec decide which outputs
// are included, but only ONE RTSP connection is opened regardless of toggles.
function spawnCamera(spec, restarts = 0) {
  const camId = spec.id
  const url = spec.url
  const isRtsp = /^rtsps?:\/\//i.test(url)
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  // Socket timeout, so a dead camera makes ffmpeg EXIT instead of blocking for
  // ever on a half-open connection (camera rebooted, cable pulled, Wi-Fi dropped,
  // router NAT idle timeout). Without it the process stays alive and silent, and
  // nothing in the supervision loop can tell it apart from a healthy one -- which
  // is why a stalled camera used to need a full HFS restart.
  // The option name is ASKED OF THE BINARY (see rtspTimeoutOption) and the value
  // is MICROSECONDS; the option applies only to RTSP inputs, which is all this
  // plugin records. Note the deliberate omission of the generic -rw_timeout:
  // builds exist that reject it, and rejecting any flag kills the whole command.
  const ioTimeout = Number(spec.rtsp_timeout ?? S.cfg.rtsp_timeout) || 0
  if (isRtsp)
    base.push('-rtsp_transport', spec.rtsp_transport || S.cfg.rtsp_transport)
  if (ioTimeout > 0 && isRtsp) {
    const timeoutOpt = rtspTimeoutOption()
    if (timeoutOpt)
      base.push(timeoutOpt, String(Math.round(ioTimeout * 1e6)))
  }
  base.push(...(spec.extra_input_args || []), '-i', url)

  const wantLive = wanted(spec, 'live')
  const wantRec = wanted(spec, 'record')
  const camLiveDir = path.join(S.paths.live, camId)
  const cmd = buildCmd(spec, base, camLiveDir, wantLive, wantRec)

  // single stderr log; prefer the record log when recording so mux/codec errors
  // for the mp4 output land where users look for them
  const logPath = path.join(S.paths.logs, logFileName(camId, wantRec ? 'rec' : 'live'))
  const handle = {
    proc: null,
    wantLive,
    wantRec,
    startedAt: Date.now(),
    nextTry: 0,
    restarts,          // consecutive failures carried over so we truly back off
    lastExit: null,
    logPath,           // so a failure can be explained from the log later
  }
  // ffmpeg echoes the input URL -- including the camera password -- in its own
  // error output, not only in the command line we build. So stderr is piped
  // through us and redacted line by line BEFORE anything touches the disk.
  // The parent must keep draining the pipe; we do, and with -loglevel error the
  // volume is tiny.
  // 0600: the camera log can name the camera, its paths and ffmpeg's own view of
  // the stream, so keep it owner-only.
  try { fs.writeFileSync(logPath, '', { mode: 0o600 }) } catch (e) { /* the log is best effort */ }
  const writeLog = (text) => {
    if (!text) return
    try { fs.appendFileSync(logPath, text) } catch (e2) { /* ignore */ }
  }

  log(`camera '${camId}' starting (live=${wantLive} rec=${wantRec}): ${safeUrlForLog(url)}`)
  try {
    const proc = spawn(S.cfg.ffmpeg, cmd, {
      cwd: S.paths.public_root,
      windowsHide: true,
      // stdout carries the MJPEG snapshot stream when frame relay is on; stderr
      // is always piped so ffmpeg's own errors can be redacted before they land
      // in the camera log.
      stdio: ['ignore', S.frameRelay ? 'pipe' : 'ignore', 'pipe'],
    })
    handle.proc = proc
    if (S.frameRelay && proc.stdout) {
      proc.stdout.on('data', makeFrameSplitter(camId))
    }

    // scrub per COMPLETE line, so a credential split across two chunks cannot
    // slip through and no URL (nor any credential taken from it) is ever persisted
    let pending = ''
    const flush = (text) => { if (text) writeLog(scrubLog(text, url)) }
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', chunk => {
      pending += chunk
      let nl
      while ((nl = pending.indexOf('\n')) >= 0) {
        flush(pending.slice(0, nl + 1))
        pending = pending.slice(nl + 1)
      }
      // never let a pathological single line grow without bound
      if (pending.length > ERROR_TAIL_BYTES * 2) { flush(pending + '\n'); pending = '' }
    })
    proc.stderr.on('end', () => { flush(pending); pending = '' })

    proc.on('error', err => {
      log(`camera '${camId}' ffmpeg spawn error: ${err && err.message}`)
      if (handle.proc === proc) {
        handle.proc = null
        handle.lastExit = 'spawn-error'
        S.lastError[camId] = 'ffmpeg could not be started — check the ffmpeg path in the plugin settings'
        handle.nextTry = Date.now() + S.cfg.restart_backoff_min * 1000
      }
    })
    // The command line, with the input URL reduced to scheme://host rather than a
    // regex-masked copy: no masking rule has to be right for the file to be safe,
    // and the host still says which camera address was used. Other arguments pass
    // through redact() in case an extra_input_args entry carries a URL of its own.
    writeLog(`cmd: ${cmd.map(a => (a === url ? safeUrlForLog(url) : redact(a))).join(' ')}\n`)
  } catch (e) {
    handle.proc = null
    handle.lastExit = 'spawn-error'
    handle.nextTry = Date.now() + S.cfg.restart_backoff_min * 1000
    log(`camera '${camId}' failed to start ffmpeg: ${e && e.message}`)
  }
  return handle
}

async function stopHandle(handle) {
  if (!handle) return
  const p = handle.proc
  if (p) {
    if (p.exitCode === null && p.signalCode === null) {
      // ffmpeg finalizes the segment it is writing (writes the MP4 moov atom)
      // only when it is allowed to shut down; SIGKILLing it leaves that clip
      // truncated and unplayable. Ask politely and give it real time to finish,
      // and say so in the log if it ever has to be forced.
      try { p.kill('SIGTERM') } catch (e) { /* ignore */ }
      await Promise.race([new Promise(r => p.once('exit', r)), sleep(15000)])
      if (p.exitCode === null && p.signalCode === null) {
        log('ffmpeg did not exit within 15s of SIGTERM; forcing it (the clip being written may be truncated)')
        try { p.kill('SIGKILL') } catch (e) { /* ignore */ }
      }
    }
  }
  handle.proc = null
}

async function stopCamera(camId, reason) {
  const st = S.camState[camId]
  if (!st) return
  delete S.camState[camId]
  if (st.proc) {
    log(`camera '${camId}' stop (${reason})`)
    await stopHandle(st.proc)
    st.proc = null
  }
}

// Record one failure and schedule the next attempt, so the exit path and the
// stall watchdog share exactly the same back-off. A process that ran for a while
// counts as a fresh failure, otherwise one bad day could build an enormous delay.
function noteFailure(handle) {
  if (Date.now() - handle.startedAt >= 60000)
    handle.restarts = 0
  handle.restarts += 1
  const backoff = Math.min(
    S.cfg.restart_backoff_max,
    S.cfg.restart_backoff_min * Math.pow(S.cfg.restart_backoff_growth, handle.restarts - 1),
  )
  handle.nextTry = Date.now() + backoff * 1000
  return backoff
}

// Seconds this camera has been without video while it should be receiving some,
// otherwise 0 (healthy, or the watchdog is off). Only live cameras have frames
// to judge -- a recording-only camera produces none by design, so it is exempt
// from the watchdog and relies on the socket timeouts instead. When no frame
// exists at all (still connecting, or never connected) the process uptime is
// used, so a camera that connects but never delivers is recycled too.
function stalledSeconds(spec, handle) {
  if (!wanted(spec, 'live')) return 0
  const limit = Number(spec.stall_timeout ?? S.cfg.stall_timeout) || 0
  if (limit <= 0) return 0
  if (framesAreFresh(spec)) return 0
  const age = liveFrameAge(spec)
  const stalled = age === null
    ? (Date.now() - (handle.startedAt || Date.now())) / 1000
    : age
  // Never judge a camera before at least one still could plausibly have arrived.
  // A slow still cadence (snapshots off -> one frame every 10s, and ffmpeg does
  // not emit even the first one until ~1.5 intervals) would otherwise be declared
  // stalled and restarted in a loop before it ever produced a picture.
  const snapFps = snapFpsFor(spec)
  const interval = snapFps > 0
    ? 1 / snapFps
    : (Number(spec.thumb_interval_seconds || S.cfg.thumb_interval_seconds) || 10)
  const grace = Math.max(limit, interval * 2)
  return stalled >= grace ? stalled : 0
}

async function reconcile() {
  if (!S.configValid) {
    for (const camId of Object.keys(S.camState)) await stopCamera(camId, 'config invalid')
    return
  }
  const desired = new Set(S.cfg.cameras.map(c => c.id))

  // remove cameras no longer in config
  for (const camId of Object.keys(S.camState)) {
    if (!desired.has(camId)) await stopCamera(camId, 'removed from config')
  }

  for (const spec of S.cfg.cameras) {
    const camId = spec.id
    const key = keyFor(spec)
    let st = S.camState[camId]
    if (!st || st.key !== key) {
      if (st) { log(`camera '${camId}' settings changed -> restarting`); await stopCamera(camId, 'settings changed') }
      st = { spec, key, proc: null }
      S.camState[camId] = st
    }
    st.spec = spec

    const enabled = spec.enabled !== false
    const wantLive = wanted(spec, 'live')
    const wantRec = wanted(spec, 'record')
    if (!enabled || (!wantLive && !wantRec)) {
      if (st.proc) { await stopHandle(st.proc); st.proc = null }
      continue
    }

    let handle = st.proc

    // No midnight restart any more: each segment carries its own date in the
    // file name (see buildCmd), so one ffmpeg rolls cleanly from one day into the
    // next and is never killed mid-clip just because the calendar changed.
    if (!handle || !handle.proc) {
      const now = Date.now()
      if (handle && now < handle.nextTry) continue // still in back-off
      // Carry the failure count forward, otherwise every retry restarts at zero
      // and the back-off never grows past the second step (it used to retry a
      // permanently-broken camera every ~21s for ever instead of easing out to
      // the 3-minute cap).
      st.proc = spawnCamera(spec, (handle && handle.restarts) || 0)
      continue
    }
    // running? check unexpected exit
    const p = handle.proc
    // How long this camera has gone without video (0 when healthy or not
    // applicable). Computed once and used by the stall branch below.
    const stalledSec = stalledSeconds(spec, handle)
    if (p.exitCode !== null || p.signalCode !== null) {
      const code = p.exitCode !== null ? p.exitCode : `signal:${p.signalCode}`
      log(`camera '${camId}' process exited (code=${code})`)
      handle.proc = null
      handle.lastExit = code
      // explain the failure on the dashboard (never the cmd line: it has creds)
      S.lastError[camId] = readLastError(handle.logPath)
        || (p.signalCode ? `camera process was killed (${p.signalCode})` : '')
      const backoff = noteFailure(handle)
      if (handle.restarts === 1) {
        // try once right away, some cameras are just slow; keep the counter on
        // the new handle so a second immediate failure falls into back-off
        st.proc = spawnCamera(spec, handle.restarts)
        log(`camera '${camId}' immediate retry (attempt ${handle.restarts})`)
      } else {
        log(`camera '${camId}' backing off ${Math.round(backoff)}s (${handle.restarts} consecutive failures)`)
      }
    } else if (stalledSec) {
      // Connected but silent: a camera can hold the RTSP session open and simply
      // stop sending frames. Nothing errors out, so the process would sit there
      // for ever while the dashboard said CONNECTING. Recycle it and let the
      // normal back-off drive the retries -- no HFS restart needed.
      log(`camera '${camId}' no video for ${Math.round(stalledSec)}s -> restarting`)
      S.lastError[camId] = `No video for ${Math.round(stalledSec)}s — restarting the stream`
      await stopHandle(handle)
      handle.lastExit = 'stalled'
      const backoff = noteFailure(handle)
      if (handle.restarts === 1) {
        // was healthy until now, so retry at once instead of waiting
        st.proc = spawnCamera(spec, handle.restarts)
        log(`camera '${camId}' immediate retry after stall (attempt ${handle.restarts})`)
      } else {
        log(`camera '${camId}' stalled, backing off ${Math.round(backoff)}s (${handle.restarts} consecutive failures)`)
      }
    } else if (S.lastError[camId] && (Date.now() - handle.startedAt) > 30000) {
      // stayed up long enough to count as healthy again: drop the stale reason
      delete S.lastError[camId]
    }
  }
}

// ---------------- state publishing ---------------------------------------------
function cameraStatus(st) {
  const spec = st.spec
  const enabled = spec.enabled !== false
  const wantLive = wanted(spec, 'live')
  const wantRec = wanted(spec, 'record')
  const h = st.proc
  const running = !!(h && h.proc && h.proc.exitCode === null && h.proc.signalCode === null)
  const liveRun = running && wantLive
  const recRun = running && wantRec
  // a running process is not proof of video, so check the newest frame too
  const framesFresh = wantLive ? framesAreFresh(spec) : false
  let status, message
  if (!enabled) { status = 'disabled'; message = '' }
  else if (!wantLive && !wantRec) { status = 'idle'; message = 'enabled but nothing to run' }
  else if (running) {
    // connected but no frames yet: report that honestly instead of "online"
    if (wantLive && !framesFresh) { status = 'connecting'; message = 'connected, no video yet' }
    else { status = 'online'; message = '' }
  }
  else if (h && h.proc) { status = 'connecting'; message = 'stream starting / retrying' }
  else { status = 'offline'; message = 'not running' }
  let detail = message || ''
  if (!detail && !running && h && h.lastExit !== null)
    detail = `stopped (exit ${h.lastExit})`
  return {
    id: spec.id, name: spec.name || spec.id, enabled,
    live_wanted: wantLive, record_wanted: wantRec,
    live_running: liveRun, record_running: recRun,
    frames_fresh: framesFresh,
    status, message: detail,
    // readLastError() drops our own "cmd:" line (the one that carries the RTSP URL
    // with credentials) and redact()s whatever survives, so this is credential-free.
    error: S.lastError[spec.id] || '',
    // Deliberately NO 'url' field any more. The dashboard never reads it (it uses
    // snap/thumb, and PTZ builds its own URLs from the settings), while
    // state/cameras.json is served to whoever can open the NVR site - so publishing
    // the stream URL was a credential leak whenever the login lived in the URL.
    // Not publishing it at all is the only fix that cannot be defeated by an
    // unexpected URL shape; redact() above covers the log-derived text regardless.
    // thumb.jpg only exists as the wall's fallback when snapshots are off (or on
    // a standalone run); when frames are relayed in memory there is no such file
    thumb: (wantLive && (!S.frameRelay || snapFpsFor(spec) <= 0))
      ? `${S.cfg.live_subdir}/${spec.id}/thumb.jpg` : null,
    snap: (wantLive && snapFpsFor(spec) > 0)
      ? `${S.cfg.live_subdir}/${spec.id}/snap.jpg` : null,
    snap_fps: snapFpsFor(spec),
    live_uptime: liveRun && h ? Math.floor((Date.now() - h.startedAt) / 1000) : null,
    record_uptime: recRun && h ? Math.floor((Date.now() - h.startedAt) / 1000) : null,
  }
}

// Dashboard camera order. A camera's optional `order` is compared NUMERICALLY,
// so 1, 2, 10, 11 is correct without zero padding. Cameras with no number sort
// after the numbered ones; equal values keep the original config order (via
// _index, and because Array.sort is stable).
function orderedCameras(cams) {
  const pos = c => { const n = Number(c && c.order); return Number.isFinite(n) ? n : Infinity }
  return cams.slice().sort((a, b) =>
    (pos(a) - pos(b)) || ((Number(a._index) || 0) - (Number(b._index) || 0)))
}

async function writeState() {
  if (!S.configValid) return
  const cameras = orderedCameras(S.cfg.cameras)
    .map(c => cameraStatus(S.camState[c.id] || { spec: c, proc: null }))
  await atomicWrite(path.join(S.paths.state, 'cameras.json'), {
    app: 'hfs-nvr',
    version: APP_VERSION,
    generated_at: localISO(),
    title: S.cfg.config_title || 'HFS NVR',
    public_base: '',
    live_dir: S.cfg.live_subdir,
    recordings_dir: S.cfg.recordings_subdir,
    cameras,
  })
  let processes = 0
  for (const st of Object.values(S.camState))
    if (st.proc && st.proc.proc && st.proc.proc.exitCode === null && st.proc.proc.signalCode === null)
      processes++
  const ti = timezoneInfo()
  await atomicWrite(path.join(S.paths.state, 'health.json'), {
    app: 'hfs-nvr',
    version: APP_VERSION,
    runtime: 'node',
    pid: process.pid,
    // true = live stills are relayed in memory and no JPEG is written to disk.
    // If this reads false while the plugin is running, the recorder build is old.
    frame_relay: S.frameRelay,
    started_at: new Date(S.startedAt).toString(),
    uptime_seconds: Math.floor((Date.now() - S.startedAt) / 1000),
    // the timezone actually in force, so a UTC container is obvious at a glance
    timezone: S.cfg.timezone || null,
    timezone_resolved: ti.zone || null,
    utc_offset_minutes: ti.offsetMin,
    tz_env: ti.tzEnv || null,
    ffmpeg_version: S.ffmpegVersion,
    // No absolute filesystem paths are published here any more. state/ is served
    // to anyone who can open the NVR site, so config_path / the storage roots /
    // the ffmpeg path would hand out the server layout for free. The recorder
    // still logs the real paths locally at startup (and the plugin console shows
    // them), so the admin keeps the diagnostic without the exposure. A boolean
    // says WHETHER an external disk is in use, not WHERE it is.
    storage_external: !!S.externalRoot,
    config_valid: S.configValid,
    // The message can embed the absolute config path, so it is scrubbed too.
    config_error: S.configError ? scrubPaths(S.configError) : null,
    cameras: S.cfg.cameras.length,
    processes,
  })
  if (S.configError) {
    await atomicWrite(path.join(S.paths.state, 'config_error.json'), {
      error: scrubPaths(S.configError), generated_at: localISO(),
    })
  } else {
    try { await fsp.unlink(path.join(S.paths.state, 'config_error.json')) } catch (e) { /* ignore */ }
  }
  S.lastStateWrite = Date.now()
}

async function walk(root, cb) {
  let entries
  try { entries = await fsp.readdir(root, { withFileTypes: true }) } catch (e) { return }
  for (const e of entries) {
    const full = path.join(root, e.name)
    if (e.isDirectory()) await walk(full, cb)
    else await cb(full)
  }
}

const VIDEO_EXTS = ['.mp4', '.ts', '.mkv', '.mov']
const POSTER_MAX_PER_SCAN = 5      // cap lazy poster work per scan
const POSTER_MIN_AGE_MS = 5000     // don't grab a frame from a file still being written
// 220px thumbnail cell renders a 210px-wide poster at 1x, so 440 keeps it crisp
// on HiDPI displays instead of upscaling a 160px source.
const POSTER_WIDTH = 440

// Extract one JPEG frame from a finished clip to use as its thumbnail. Best
// effort: returns true only when a file was actually written.
// NOTE: async on purpose. This used to be spawnSync, which BLOCKS the daemon's
// event loop -- and while the loop is blocked it cannot drain each camera's
// ffmpeg stderr pipe. A camera whose stderr filled up would then block inside
// ffmpeg's own shutdown and be SIGKILLed, truncating the clip it was writing.
// Running the poster ffmpeg asynchronously keeps supervision responsive, so a
// stop always lets ffmpeg finalize its segment.
function makePoster(src, out) {
  const run = (args) => new Promise(resolve => {
    let child
    try {
      child = spawn(S.cfg.ffmpeg, args, { windowsHide: true, stdio: 'ignore' })
    } catch (e) { return resolve(false) }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch (e) { /* ignore */ }
      resolve(false)
    }, 20000)
    if (typeof timer.unref === 'function') timer.unref()
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    child.on('error', () => finish(false))
    child.on('exit', code => finish(code === 0 && fs.existsSync(out)))
  })
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  return run(base.concat(['-ss', '1', '-i', src, '-frames:v', '1',
        '-vf', `scale=${POSTER_WIDTH}:-2`, '-f', 'image2', out]))
    // very short clips may not have a 1s mark; fall back to the first frame
    .then(ok => ok || run(base.concat(['-i', src, '-frames:v', '1',
        '-vf', `scale=${POSTER_WIDTH}:-2`, '-f', 'image2', out])))
}

// A non-fragmented MP4 only gains its index (moov atom) when ffmpeg closes the
// file, so while a segment is still being written it cannot be played or
// thumbnailed. Look in the head (faststart) and the tail (normal layout).
function fileHasMoov(full, size) {
  const MAX_TAIL = 8 * 1024 * 1024
  let fd = -1
  try {
    fd = fs.openSync(full, 'r')
    const readAt = (pos, len) => {
      const buf = Buffer.allocUnsafe(len)
      const n = fs.readSync(fd, buf, 0, len, pos)
      return buf.subarray(0, n)
    }
    const headLen = Math.min(size, 65536)
    if (readAt(0, headLen).includes('moov')) return true
    if (size > headLen) {
      const tailLen = Math.min(size, MAX_TAIL)
      if (readAt(size - tailLen, tailLen).includes('moov')) return true
    }
    return false
  } catch (e) {
    return true // if we cannot inspect it, don't hide it
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd) } catch (e) { /* ignore */ } }
  }
}

// Is this recording finished? MP4/MOV need their moov atom; other containers
// (e.g. .ts/.mkv) can be read while they are still being written.
function isFinalized(full, size) {
  const ext = path.extname(full).toLowerCase()
  if (ext === '.mp4' || ext === '.mov' || ext === '.m4v') return fileHasMoov(full, size)
  return true
}

async function scanRecordings() {
  const root = S.paths.recordings
  const retention = Number(S.cfg.retention_days || 0)
  const cutoff = retention > 0 ? Date.now() - retention * 86400000 : 0
  const byCam = {}
  let postersMade = 0
  try {
    for (const camId of await fsp.readdir(root)) {
      const camRoot = path.join(root, camId)
      const stat = await fsp.stat(camRoot).catch(() => null)
      if (!stat || !stat.isDirectory()) continue
      const entries = []
      const rel = (full) => `${S.cfg.recordings_subdir}/${path.relative(root, full).split(path.sep).join('/')}`
      await walk(camRoot, async full => {
        // remove orphan posters (clip deleted, aged out, or never finished)
        if (/\.jpe?g$/i.test(full)) {
          const stem = full.replace(/\.[^.\\/]+$/, '')
          if (!VIDEO_EXTS.some(ext => fs.existsSync(stem + ext))) {
            try { await fsp.unlink(full) } catch (e) { /* ignore */ }
          }
          return
        }
        if (!/\.(mp4|ts|mkv|mov)$/i.test(full)) return
        let st
        try { st = await fsp.stat(full) } catch (e) { return }
        if (cutoff && st.mtimeMs < cutoff) {
          try { await fsp.unlink(full) } catch (e) { /* ignore */ }
          return
        }
        // drop empty files: a failed mux (e.g. an unsupported codec) leaves a
        // 0-byte placeholder that is useless to play or download
        if (st.size === 0) {
          try { await fsp.unlink(full) } catch (e) { /* ignore */ }
          return
        }
        // hide the segment currently being written: ffmpeg updates its mtime
        // continuously and a non-fragmented MP4 has no moov atom until it is
        // closed, so it cannot be played/thumbnailed yet. Only recently-written
        // files can be in progress, which keeps this atom check cheap. The clip
        // shows up automatically once ffmpeg closes it.
        // An MP4 without its index (moov) is unusable: it is either still being
        // written, or its write was cut off (the producing process was killed).
        // Hide it either way rather than listing a broken clip that can never be
        // played or thumbnailed -- it appears on its own the moment ffmpeg closes
        // it. The old check only hid YOUNG files, so a cut-off clip stayed in the
        // list for ever, with no thumbnail.
        if (!isFinalized(full, st.size)) return
        // lazily generate a poster frame (shown on the left in the UI)
        const posterFull = full.replace(/\.[^.\\/]+$/, '.jpg')
        let poster = null
        if (fs.existsSync(posterFull)) {
          poster = rel(posterFull)
        } else if (postersMade < POSTER_MAX_PER_SCAN && S.ffmpegVersion
                   && (Date.now() - st.mtimeMs) > POSTER_MIN_AGE_MS) {
          // Count only SUCCESSES toward the cap, so one clip that cannot yield a
          // frame can never starve every later clip of its thumbnail.
          if (await makePoster(full, posterFull)) {
            postersMade++
            poster = rel(posterFull)
          }
        }
        // include the recordings/ prefix so the web UI can build a correct
        // public URL (matches how live/ and thumb/ paths are published)
        entries.push({
          file: rel(full),
          name: path.basename(full),
          size: st.size,
          modified: localISO(new Date(st.mtimeMs)),
          time: parseSegTime(path.basename(full)),
          poster,
        })
      })
      entries.sort((a, b) => a.file.localeCompare(b.file))
      if (entries.length) byCam[camId] = entries
    }
  } catch (e) { /* no recordings yet */ }
  await atomicWrite(path.join(S.paths.state, 'recordings.json'), {
    app: 'hfs-nvr',
    generated_at: localISO(),
    recordings_dir: S.cfg.recordings_subdir,
    cameras: byCam,
  })
  S.lastRecScan = Date.now()
}

// ---------------- main ---------------------------------------------------------
function readFfmpegVersion() {
  try {
    const r = spawnSync(S.cfg.ffmpeg, ['-version'], { encoding: 'utf8', timeout: 15000 })
    if (r.status === 0) {
      const first = String(r.stdout || '').split('\n')[0]
      S.ffmpegVersion = first
    }
  } catch (e) { /* ignore */ }
}

async function main() {
  const args = process.argv.slice(2)
  const cfgIdx = args.indexOf('--config')
  if (cfgIdx === -1) { console.error('missing --config <file>'); process.exit(2) }
  S.configPath = path.resolve(args[cfgIdx + 1])
  const check = args.includes('--check-config')
  // The HFS plugin sets this so the live stills are streamed to it over stdout
  // and never written to disk. A manual run leaves it unset and behaves exactly
  // as before (snap.jpg on disk).
  S.frameRelay = process.env.HFS_NVR_FRAME_RELAY === '1'
  // If the parent stops reading our stdout (it restarted), stop trying to relay
  // instead of throwing on every frame.
  process.stdout.on('error', () => { S.frameRelay = false })

  if (!check) {
    try {
      const probe = JSON.parse(fs.readFileSync(S.configPath, 'utf8'))
      if (probe.public_root) {
        const logsDir = logsDirFor(probe)
        await mkdirp(logsDir)
        S.logFile = fs.createWriteStream(path.join(logsDir, 'recorder.log'), { flags: 'a', mode: 0o600 })
      }
    } catch (e) { /* ignore */ }
  }

  try {
    loadConfig(check)
  } catch (e) {
    S.configValid = false
    S.configError = String((e && e.message) || e)
    if (check) { console.error('CONFIG ERROR: ' + S.configError); process.exit(1) }
    log('config error: ' + S.configError)
    process.exit(2)
  }

  readFfmpegVersion()

  if (check) {
    console.log('config OK')
    console.log('  public_root :', S.paths.public_root)
    console.log('  cameras     :', S.cfg.cameras.length)
    for (const c of S.cfg.cameras)
      console.log('   -', c.id, '|', c.name, '|', safeUrlForLog(c.url),
        '| live:', c.live !== false, 'record:', c.record !== false)
    console.log('  ffmpeg      :', S.ffmpegVersion || '(not found - streams will not start)')
    process.exit(S.ffmpegVersion ? 0 : 1)
  }

  await ensureDirs()
  await pruneStaleLiveFiles()
  loadControl()
  await reconcile()
  await writeState()
  await scanRecordings()

  log(`nvr recorder v${APP_VERSION} (node) running. Ctrl-C to stop.`)
  const stop = async () => {
    if (S.stop) return
    S.stop = true
    log('shutting down, stopping all cameras...')
    for (const camId of Object.keys(S.camState)) await stopCamera(camId, 'daemon shutdown')
    if (S.logFile) S.logFile.end()
    process.exit(0)
  }
  process.on('SIGINT', () => stop())
  process.on('SIGTERM', () => stop())

  while (!S.stop) {
    const t0 = Date.now()
    try {
      if (configChanged()) {
        log('config file changed -> reloading')
        try {
          loadConfig()
          await ensureDirs()
        } catch (e) {
          S.configValid = false
          S.configError = String((e && e.message) || e)
          log('config error: ' + S.configError)
        }
      }
    } catch (e) { log('loop error: ' + e) }
    try {
      loadControl()
      // honour a rescan request (after a delete) immediately instead of waiting
      // for the next recordings_scan_interval pass
      if (S.controlRescan > S.rescanSeen) {
        S.rescanSeen = S.controlRescan
        await scanRecordings()
      }
      await reconcile()
    } catch (e) { log('reconcile error: ' + e) }
    if (Date.now() - S.lastStateWrite >= S.cfg.state_write_interval * 1000)
      try { await writeState() } catch (e) { log('state error: ' + e) }
    if (Date.now() - S.lastRecScan >= S.cfg.recordings_scan_interval * 1000)
      try { await scanRecordings() } catch (e) { log('recordings scan error: ' + e) }
    const elapsed = Date.now() - t0
    await sleep(Math.max(200, S.cfg.tick_interval * 1000 - elapsed))
  }
}

main().catch(e => { console.error('fatal:', e); process.exit(1) })
