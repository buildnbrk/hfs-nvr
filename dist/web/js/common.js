/* ==========================================================================
   HFS-NVR dashboard - shared helpers
   ========================================================================== */
"use strict";

const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// HTML-escape a string for safe injection via innerHTML.
// (Entities are assembled from parts so the source file itself never has to
// contain literal entity sequences.)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    "&#" + c.charCodeAt(0) + ";");

async function fetchJSON(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

function fmtBytes(n) {
  if (n == null) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function fmtClock(s) {
  if (s == null) return "—";
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (x) => String(x).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function clockText() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/* server clock ----------------------------------------------------------- */
// The corner clock must show the RECORDER's wall clock, not the browser's, so it
// reads the same as the clip start times (the recorder stamps those in its own
// timezone, which may differ from the viewer's). health.json publishes the
// recorder's UTC offset in minutes, so server time is simply UTC + offset.
// Until that is known (or if the recorder is unreachable) this falls back to the
// browser clock, so the corner is never blank.
let serverOffsetMin = null;   // minutes east of UTC, from the recorder
async function loadServerOffset() {
  try {
    const h = await fetchJSON("state/health.json");
    const m = Number(h && h.utc_offset_minutes);
    if (Number.isFinite(m)) serverOffsetMin = m;
  } catch (_) { /* leave as-is; the browser clock stands in */ }
}
function serverClockText() {
  if (serverOffsetMin == null) return clockText();
  // 24-hour, like the clip times, not the browser's locale rendering
  const t = new Date(Date.now() + serverOffsetMin * 60000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
}

/* time-of-day stamp ------------------------------------------------------ */
// "HH:MM:SS" out of the recorder's wall-clock ISO string ("YYYY-MM-DDTHH:MM:SS",
// deliberately with no zone suffix -- the admin picks the zone and the recorder
// stamps everything in it). Clip Start times and the "Recording index updated"
// note both come from this, so the dashboard never shows a 12-hour locale clock
// next to 24-hour clip times.
function isoClock(s) {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(s || "");
  return m ? m[1] : "—";
}

/* status metadata ------------------------------------------------------- */
const STATUS_META = {
  online:     { label: "ONLINE",     cls: "st-online" },
  connecting: { label: "CONNECTING", cls: "st-connecting" },
  offline:    { label: "OFFLINE",    cls: "st-offline" },
  disabled:   { label: "DISABLED",   cls: "st-disabled" },
  idle:       { label: "IDLE",       cls: "st-idle" },
};
const statusMeta = (st) => STATUS_META[st] || { label: st || "?", cls: "st-idle" };

/* thumbnails ------------------------------------------------------------ */
function thumbUrl(cam, bust = true) {
  if (!cam || !cam.thumb) return "";
  return cam.thumb + (bust ? `?t=${Date.now()}` : "");
}

/* placeholder / shield svg ---------------------------------------------- */
function shieldSVG(text) {
  return `<span class="shield">
    <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 7l9-4 9 4v6c0 5-4.2 7.8-9 9-4.8-1.2-9-4-9-9V7z"/><path d="M9 12l2 2 4-4"/>
    </svg>
    <span class="txt">${esc(text)}</span></span>`;
}

function cameraIconSVG(size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
    <path d="M15 10l4.5-3a1 1 0 0 1 1.5.85v8.3a1 1 0 0 1-1.5.85L15 14"/>
    <rect x="3" y="6" width="12" height="12" rx="2.5"/>
    <circle cx="9" cy="12" r="2.4"/>
  </svg>`;
}

/* brand / nav ------------------------------------------------------------ */
function bootNav(state) {
  if (state && state.title) {
    document.title = state.title;
    const el = $("#brandTitle");
    if (el) el.textContent = state.title;
  }
  const c = $("#clock");
  if (c) {
    c.textContent = serverClockText();
    setInterval(() => { c.textContent = serverClockText(); }, 1000);
    // Pull the recorder's timezone once, and again occasionally in case the
    // recorder restarts under a different zone, then re-render immediately.
    loadServerOffset().then(() => { c.textContent = serverClockText(); });
    setInterval(loadServerOffset, 60000);
  }
  const pg = document.body.dataset.page || "";
  $$("nav.tabs a").forEach((a) =>
    a.classList.toggle("active", a.dataset.page === pg));
}

/* per-user capabilities -------------------------------------------------- */
// state/access.json is generated per request by the plugin, so it answers for
// whoever is asking (see capabilities() in plugin.js). Hide the tabs and the
// actions this caller may not use. Presentation only: the server enforces every
// rule again, so a hidden control is convenience, never the security boundary.
function applyCaps(caps) {
  const pages = (caps && caps.pages) || {};
  $$("nav.tabs a").forEach((a) => {
    const p = a.dataset.page;
    if (!p) return;
    if (pages[p] === false) a.style.display = "none";
    else a.style.removeProperty("display");
  });
  // the live viewer's shortcuts into the Recordings and PTZ pages
  const rec = $("#mRec");
  if (rec) {
    if (pages.recordings === false) rec.style.display = "none";
    else rec.style.removeProperty("display");
  }
  const ptzBtn = $("#mPtz");
  if (ptzBtn) {
    if (pages.ptz === false) ptzBtn.style.display = "none";
    else ptzBtn.style.removeProperty("display");
  }
}
async function loadCaps() {
  try { return await fetchJSON("state/access.json"); } catch (_) { return null; }
}

/* mobile camera picker --------------------------------------------------- */
// Build <option>s for the narrow-screen camera dropdown from the SAME list the
// sidebar uses. labelOf lets a page add what a <select> cannot show as a dot or
// a chip (a clip count, or "no PTZ"); the value is always the camera id.
function camOptions(cams, selected, labelOf) {
  return cams.map((c) => {
    const label = labelOf ? labelOf(c) : (c.name || c.id);
    return `<option value="${esc(c.id)}"${c.id === selected ? " selected" : ""}>${esc(label)}</option>`;
  }).join("");
}

/* toast ------------------------------------------------------------------- */
function toast(msg, type = "info") {
  let host = $("#toasts");
  if (!host) {
    host = document.createElement("div");
    host.id = "toasts";
    document.body.appendChild(host);
  }
  const t = document.createElement("div");
  t.className = `toast ${type === "error" ? "err" : ""}`;
  t.textContent = msg;
  host.appendChild(t);
  setTimeout(() => t.remove(), 5000);
}

/* modal ------------------------------------------------------------------- */
function openOverlay() {
  const o = $("#overlay");
  if (!o) return;
  o.classList.add("open");
  document.body.style.overflow = "hidden";
}
function closeOverlay() {
  const o = $("#overlay");
  if (!o) return;
  o.classList.remove("open");
  document.body.style.overflow = "";
}
function setupOverlay() {
  const o = $("#overlay");
  if (!o) return;
  const close = () => {
    closeOverlay();
    const v = o.querySelector("video");
    if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
    const cb = window.__onModalClose; if (typeof cb === "function") cb();
  };
  o.addEventListener("click", (e) => { if (e.target === o) close(); });
  const x = o.querySelector(".x");
  if (x) x.addEventListener("click", close);
  window.__closeModal = close;
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
}

/* page-level help overlay --------------------------------------------------- */
// One ?-button help overlay per page. This used to be duplicated in all four
// pages; `onOpen` lets a page stop its own activity first (the PTZ page stops a
// move and cancels an armed hold) before the panel appears.
function setupHelpOverlay(onOpen) {
  let open = false;
  let from = null;
  function openHelp(src) {
    const o = $("#helpOverlay");
    if (!o) return;
    if (typeof onOpen === "function") onOpen();
    from = src || null;
    o.classList.add("open");
    o.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    open = true;
    const x = $("#helpX");
    if (x) { try { x.focus(); } catch (_) {} }
  }
  function closeHelp() {
    const o = $("#helpOverlay");
    if (!o || !open) return;
    o.classList.remove("open");
    document.body.style.overflow = "";
    open = false;
    // Focus goes back where it came from, unless a repaint removed that button.
    if (from && from.isConnected) { try { from.focus(); } catch (_) {} }
    else if (document.activeElement && o.contains(document.activeElement)) {
      try { document.activeElement.blur(); } catch (_) {}
    }
    from = null;
    o.setAttribute("aria-hidden", "true");
  }
  function bindHelp() {
    const o = $("#helpOverlay");
    if (!o) return;
    o.addEventListener("click", (e) => { if (e.target === o) closeHelp(); });
    const x = $("#helpX");
    if (x) x.addEventListener("click", closeHelp);
    const done = $("#helpDone");
    if (done) done.addEventListener("click", closeHelp);
    const btn = $("#helpBtn");
    if (btn) btn.addEventListener("click", () => openHelp(btn));
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && open) { e.preventDefault(); closeHelp(); }
    });
  }
  return { openHelp, closeHelp, bindHelp, isOpen: () => open };
}

/* video playback ----------------------------------------------------------- */
function stopPlayback(video) {
  if (!video) return;
  try { video.pause(); } catch (_) {}
  try { video.removeAttribute("src"); video.load(); } catch (_) {}
}

/* remembered camera ------------------------------------------------------ */
// The camera picked on any page follows you to the others until you pick a
// different one. Kept in localStorage, so it is per-browser and needs no server
// work; every lookup still checks the camera exists before using it.
const CAM_KEY = "hfs-nvr.cam";
function savedCam() {
  try { return localStorage.getItem(CAM_KEY) || ""; }
  catch (_) { return ""; }
}
function saveCam(id) {
  if (!id) return;
  try { localStorage.setItem(CAM_KEY, id); } catch (_) {}
}
