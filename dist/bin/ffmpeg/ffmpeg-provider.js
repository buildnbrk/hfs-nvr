'use strict'
/*
 * hfs-nvr - ffmpeg provider
 * ============================================================================
 *
 * Resolve a usable ffmpeg for the machine HFS is running on, fetching one at
 * runtime when the host has none. This complements (and is intended to replace)
 * the old "ship one static binary per CPU inside the plugin" approach, which
 * only covered Linux x86_64/arm64/arm and left Windows and macOS users to
 * install ffmpeg by hand.
 *
 * How the right build is chosen
 * -----------------------------
 *   process.platform + process.arch identify the machine exactly as Node sees
 *   it. Inside a container (Docker / Podman / LXC) that is the CONTAINER's
 *   platform and CPU, which is exactly the binary its kernel must execute -- so
 *   the same mapping covers bare metal and containers with no special case.
 *
 *   linux x64/arm64/arm/ia32, darwin x64/arm64 and win32 x64/ia32/arm64 are all
 *   mapped to a prebuilt asset name.
 *
 * Why a raw single-file download (and not an archive)
 * ---------------------------------------------------
 *   Node ships no tar/zip/xz support and the plugin promises "no npm install",
 *   so unpacking an archive would need a dependency. The upstream release used
 *   below publishes the executables as RAW files (no container), so this module
 *   only has to download one file and make it executable.
 *
 * Where it lands
 * --------------
 *   This module lives IN bin/ffmpeg/ (next to the binaries it manages), so the
 *   downloaded build is written beside it when that folder is writable; the
 *   plugin storage folder (bin/ffmpeg under it) is used otherwise. Keeping it
 *   inside the plugin keeps a copied plugin folder self-contained; the storage
 *   fallback covers read-only plugin directories (e.g. a baked container image).
 *
 * Safety
 * ------
 *   A downloaded file is never trusted blindly: it is run with "-version" and
 *   only kept when it reports an ffmpeg version. A build that does not run
 *   (wrong architecture, truncated transfer, missing +x) is deleted, and the
 *   caller simply sees "no ffmpeg", exactly as before this module existed.
 *   Note this proves the file RUNS, not that it is authentic - see below.
 *
 * Manual install (no download at all)
 * -----------------------------------
 *   Downloading is opt-in on the plugin side ("Allow automatic download & install
 *   of ffmpeg", off by default). To install by hand instead, run this module
 *   directly; it knows this machine's file name and where the plugin looks:
 *     node bin/ffmpeg/ffmpeg-provider.js              # name, URL, verify steps
 *     node bin/ffmpeg/ffmpeg-provider.js --check      # what is already usable
 *     node bin/ffmpeg/ffmpeg-provider.js --install <file>
 *   --install copies your file to the exact name/place the plugin reads, makes it
 *   executable and proves it runs. Nothing here verifies provenance: verify the
 *   checksum yourself against the value published by the source you downloaded
 *   from, before you hand the file over.
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const http = require('http')
const https = require('https')
const path = require('path')

// This module lives in bin/ffmpeg/, so __dirname is the plugin-local download
// folder. The plugin storage fallback is added by setStorageDir.
const DIR = __dirname
let storageDir = ''
// The build this process last proved runnable (probe + chmod) or just downloaded.
// The plugin asks for it so the resolved path is always one we have executed.
let chosenPath = ''

// process.platform + '-' + process.arch  ->  the upstream asset name and the
// local file name the rest of the plugin already looks for.
const BUILDS = {
  'win32-x64':    { asset: 'ffmpeg-win32-x64.exe',   file: 'ffmpeg.exe' },
  'win32-ia32':   { asset: 'ffmpeg-win32-ia32.exe',  file: 'ffmpeg-ia32.exe' },
  'win32-arm64':  { asset: 'ffmpeg-win32-arm64.exe', file: 'ffmpeg-arm64.exe' },
  'linux-x64':    { asset: 'ffmpeg-linux-x64',       file: 'ffmpeg' },
  'linux-arm64':  { asset: 'ffmpeg-linux-arm64',     file: 'ffmpeg-arm64' },
  'linux-arm':    { asset: 'ffmpeg-linux-arm',       file: 'ffmpeg-armhf' },
  'linux-ia32':   { asset: 'ffmpeg-linux-ia32',      file: 'ffmpeg-ia32' },
  'darwin-x64':   { asset: 'ffmpeg-darwin-x64',      file: 'ffmpeg-macos-x64' },
  'darwin-arm64': { asset: 'ffmpeg-darwin-arm64',    file: 'ffmpeg-macos-arm64' },
}

// Upstream releases that host the RAW builds. Tried in order until one answers,
// so a single stale tag cannot wedge the install. (ffmpeg-static publishes
// per-platform single files.)
const DEFAULT_BASES = [
  'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0',
  'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1',
]

// ---------------------------------------------------------------------------
// platform / paths
// ---------------------------------------------------------------------------
function buildKey() { return process.platform + '-' + process.arch }
function buildInfo() { return BUILDS[buildKey()] || null }

// Called by the plugin at init with HFS's plugin storage folder, so a read-only
// plugin directory still has somewhere to keep the downloaded build.
function setStorageDir(dir) { storageDir = typeof dir === 'string' ? dir : '' }

function binDirs() {
  const out = [DIR]
  if (storageDir) out.push(path.join(storageDir, 'bin', 'ffmpeg'))
  return out
}

function uniq(list) { return Array.from(new Set(list.filter(Boolean))) }

// Linux only: is the filesystem holding `dir` mounted noexec? On such a mount the
// kernel refuses to execute anything, whatever the mode bits say, so chmod cannot
// help and a binary placed there is useless. Read from /proc/mounts, which is the
// running namespace's own authoritative view (so a Podman bind/volume show up
// exactly as the container sees them). Returns false off Linux or when nothing
// matches.
function isNoexec(dir) {
  if (process.platform !== 'linux') return false
  let target
  try { target = path.resolve(dir) } catch (e) { return false }
  try {
    let best = null
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const f = line.split(' ')
      if (f.length < 4 || !f[1] || !f[3]) continue
      // mount paths encode spaces and other bytes as octal escapes (e.g. \040)
      const mp = f[1].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
      if (target !== mp && !target.startsWith(mp.endsWith('/') ? mp : mp + '/')) continue
      if (!best || mp.length > best.mp.length) best = { mp, opts: f[3] }
    }
    return !!best && /(^|,)noexec(,|$)/.test(best.opts)
  } catch (e) { return false }
}

// Every local path that could hold a usable build for THIS machine, in the order
// the plugin should try them. Includes the historical flat names (and the old
// bin/ level) so an install that already committed a binary keeps working
// untouched. Only paths that exist are returned, and a directory mounted noexec
// is skipped entirely: nothing there can ever be executed, so offering it would
// only produce a confusing "cannot run ffmpeg".
function candidates() {
  const info = buildInfo()
  const names = []
  if (info) names.push(info.file)
  if (process.platform === 'win32') {
    names.push('ffmpeg.exe')
  } else if (process.platform === 'linux') {
    if (process.arch === 'arm64') names.push('ffmpeg-arm64')
    else if (process.arch === 'arm') names.push('ffmpeg-armhf')
    else if (process.arch === 'x64') names.push('ffmpeg')
    else if (process.arch === 'ia32') names.push('ffmpeg-ia32')
  }
  const dirs = []
  for (const dir of binDirs()) {
    dirs.push(dir)
    // older installs kept the x86_64/Windows build flat in bin/, one level up
    dirs.push(path.dirname(dir))
  }
  const paths = []
  for (const dir of dirs) {
    if (isNoexec(dir)) continue
    for (const n of names) paths.push(path.join(dir, n))
  }
  return uniq(paths).filter(p => { try { return fs.existsSync(p) } catch (e) { return false } })
}

// The path a freshly downloaded build is written to: the first bin dir that is
// writable AND executable. A writable-but-noexec mount is skipped so the download
// lands somewhere it can actually run. '' when this platform/arch has no mapping
// or no suitable folder exists.
function writableTarget() {
  const info = buildInfo()
  if (!info) return ''
  for (const dir of binDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.accessSync(dir, fs.constants.W_OK)
      if (isNoexec(dir)) continue // chmod cannot help here; try the next dir
      return path.join(dir, info.file)
    } catch (e) { /* try the next dir */ }
  }
  return ''
}

// ---------------------------------------------------------------------------
// downloading
// ---------------------------------------------------------------------------
function cleanup(file) { try { fs.unlinkSync(file) } catch (e) { /* ignore */ } }

function ensureExecutable(file) {
  try {
    if (file && process.platform !== 'win32' && fs.existsSync(file)) fs.chmodSync(file, 0o755)
  } catch (e) { /* ignore */ }
}

// Run the candidate and report BOTH the version line and the spawn failure, so a
// caller can tell "wrong architecture" apart from "not allowed to execute".
function probeDetailed(file) {
  try {
    const r = spawnSync(file, ['-version'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (r.error) return { version: '', error: r.error }
    if (r.status === 0 && /ffmpeg version/i.test(String(r.stdout || '')))
      return { version: String(r.stdout).split('\n')[0].trim(), error: null }
    return { version: '', error: null }
  } catch (e) { return { version: '', error: e } }
}

// Turn a spawn failure into an actionable sentence. The one that bites inside
// Podman/Docker is a noexec mount: chmod sets the +x bit, but the KERNEL refuses
// to execute anything on that filesystem, so no amount of chmod can help -- the
// fix is to put the plugin (or the plugin storage folder, which the provider
// falls back to) on a volume mounted with exec.
function execHint(err, file) {
  const code = (err && err.code) || ''
  if (code === 'EACCES' || code === 'EPERM')
    return 'permission denied executing ' + file +
      '. chmod cannot fix a noexec mount: mount the plugin/storage volume with exec (remove noexec)'
  if (code === 'ENOEXEC')
    return file + ' does not match this CPU (wrong architecture build)'
  return ''
}

// Build the list of URLs to try: the published asset for this machine, from the
// built-in releases, most recent first.
function urlCandidates() {
  const info = buildInfo()
  if (!info) return []
  return DEFAULT_BASES.map(b => String(b).replace(/\/+$/, '') + '/' + info.asset)
}

// Stream one URL to `dest`. Follows redirects (GitHub hands off to a CDN), writes
// to dest + '.part' first and renames on success, so a half-finished transfer can
// never be mistaken for a usable binary.
function download(url, dest, redirects) {
  return new Promise((resolve, reject) => {
    let mod
    try { mod = new URL(url).protocol === 'http:' ? http : https } catch (e) { return reject(new Error('bad URL: ' + url)) }
    const req = mod.get(url, { headers: { 'User-Agent': 'hfs-nvr', Accept: 'application/octet-stream' } }, res => {
      const code = res.statusCode || 0
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume()
        if (redirects <= 0) return reject(new Error('too many redirects'))
        return download(new URL(res.headers.location, url).toString(), dest, redirects - 1).then(resolve, reject)
      }
      if (code !== 200) { res.resume(); return reject(new Error('HTTP ' + code)) }
      const tmp = dest + '.part'
      const out = fs.createWriteStream(tmp)
      let bytes = 0
      res.on('data', c => { bytes += c.length })
      res.on('error', err => { try { out.destroy() } catch (e) { /* ignore */ } cleanup(tmp); reject(err) })
      out.on('error', err => { cleanup(tmp); reject(err) })
      out.on('finish', () => out.close(() => {
        try { fs.renameSync(tmp, dest) } catch (e) { cleanup(tmp); return reject(e) }
        resolve(bytes)
      }))
      res.pipe(out)
    })
    req.on('error', reject)
    req.setTimeout(120000, () => req.destroy(new Error('download timed out')))
  })
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------
// Make sure a working ffmpeg for THIS machine is available. Fast when one is
// already here; otherwise downloads the right prebuilt build.
//   opts.log     - optional logger (message) => void
//   opts.enabled - false to skip the download (default: download allowed)
// Returns { ok, path, version, downloaded, bytes, url, reason }.
let inflight = null
async function ensure(opts) {
  const o = opts || {}
  const log = typeof o.log === 'function' ? o.log : () => {}

  if (!buildInfo())
    return { ok: false, path: '', reason: 'no ffmpeg build is published for ' + buildKey() }
  // Forget a remembered build that has since been deleted (auto-install switched
  // off and the file removed, say), so the plugin never points at a ghost.
  if (chosenPath && !fs.existsSync(chosenPath)) chosenPath = ''

  // Already present and runnable? Nothing to do. The chmod here is also what
  // makes a freshly copied/pre-seeded build runnable without a manual chmod.
  const found = candidates()
  const stale = []
  let lastRunErr = null
  for (const p of found) {
    const d = probeDetailed(p)
    if (d.version) {
      ensureExecutable(p)
      chosenPath = p
      return { ok: true, path: p, version: d.version, downloaded: false }
    }
    if (d.error) {
      lastRunErr = d.error
      // Keep a file we were simply not ALLOWED to run (noexec mount, unexpected
      // owner): the bits are fine, chmod is not the problem, and deleting it
      // cannot help. Only files that ran and failed are treated as stale.
      const code = d.error.code
      if (code !== 'EACCES' && code !== 'EPERM') stale.push(p)
    } else {
      stale.push(p)
    }
  }
  // Something is there but does not run (wrong arch, stale/truncated copy):
  // remove it so the download below can put a good one in its place.
  for (const p of stale) cleanup(p)
  if (lastRunErr) {
    const hint = execHint(lastRunErr, found[0] || '')
    if (hint) log('ffmpeg is present but not runnable: ' + hint)
  }

  if (o.enabled === false)
    return { ok: false, path: '', reason: 'automatic ffmpeg install is disabled' }
  // Collapse concurrent callers (init + a settings save, say) onto one transfer.
  if (inflight) return inflight

  inflight = (async () => {
    const dest = writableTarget()
    if (!dest) {
      const bad = binDirs().filter(isNoexec)
      throw new Error('no writable, exec-capable folder for the ffmpeg download (tried ' +
        binDirs().join(', ') + ')' +
        (bad.length ? ' -- ' + bad.join(', ') + ' is mounted noexec, so chmod cannot make a binary run there' : ''))
    }
    const urls = urlCandidates()
    if (!urls.length) throw new Error('no download URL for this machine')
    let lastErr = null
    for (const url of urls) {
      try {
        log('downloading ffmpeg for ' + buildKey() + ' from ' + url)
        const bytes = await download(url, dest, 5)
        ensureExecutable(dest)
        const d = probeDetailed(dest)
        if (!d.version) {
          const hint = execHint(d.error, dest)
          throw new Error('downloaded file is not a runnable ffmpeg' + (hint ? ' -- ' + hint : ''))
        }
        chosenPath = dest
        log('ffmpeg ready: ' + d.version + ' (' + Math.round(bytes / 1048576) + ' MB -> ' + dest + ', mode 0755)')
        return { ok: true, path: dest, version: d.version, downloaded: true, bytes, url }
      } catch (e) {
        lastErr = e
        cleanup(dest)
        log('ffmpeg download failed from ' + url + ': ' + (e && e.message))
      }
    }
    throw (lastErr || new Error('download failed'))
  })()

  try {
    return await inflight
  } catch (e) {
    return { ok: false, path: '', reason: (e && e.message) || String(e) }
  } finally {
    inflight = null
  }
}

// The build this process has proved runnable/downloaded, or '' when none yet.
// pickFfmpeg() uses this so the path handed to the recorder is always one that
// has actually been executed successfully (and chmodded).
function chosen() { return chosenPath }

module.exports = {
  setStorageDir,
  candidates,
  chosen,
  ensure,
}

// ---------------------------------------------------------------------------
// CLI: manual installation helper
// A system ffmpeg is what the plugin prefers; this exists for the case where
// there is none and the admin would rather fetch and verify the binary himself
// than let the plugin download it.
// ---------------------------------------------------------------------------
function systemFfmpeg() {
  const isWin = process.platform === 'win32'
  const name = isWin ? 'ffmpeg.exe' : 'ffmpeg'
  const cands = []
  if (process.env.PATH)
    for (const dir of process.env.PATH.split(path.delimiter))
      if (dir) cands.push(path.join(dir, name))
  cands.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  for (const c of cands) {
    try {
      if (!fs.existsSync(c)) continue
      const d = probeDetailed(c)
      if (d.version) return { path: c, version: d.version }
    } catch (e) { /* keep looking */ }
  }
  return null
}

function cliHelp() {
  console.log('hfs-nvr ffmpeg helper\n')
  console.log('  node bin/ffmpeg/ffmpeg-provider.js              file name, URL and verify steps')
  console.log('  node bin/ffmpeg/ffmpeg-provider.js --check      what is already usable here')
  console.log('  node bin/ffmpeg/ffmpeg-provider.js --install <file>')
  console.log('\n--install copies your ffmpeg to the exact place the plugin reads, makes it')
  console.log('executable and runs -version to prove it works. It does NOT verify where the')
  console.log('file came from: check its checksum yourself before installing.')
}

function cliPrint() {
  const info = buildInfo()
  const dirs = binDirs()
  const dest = writableTarget()
  console.log('hfs-nvr ffmpeg helper')
  console.log('=====================')
  console.log('this machine  : ' + buildKey())
  const sys = systemFfmpeg()
  if (sys) {
    console.log('system ffmpeg : ' + sys.version)
    console.log('                ' + sys.path)
    console.log('\nThe plugin prefers a system ffmpeg, so nothing needs installing.')
    console.log('Run with --check to confirm, or continue below if you want a bundled copy too.')
  } else {
    console.log('system ffmpeg : not found on PATH or in /usr/bin, /usr/local/bin')
  }
  if (!info) {
    console.log('\nThis platform/arch has no published build: ' + buildKey())
    console.log('Supported: ' + Object.keys(BUILDS).join(', '))
    console.log('Install ffmpeg yourself and set its full path in the plugin\'s "ffmpeg" setting.')
    return
  }
  console.log('expected file : ' + info.file + '   (the plugin looks for exactly this name)')
  console.log('asset         : ' + info.asset)
  console.log('install into  : ' + (dest || dirs.join(' , ')))
  const urls = urlCandidates()
  console.log('source        : ' + (urls[0] || '(no download URL for this machine)'))
  for (const u of urls.slice(1)) console.log('                ' + u)
  const isWin = process.platform === 'win32'
  console.log('\nSteps (do these yourself; the plugin does not verify provenance):')
  console.log('  1. download the file')
  if (isWin)
    console.log('       powershell -Command "Invoke-WebRequest -Uri \'' + (urls[0] || '<url>') + '\' -OutFile ' + info.file + '"')
  else
    console.log('       curl -L -o ' + info.file + ' "' + (urls[0] || '<url>') + '"')
  console.log('  2. verify its checksum against the value published for that release')
  if (isWin) console.log('       certutil -hashfile ' + info.file + ' SHA256')
  else if (process.platform === 'darwin') console.log('       shasum -a 256 ' + info.file)
  else console.log('       sha256sum ' + info.file)
  console.log('  3. hand it to the plugin (it copies it into place and proves it runs)')
  if (isWin) console.log('       node bin\\ffmpeg\\ffmpeg-provider.js --install .\\' + info.file)
  else console.log('       node bin/ffmpeg/ffmpeg-provider.js --install ./' + info.file)
  console.log('\nOr skip all of this and turn on "Allow automatic download & install of ffmpeg"')
  console.log('in the plugin settings, if you accept that the plugin fetches and runs it for you.')
}

function cliCheck() {
  const sys = systemFfmpeg()
  console.log('system ffmpeg : ' + (sys ? sys.version + '  (' + sys.path + ')' : 'not found on PATH'))
  const found = candidates()
  if (!found.length) {
    console.log('bundled       : none (looked in ' + binDirs().join(', ') + ')')
  } else {
    for (const p of found) {
      const d = probeDetailed(p)
      console.log('bundled       : ' + p + ' -> ' + (d.version || (d.error ? String(d.error.code || d.error.message) : 'does not run')))
    }
  }
  console.log('\nA system or bundled ffmpeg that runs is all that is needed. Otherwise run this')
  console.log('with no arguments for the manual install steps.')
}

function cliInstall(file) {
  if (!file) {
    console.error('usage: node bin/ffmpeg/ffmpeg-provider.js --install <path-to-ffmpeg>')
    process.exit(2)
  }
  const src = path.resolve(file)
  if (!fs.existsSync(src)) {
    console.error('file not found: ' + src)
    process.exit(1)
  }
  const info = buildInfo()
  if (!info) {
    console.error('this platform/arch has no bundled-ffmpeg mapping: ' + buildKey())
    process.exit(1)
  }
  const dest = writableTarget()
  if (!dest) {
    console.error('no writable, exec-capable folder. tried: ' + binDirs().join(', '))
    process.exit(1)
  }
  try { fs.copyFileSync(src, dest) }
  catch (e) {
    console.error('could not copy to ' + dest + ': ' + (e && e.message))
    process.exit(1)
  }
  ensureExecutable(dest)
  const d = probeDetailed(dest)
  if (!d.version) {
    console.error('placed at ' + dest + ' but it did not run' + (d.error ? ' (' + (d.error.code || d.error.message) + ')' : '') + '.')
    console.error('That usually means the wrong architecture or a truncated file; the plugin discards a build that does not run.')
    process.exit(1)
  }
  console.log('installed     : ' + d.version)
  console.log('path          : ' + dest)
  console.log('The plugin uses it on its next settings pass; no download is needed.')
}

function cli() {
  const args = process.argv.slice(2)
  if (args.includes('-h') || args.includes('--help')) return cliHelp()
  const i = args.indexOf('--install')
  if (i >= 0) return cliInstall(args[i + 1])
  if (args.includes('--check')) return cliCheck()
  return cliPrint()
}

if (require.main === module) cli()
