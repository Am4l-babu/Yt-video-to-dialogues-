/* ==========================================================================
   Dialogue Studio — frontend
   Talks to src/webui.py. No build step, no dependencies.
   ========================================================================== */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const FORMAT_INFO = {
  mp3: ["MP3", "universal", "320k"],
  wav: ["WAV", "lossless", null],
  m4a: ["M4A", "AAC · Apple", "256k"],
  aac: ["AAC", "raw stream", "256k"],
  flac: ["FLAC", "lossless · small", null],
  ogg: ["OGG", "Vorbis", "256k"],
  opus: ["OPUS", "tiny & crisp", "160k"],
  mp4: ["MP4", "video", "256k"],
};
const PRESETS = {
  chipmunk: { pitch: 7 },
  demon: { pitch: -6, speed: 0.9, gain: 3 },
  slowmo: { speed: 0.7 },
  fast: { speed: 1.5 },
  loud: { normalize: true, trimSilence: true },
  reverse: { reverse: true },
  drama: { fadeIn: 0.8, fadeOut: 1.5, normalize: true },
};
const FX_DEFAULTS = { gain: 0, speed: 1, pitch: 0, fadeIn: 0, fadeOut: 0, normalize: false, trimSilence: false, reverse: false };

const S = {
  folders: [],
  clips: new Map(),           // path -> clip (with .folder)
  view: { type: "all", folder: null },
  search: "",
  sort: localStorage.getItem("ds.sort") || "name",
  selected: new Set(),
  lastChecked: null,
  order: [],                  // paths currently listed, in order (for prev/next)
  playing: null,              // path loaded in the player
  stopAt: null,               // {from, to} while playing a selection
  loop: false,
  autoplay: localStorage.getItem("ds.autoplay") === "1",
  editing: null,              // clip open in the editor
  ed: null,                   // editor state: {buffer, env, duration, sel, cursor, view}
  exportFormat: null,         // sticky format once the user picks one
  videoImage: null,
  job: { id: null, total: 0, running: false },
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const mediaUrl = (clip, download = false) => `/media/${encPath(clip.path)}?v=${Math.round(clip.mtime)}${download ? "&download=1" : ""}`;
const folderLabel = (name) => (name === "" ? "Loose clips" : name === ".trash" ? "Trash" : name);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function fmtTime(sec, precise = false) {
  if (sec == null || !isFinite(sec)) return precise ? "—" : "–:––";
  sec = Math.max(0, sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  if (precise) return `${m}:${s.toFixed(2).padStart(5, "0")}`;
  return `${m}:${String(Math.floor(s)).padStart(2, "0")}`;
}
function fmtDur(sec) {
  if (!sec) return "0 s";
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.round(sec % 60);
  return h ? `${h} h ${m} min` : `${m} min ${s} s`;
}
function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
  return `${(b / 1073741824).toFixed(2)} GB`;
}
function parseTime(text) {
  text = String(text).trim();
  if (!text || text === "—") return null;
  const parts = text.split(":").map(Number);
  if (parts.some((n) => !isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
function hue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
function highlight(text, q) {
  if (!q) return esc(text);
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(text);
  return esc(text.slice(0, i)) + "<mark>" + esc(text.slice(i, i + q.length)) + "</mark>" + esc(text.slice(i + q.length));
}
function fmtOf(ext) {
  if (FORMAT_INFO[ext]) return ext;
  return ext === "oga" ? "ogg" : "wav";
}
function store(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode */ }
}
function recent() {
  try { return JSON.parse(localStorage.getItem("ds.recent") || "[]"); } catch { return []; }
}
function addRecent(path) {
  const list = [path, ...recent().filter((p) => p !== path)].slice(0, 40);
  store("ds.recent", JSON.stringify(list));
}

async function api(url, data) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data ?? {}) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}
async function apiForm(url, form) {
  const res = await fetch(url, { method: "POST", body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Upload failed (${res.status})`);
  return json;
}
async function busy(btn, fn) {
  if (btn) btn.classList.add("busy");
  try { return await fn(); }
  catch (err) { toast(err.message, "err"); return undefined; }
  finally { if (btn) btn.classList.remove("busy"); }
}

// ---------------------------------------------------------------------------
// toasts, modals, menus
// ---------------------------------------------------------------------------
function toast(msg, type = "ok", opts = {}) {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="t-ico">${type === "ok" ? "✓" : type === "err" ? "⚠" : "✦"}</span><span></span>`;
  el.children[1].textContent = msg;
  if (opts.action) {
    const b = document.createElement("button");
    b.textContent = opts.action.label;
    b.onclick = () => { opts.action.fn(); dismiss(); };
    el.append(b);
  }
  $("#toasts").append(el);
  const dismiss = () => { el.classList.add("out"); setTimeout(() => el.remove(), 250); };
  setTimeout(dismiss, opts.timeout ?? (type === "err" ? 7000 : 4500));
  return dismiss;
}

let modalClose = null;
function openModal({ title, body, buttons = [], wide = false, onClose }) {
  $("#modalTitle").textContent = title;
  const bodyEl = $("#modalBody");
  bodyEl.innerHTML = "";
  if (typeof body === "string") bodyEl.innerHTML = body; else if (body) bodyEl.append(body);
  const foot = $("#modalFoot");
  foot.innerHTML = "";
  for (const b of buttons) {
    const btn = document.createElement("button");
    btn.className = `btn ${b.cls || "ghost"}`;
    btn.textContent = b.label;
    if (b.id) btn.id = b.id;
    btn.onclick = async () => {
      if (!b.onClick) return closeModal();
      btn.classList.add("busy");
      try {
        const keep = await b.onClick(btn);
        if (keep !== false) closeModal();
      } catch (err) { toast(err.message, "err"); }
      finally { btn.classList.remove("busy"); }
    };
    foot.append(btn);
  }
  $("#modal").classList.toggle("wide", wide);
  $("#modalBack").hidden = false;
  modalClose = onClose || null;
  setTimeout(() => (bodyEl.querySelector("input:not([type=hidden]), select") || foot.lastElementChild)?.focus(), 30);
  return bodyEl;
}
function closeModal() {
  $("#modalBack").hidden = true;
  const fn = modalClose;
  modalClose = null;
  if (fn) fn();
}
function confirmBox(title, html, okLabel = "OK", danger = false) {
  return new Promise((resolve) => {
    let done = false;
    openModal({
      title, body: `<p>${html}</p>`,
      buttons: [
        { label: "Cancel" },
        { label: okLabel, cls: danger ? "primary danger-fill" : "primary", onClick: () => { done = true; resolve(true); } },
      ],
      onClose: () => { if (!done) resolve(false); },
    });
  });
}
function promptBox(title, label, value = "", okLabel = "Save") {
  return new Promise((resolve) => {
    let done = false;
    const body = openModal({
      title,
      body: `<label class="field"><span>${esc(label)}</span><input class="input" id="promptIn" autocomplete="off"></label>`,
      buttons: [
        { label: "Cancel" },
        { label: okLabel, cls: "primary", onClick: () => { done = true; resolve($("#promptIn").value.trim()); } },
      ],
      onClose: () => { if (!done) resolve(null); },
    });
    const input = $("#promptIn", body);
    input.value = value;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") $("#modalFoot .primary").click(); });
    setTimeout(() => { input.focus(); input.select(); }, 40);
  });
}

function openMenu(anchor, items) {
  closeMenu();
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.id = "ctxMenu";
  for (const it of items) {
    if (it === "-") { menu.append(document.createElement("hr")); continue; }
    const b = document.createElement("button");
    b.innerHTML = `<span>${it.icon || ""}</span><span>${esc(it.label)}</span>`;
    if (it.danger) b.className = "danger";
    b.onclick = () => { closeMenu(); it.fn(); };
    menu.append(b);
  }
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = `${clamp(r.right - mw, 8, innerWidth - mw - 8)}px`;
  menu.style.top = `${r.bottom + mh + 8 > innerHeight ? r.top - mh - 6 : r.bottom + 6}px`;
  setTimeout(() => document.addEventListener("pointerdown", onMenuOutside), 0);
}
function onMenuOutside(e) { if (!e.target.closest("#ctxMenu")) closeMenu(); }
function closeMenu() {
  $("#ctxMenu")?.remove();
  document.removeEventListener("pointerdown", onMenuOutside);
}

// ---------------------------------------------------------------------------
// library
// ---------------------------------------------------------------------------
async function loadLibrary() {
  const res = await fetch("/api/library");
  const data = await res.json();
  S.folders = data.folders;
  S.clips.clear();
  for (const f of S.folders) for (const c of f.clips) { c.folder = f.name; c.trash = f.trash; S.clips.set(c.path, c); }
  for (const p of [...S.selected]) if (!S.clips.has(p)) S.selected.delete(p);
  if (S.view.type === "folder" && !S.folders.some((f) => f.name === S.view.folder)) S.view = { type: "all", folder: null };
  if (S.editing) {
    const fresh = S.clips.get(S.editing.path);
    if (!fresh) closeEditor();
    else S.editing = fresh;
  }
  renderSidebar();
  renderList();
  renderFolderSelect();
}

function libraryFolders() { return S.folders.filter((f) => !f.trash); }

function renderSidebar() {
  const live = [...S.clips.values()].filter((c) => !c.trash);
  $("#countAll").textContent = live.length || "";
  $("#countFav").textContent = live.filter((c) => c.favorite).length || "";
  const trash = S.folders.find((f) => f.trash);
  $("#countTrash").textContent = trash?.clips.length || "";
  const total = live.reduce((a, c) => a + (c.duration || 0), 0);
  $("#libStats").textContent = `${live.length} clips · ${fmtDur(total)}`;

  const nav = $("#folderList");
  nav.innerHTML = libraryFolders().map((f) => `
    <button class="side-item${f.partial ? " partial" : ""}" data-view="folder" data-folder="${esc(f.name)}" title="${esc(folderLabel(f.name))}">
      <span class="folder-dot" style="background:hsl(${hue(f.name || "~")} 85% 62%)"></span>
      <span class="label">${esc(folderLabel(f.name))}</span><span class="count">${f.clips.length}</span>
    </button>`).join("") || `<p class="muted small" style="padding:6px 10px">No folders yet.</p>`;
  $$(".side-item").forEach((b) => {
    const active = b.dataset.view === S.view.type && (S.view.type !== "folder" || b.dataset.folder === S.view.folder);
    b.classList.toggle("active", active && !S.search);
  });
}

function viewClips() {
  const all = [...S.clips.values()];
  const q = S.search.trim().toLowerCase();
  if (q) return all.filter((c) => !c.trash && (c.name.toLowerCase().includes(q) || folderLabel(c.folder).toLowerCase().includes(q)));
  switch (S.view.type) {
    case "favorites": return all.filter((c) => c.favorite && !c.trash);
    case "trash": return all.filter((c) => c.trash);
    case "recent": {
      const order = recent();
      return order.map((p) => S.clips.get(p)).filter((c) => c && !c.trash);
    }
    case "folder": return all.filter((c) => c.folder === S.view.folder && !c.trash);
    default: return all.filter((c) => !c.trash);
  }
}

function sortClips(list) {
  if (S.view.type === "recent" && !S.search) return list;
  const desc = S.sort.startsWith("-");
  const key = S.sort.replace("-", "");
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return list.sort((a, b) => {
    let r = key === "name" ? coll.compare(a.name, b.name) : (a[key] || 0) - (b[key] || 0);
    if (r === 0 && key !== "name") r = coll.compare(a.name, b.name);
    return desc ? -r : r;
  });
}

function renderList() {
  const clips = sortClips(viewClips());
  S.order = clips.map((c) => c.path);
  const q = S.search.trim();
  const showFolder = q || S.view.type !== "folder";
  const inTrash = S.view.type === "trash" && !q;

  // header
  let title = "All clips", sub = "";
  if (q) title = `Search: “${q}”`;
  else if (S.view.type === "favorites") title = "Favourites";
  else if (S.view.type === "recent") title = "Recently edited";
  else if (S.view.type === "trash") { title = "Trash"; sub = "Deleted and replaced clips wait here. Restore them, or empty the trash to free space."; }
  else if (S.view.type === "folder") title = folderLabel(S.view.folder);
  const total = clips.reduce((a, c) => a + (c.duration || 0), 0);
  const size = clips.reduce((a, c) => a + c.size, 0);
  $("#viewTitle").textContent = title;
  $("#viewSub").textContent = sub || `${clips.length} clip${clips.length === 1 ? "" : "s"} · ${fmtDur(total)} · ${fmtSize(size)}`;
  $("#folderTools").hidden = !(S.view.type === "folder" && !q && S.view.folder !== "");
  $("#btnEmptyTrash").hidden = !(inTrash && clips.length);
  $("#sortBy").value = S.sort;

  const ul = $("#clipList");
  // Play the entrance animation only when the view changes, not on every refresh.
  const viewKey = `${S.view.type}|${S.view.folder}|${q}`;
  if (viewKey !== ul.dataset.view) {
    ul.dataset.view = viewKey;
    ul.classList.add("animate");
    clearTimeout(ul._anim);
    ul._anim = setTimeout(() => ul.classList.remove("animate"), 800);
  }
  ul.innerHTML = clips.map((c, i) => {
    const sub = inTrash ? (c.origin ? `from ${esc(folderLabel(c.origin.includes("/") ? c.origin.split("/")[0] : ""))}` : "deleted clip")
      : showFolder ? esc(folderLabel(c.folder)) : "";
    const cls = ["clip", S.selected.has(c.path) && "selected", S.playing === c.path && "playing", S.editing?.path === c.path && "editing"].filter(Boolean).join(" ");
    return `<li class="${cls}" data-path="${esc(c.path)}" draggable="${!inTrash}" style="animation-delay:${Math.min(i, 30) * 12}ms">
      <label class="check"><input type="checkbox" ${S.selected.has(c.path) ? "checked" : ""} aria-label="Select ${esc(c.stem)}"><span></span></label>
      <button class="c-play" data-act="play" aria-label="Play ${esc(c.stem)}">${S.playing === c.path && !audio.paused ? "❚❚" : "▶"}</button>
      <div class="c-name" data-act="open"><b>${highlight(c.stem, q)}</b>${sub ? `<small>${sub}</small>` : ""}</div>
      <span class="c-dur">${fmtTime(c.duration, false)}</span>
      <span class="c-fmt"><span class="badge ${esc(c.ext)}">${esc(c.ext)}</span></span>
      <span class="c-size">${fmtSize(c.size)}</span>
      <div class="c-actions">
        ${inTrash ? "" : `<button class="icon-btn small ${c.favorite ? "fav-on" : ""}" data-act="fav" aria-label="Favourite">${c.favorite ? "★" : "☆"}</button>`}
        <button class="icon-btn small" data-act="menu" aria-label="More actions">⋯</button>
      </div>
      <div class="clip-playbar"></div>
    </li>`;
  }).join("");

  const empty = !clips.length;
  $("#emptyState").hidden = !empty;
  $(".clip-table-head").hidden = empty;
  if (empty) {
    const [t, x] = q ? ["Nothing matches", "Try a different word — search looks at clip and folder names."]
      : S.view.type === "favorites" ? ["No favourites yet", "Tap the ☆ on any clip to keep it here for quick access."]
      : S.view.type === "trash" ? ["Trash is empty", "Deleted clips and replaced originals land here."]
      : S.view.type === "recent" ? ["Nothing edited yet", "Clips you save from the editor show up here."]
      : ["No clips here yet", "Drop audio files anywhere on this page, or press ✦ Extract to pull dialogues from YouTube."];
    $("#emptyTitle").textContent = t;
    $("#emptyText").textContent = x;
  }
  renderSelbar();
  updateRowProgress();
}

function renderFolderSelect() {
  const sel = $("#outFolder");
  const cur = sel.value;
  sel.innerHTML = libraryFolders().map((f) => `<option value="${esc(f.name)}">${esc(folderLabel(f.name))}</option>`).join("")
    + (libraryFolders().some((f) => f.name === "") ? "" : `<option value="">Loose clips</option>`);
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function setView(type, folder = null) {
  S.view = { type, folder };
  S.search = "";
  $("#search").value = "";
  S.selected.clear();
  $("#sidebar").classList.remove("open");
  renderSidebar();
  renderList();
  $("#clipList").scrollTop = 0;
}

// ---------------------------------------------------------------------------
// selection bar & bulk actions
// ---------------------------------------------------------------------------
function renderSelbar() {
  const n = S.selected.size;
  const visible = S.order.length;
  const inTrash = S.view.type === "trash" && !S.search;
  $("#selbar").hidden = n === 0;
  $("#sbCount").textContent = `${n} selected`;
  $$("#selbar [data-bulk]").forEach((b) => {
    const k = b.dataset.bulk;
    if (k === "restore") b.hidden = !inTrash;
    else if (["merge", "convert", "move", "copy"].includes(k)) b.hidden = inTrash;
    if (k === "merge") b.disabled = n < 2;
    if (k === "delete") b.textContent = inTrash ? "Delete forever" : "🗑 Delete";
  });
  const all = $("#checkAll");
  const selVisible = S.order.filter((p) => S.selected.has(p)).length;
  all.checked = visible > 0 && selVisible === visible;
  all.indeterminate = selVisible > 0 && selVisible < visible;
}

function selectedClips() { return S.order.filter((p) => S.selected.has(p)).map((p) => S.clips.get(p)); }

async function bulk(action, clips = selectedClips()) {
  if (!clips.length) return;
  const paths = clips.map((c) => c.path);
  switch (action) {
    case "merge": return openMergeModal(clips);
    case "convert": return openConvertModal(clips);
    case "move": case "copy": return openMoveModal(clips, action === "copy");
    case "zip": return downloadZip(paths);
    case "restore": {
      const r = await busy(null, () => api("/api/restore", { paths }));
      if (r) { toast(`Restored ${r.paths.length} clip${r.paths.length === 1 ? "" : "s"}`); S.selected.clear(); await loadLibrary(); }
      return;
    }
    case "delete": return deleteClips(clips);
    case "clear": S.selected.clear(); return renderList();
  }
}

async function deleteClips(clips) {
  const paths = clips.map((c) => c.path);
  const forever = clips.every((c) => c.trash);
  if (forever) {
    const ok = await confirmBox("Delete forever?", `This permanently deletes <b>${paths.length}</b> clip${paths.length === 1 ? "" : "s"}. This can't be undone.`, "Delete forever", true);
    if (!ok) return;
  }
  if (paths.includes(S.playing)) { audio.pause(); audio.removeAttribute("src"); S.playing = null; updatePlayerInfo(); }
  const r = await busy(null, () => api("/api/delete", { paths }));
  if (!r) return;
  if (S.editing && paths.includes(S.editing.path)) closeEditor();
  S.selected.clear();
  await loadLibrary();
  if (forever) return toast(`Deleted ${r.removed} clip${r.removed === 1 ? "" : "s"} forever`);
  toast(`Moved ${r.removed} clip${r.removed === 1 ? "" : "s"} to Trash`, "ok", {
    action: {
      label: "Undo", fn: async () => {
        await busy(null, () => api("/api/restore", { paths: r.trashed }));
        await loadLibrary();
      },
    },
  });
}

async function downloadZip(paths) {
  const dismiss = toast(`Packing ${paths.length} clip${paths.length === 1 ? "" : "s"}…`, "info", { timeout: 60000 });
  try {
    const res = await fetch("/api/zip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "ZIP failed");
    const blob = await res.blob();
    const name = (res.headers.get("Content-Disposition") || "").match(/filename="?([^"]+)"?/)?.[1] || "clips.zip";
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) { toast(err.message, "err"); }
  finally { dismiss(); }
}

function folderPicker(current, allowNew = true) {
  const opts = libraryFolders().map((f) => f.name);
  if (!opts.includes("")) opts.unshift("");
  return `<div class="stack">
    <label class="field"><span>Folder</span><select class="select" id="pickFolder">
      ${opts.map((n) => `<option value="${esc(n)}" ${n === current ? "selected" : ""}>${esc(folderLabel(n))}</option>`).join("")}
      ${allowNew ? `<option value="__new">＋ New folder…</option>` : ""}
    </select></label>
    <label class="field" id="newFolderField" hidden><span>New folder name</span><input class="input" id="pickNewFolder" placeholder="e.g. Best of Mohanlal"></label>
  </div>`;
}
function wireFolderPicker(root) {
  const sel = $("#pickFolder", root);
  sel.addEventListener("change", () => { $("#newFolderField", root).hidden = sel.value !== "__new"; if (sel.value === "__new") $("#pickNewFolder", root).focus(); });
  return () => {
    if (sel.value !== "__new") return sel.value;
    const v = $("#pickNewFolder", root).value.trim();
    if (!v) throw new Error("Type a name for the new folder.");
    return v;
  };
}

function openMoveModal(clips, copy) {
  const body = openModal({
    title: `${copy ? "Copy" : "Move"} ${clips.length} clip${clips.length === 1 ? "" : "s"}`,
    body: folderPicker(S.view.type === "folder" ? S.view.folder : ""),
    buttons: [
      { label: "Cancel" },
      {
        label: copy ? "Copy here" : "Move here", cls: "primary", onClick: async () => {
          const folder = getFolder();
          const r = await api("/api/move", { paths: clips.map((c) => c.path), folder, copy });
          toast(`${copy ? "Copied" : "Moved"} ${r.paths.length} clip${r.paths.length === 1 ? "" : "s"} to ${folderLabel(folder)}`);
          S.selected.clear();
          await loadLibrary();
        },
      },
    ],
  });
  const getFolder = wireFolderPicker(body);
}

function formatPillsHtml(name, selected) {
  return Object.entries(FORMAT_INFO).map(([k, [label, desc]]) =>
    `<label class="fmt"><input type="radio" name="${name}" value="${k}" ${k === selected ? "checked" : ""}><b>${label}</b><small>${desc}</small></label>`).join("");
}

function openConvertModal(clips) {
  const body = openModal({
    title: `Convert ${clips.length} clip${clips.length === 1 ? "" : "s"}`,
    body: `<div class="formats">${formatPillsHtml("cvFmt", "mp3")}</div>
      <div class="grid2">
        <label class="field"><span>Quality</span><select class="select" id="cvBitrate"><option value="">Default</option><option>128k</option><option>192k</option><option>256k</option><option>320k</option></select></label>
        <label class="field"><span>Channels</span><select class="select" id="cvCh"><option value="">Keep original</option><option value="mono">Mono</option><option value="stereo">Stereo</option></select></label>
      </div>
      <div class="toggles">
        <label class="toggle"><input type="checkbox" id="cvNorm"><span></span>Normalise loudness</label>
        <label class="toggle"><input type="checkbox" id="cvReplace"><span></span>Replace originals (old ones go to Trash)</label>
      </div>
      <p class="hint muted">Converted files are saved next to the originals. MP4 files get a black picture; open a single clip in the editor for more MP4 styles.</p>`,
    buttons: [
      { label: "Cancel" },
      {
        label: "Convert", cls: "primary", onClick: async () => {
          const format = $("input[name=cvFmt]:checked", body).value;
          const r = await api("/api/convert", {
            paths: clips.map((c) => c.path), format,
            bitrate: $("#cvBitrate", body).value || null, channels: $("#cvCh", body).value || null,
            effects: { normalize: $("#cvNorm", body).checked }, replace: $("#cvReplace", body).checked,
            video: { style: "color", size: "1280x720", color: "000000" },
          });
          toast(`Converted ${r.paths.length} clip${r.paths.length === 1 ? "" : "s"} to ${format.toUpperCase()}`);
          r.paths.forEach(addRecent);
          S.selected.clear();
          await loadLibrary();
        },
      },
    ],
  });
}

function openMergeModal(clips) {
  let items = [...clips];
  const body = openModal({
    title: "Merge clips", wide: true,
    body: `<div class="merge-timeline" id="mgTimeline"></div>
      <ul class="merge-list" id="mgList"></ul>
      <div class="sliders">
        <label class="slider"><span>Gap</span><input type="range" id="mgGap" min="0" max="3" step="0.1" value="0.3"><output>0.3 s</output></label>
        <label class="slider"><span>Crossfade</span><input type="range" id="mgXf" min="0" max="2" step="0.05" value="0"><output>0 s</output></label>
      </div>
      <p class="hint muted" style="margin-top:4px">A crossfade blends each clip into the next and replaces the gap.</p>
      <div class="formats" style="margin-top:14px">${formatPillsHtml("mgFmt", "mp3")}</div>
      <div class="save-fields">
        <label class="field grow"><span>Name</span><input class="input" id="mgName" value="merged_${items.length}_clips"></label>
        <label class="field"><span>Folder</span><select class="select" id="mgFolder">${libraryFolders().map((f) => `<option value="${esc(f.name)}" ${f.name === clips[0].folder ? "selected" : ""}>${esc(folderLabel(f.name))}</option>`).join("")}</select></label>
      </div>
      <div class="toggles"><label class="toggle"><input type="checkbox" id="mgNorm" checked><span></span>Normalise loudness (evens out clips from different sources)</label></div>`,
    buttons: [
      { label: "Cancel" },
      {
        label: "Merge & save", cls: "primary", onClick: async () => {
          const r = await api("/api/merge", {
            paths: items.map((c) => c.path),
            gap: +$("#mgGap", body).value, crossfade: +$("#mgXf", body).value,
            format: $("input[name=mgFmt]:checked", body).value,
            name: $("#mgName", body).value, folder: $("#mgFolder", body).value,
            effects: { normalize: $("#mgNorm", body).checked },
            video: { style: "color", size: "1280x720", color: "000000" },
          });
          addRecent(r.path);
          S.selected.clear();
          await loadLibrary();
          toast("Merged clip saved", "ok", { action: { label: "Open", fn: () => openEditor(S.clips.get(r.path)) } });
        },
      },
    ],
  });
  const list = $("#mgList", body);
  let dragIdx = null;
  const draw = () => {
    const gap = +$("#mgGap", body).value, xf = +$("#mgXf", body).value;
    const total = items.reduce((a, c) => a + (c.duration || 1), 0) + (xf ? -xf : gap) * (items.length - 1);
    $("#mgTimeline", body).innerHTML = items.map((c, i) =>
      `<span style="flex:${c.duration || 1};background:hsl(${(20 + i * 47) % 360} 80% 58%)" title="${esc(c.stem)}">${i + 1}</span>`).join("");
    list.innerHTML = items.map((c, i) => `<li class="merge-item" draggable="true" data-i="${i}">
      <span class="n">${i + 1}</span><span class="nm">${esc(c.stem)}</span><span class="mono muted small">${fmtTime(c.duration, true)}</span>
      <button class="icon-btn tiny" data-mv="-1" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
      <button class="icon-btn tiny" data-mv="1" ${i === items.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
      <button class="icon-btn tiny" data-rm aria-label="Remove">✕</button></li>`).join("");
    $("#modalTitle").textContent = `Merge ${items.length} clips · ${fmtDur(Math.max(total, 0))}`;
    $("#modalFoot .primary").disabled = items.length < 2;
  };
  list.addEventListener("click", (e) => {
    const li = e.target.closest(".merge-item"); if (!li) return;
    const i = +li.dataset.i;
    const mv = e.target.closest("[data-mv]");
    if (mv) { const j = i + +mv.dataset.mv; [items[i], items[j]] = [items[j], items[i]]; draw(); }
    if (e.target.closest("[data-rm]")) { items.splice(i, 1); draw(); }
  });
  list.addEventListener("dragstart", (e) => { dragIdx = +e.target.closest(".merge-item").dataset.i; e.dataTransfer.effectAllowed = "move"; });
  list.addEventListener("dragover", (e) => { e.preventDefault(); $$(".merge-item", list).forEach((x) => x.classList.remove("drag-over")); e.target.closest(".merge-item")?.classList.add("drag-over"); });
  list.addEventListener("drop", (e) => {
    e.preventDefault();
    const li = e.target.closest(".merge-item");
    if (li == null || dragIdx == null) return;
    const [moved] = items.splice(dragIdx, 1);
    items.splice(+li.dataset.i, 0, moved);
    dragIdx = null; draw();
  });
  wireSliders(body);
  $("#mgGap", body).addEventListener("input", draw);
  $("#mgXf", body).addEventListener("input", draw);
  draw();
}

// ---------------------------------------------------------------------------
// clip actions
// ---------------------------------------------------------------------------
async function toggleFavorite(clip) {
  const r = await busy(null, () => api("/api/favorite", { path: clip.path, value: !clip.favorite }));
  if (!r) return;
  clip.favorite = r.favorite;
  renderSidebar();
  renderList();
  if (S.editing?.path === clip.path) renderEditorHead();
}

function startInlineRename(clip) {
  const li = $(`.clip[data-path="${CSS.escape(clip.path)}"]`);
  if (!li) return renameViaPrompt(clip);
  const box = $(".c-name", li);
  box.innerHTML = `<input class="input rename-input" value="${esc(clip.stem)}" aria-label="New name">`;
  const input = $("input", box);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const name = input.value.trim();
    if (save && name && name !== clip.stem) await doRename(clip, name);
    else renderList();
  };
  input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (e) => e.stopPropagation());
}
async function renameViaPrompt(clip) {
  const name = await promptBox("Rename clip", `New name (the .${clip.ext} extension stays)`, clip.stem, "Rename");
  if (name && name !== clip.stem) await doRename(clip, name);
}
async function doRename(clip, name) {
  const r = await busy(null, () => api("/api/rename", { path: clip.path, name }));
  if (!r) return renderList();
  const wasPlaying = S.playing === clip.path, wasEditing = S.editing?.path === clip.path;
  const recentList = recent().map((p) => (p === clip.path ? r.path : p));
  store("ds.recent", JSON.stringify(recentList));
  if (S.selected.delete(clip.path)) S.selected.add(r.path);
  if (wasPlaying) S.playing = r.path;
  if (wasEditing) S.editing.path = r.path;
  await loadLibrary();
  if (wasPlaying) {
    const c = S.clips.get(r.path), t = audio.currentTime, playing = !audio.paused;
    audio.src = mediaUrl(c);
    whenReady(() => { audio.currentTime = t; if (playing) audio.play().catch(() => {}); });
    updatePlayerInfo();
  }
  if (wasEditing) { S.editing = S.clips.get(r.path); renderEditorHead(); $("#outName").value = `${S.editing.stem}_edit`; }
  toast(`Renamed to ${r.path.split("/").pop()}`);
}

function clipMenu(clip, anchor) {
  if (clip.trash) {
    return openMenu(anchor, [
      { icon: "▶", label: "Play", fn: () => togglePlay(clip) },
      { icon: "↺", label: "Restore", fn: () => bulk("restore", [clip]) },
      { icon: "⬇", label: "Download", fn: () => downloadClip(clip) },
      "-",
      { icon: "✕", label: "Delete forever", danger: true, fn: () => deleteClips([clip]) },
    ]);
  }
  openMenu(anchor, [
    { icon: "✎", label: "Open in editor", fn: () => openEditor(clip) },
    { icon: "Aa", label: "Rename", fn: () => startInlineRename(clip) },
    { icon: "⧉", label: "Duplicate", fn: async () => { const r = await busy(null, () => api("/api/move", { paths: [clip.path], folder: clip.folder, copy: true })); if (r) { await loadLibrary(); toast("Duplicated"); } } },
    { icon: "➜", label: "Move to…", fn: () => openMoveModal([clip], false) },
    { icon: "⎘", label: "Copy to…", fn: () => openMoveModal([clip], true) },
    { icon: "⇄", label: "Convert…", fn: () => openConvertModal([clip]) },
    { icon: "⬇", label: "Download", fn: () => downloadClip(clip) },
    { icon: clip.favorite ? "☆" : "★", label: clip.favorite ? "Remove favourite" : "Add to favourites", fn: () => toggleFavorite(clip) },
    "-",
    { icon: "🗑", label: "Move to Trash", danger: true, fn: () => deleteClips([clip]) },
  ]);
}
function downloadClip(clip) {
  const a = Object.assign(document.createElement("a"), { href: mediaUrl(clip, true), download: clip.name });
  a.click();
}

// ---------------------------------------------------------------------------
// player
// ---------------------------------------------------------------------------
const audio = $("#audio");
audio.volume = +(localStorage.getItem("ds.vol") ?? 0.9);
$("#plVol").value = audio.volume;

function loadIntoPlayer(clip) {
  audio.src = mediaUrl(clip);
  audio.playbackRate = +$("#plRate").value;
  S.playing = clip.path;
  S.stopAt = null;
  updatePlayerInfo();
}
function whenReady(fn) {
  if (audio.readyState >= 1) fn();
  else audio.addEventListener("loadedmetadata", fn, { once: true });
}
function playClip(clip, from = null, to = null) {
  if (S.playing !== clip.path) loadIntoPlayer(clip);
  $("#pvAudio").pause(); $("#pvVideo").pause();
  whenReady(() => {
    if (from != null) audio.currentTime = from;
    S.stopAt = to != null ? { from: from ?? 0, to } : null;
    audio.loop = S.loop && !S.stopAt;
    audio.play().catch(() => {});
  });
}
function togglePlay(clip) {
  if (S.playing === clip.path) {
    if (audio.paused) { S.stopAt = null; audio.loop = S.loop; audio.play().catch(() => {}); }
    else audio.pause();
  } else playClip(clip, 0);
}
function updatePlayerInfo() {
  const c = S.clips.get(S.playing);
  $("#plName").textContent = c ? c.stem : "Nothing playing";
  $("#plFolder").textContent = c ? `${folderLabel(c.folder)} · ${c.ext.toUpperCase()}` : "Pick a clip to start";
  $("#plPlay").textContent = audio.paused ? "▶" : "❚❚";
  $("#plArt .eq").classList.toggle("paused", audio.paused);
  $("#plArt").style.background = c ? `linear-gradient(135deg, hsl(${hue(c.folder || "~")} 85% 58%), var(--accent-3))` : "";
  $$(".clip").forEach((li) => {
    const on = li.dataset.path === S.playing;
    li.classList.toggle("playing", on);
    $(".c-play", li).textContent = on && !audio.paused ? "❚❚" : "▶";
  });
  if (S.editing) $("#edPlay").textContent = S.playing === S.editing.path && !audio.paused ? "❚❚" : "▶";
}
function stepClip(dir) {
  if (!S.order.length) return;
  const i = S.order.indexOf(S.playing);
  const j = i < 0 ? 0 : clamp(i + dir, 0, S.order.length - 1);
  if (j === i) return;
  const clip = S.clips.get(S.order[j]);
  playClip(clip, 0);
  if (S.editing) openEditor(clip);
}
function updateRowProgress() {
  const li = S.playing && $(`.clip[data-path="${CSS.escape(S.playing)}"]`);
  $$(".clip-playbar").forEach((b) => b.style.setProperty("--prog", 0));
  if (li && audio.duration) $(".clip-playbar", li).style.setProperty("--prog", audio.currentTime / audio.duration);
}

let raf = 0;
function tick() {
  raf = 0;
  const d = audio.duration || 0, t = audio.currentTime;
  if (S.stopAt && t >= S.stopAt.to) {
    if (S.loop) audio.currentTime = S.stopAt.from;
    else { audio.pause(); audio.currentTime = S.stopAt.to; S.stopAt = null; }
  }
  $("#plNow").textContent = fmtTime(t);
  $("#plDur").textContent = fmtTime(d);
  if (!seeking) setRange($("#plSeek"), d ? (t / d) * 1000 : 0);
  updateRowProgress();
  if (S.editing && S.playing === S.editing.path) {
    S.ed.cursor = t;
    followPlayhead();
    drawWave();
    $("#edNow").textContent = fmtTime(t, true);
  }
  if (!audio.paused) raf = requestAnimationFrame(tick);
}
const kick = () => { if (!raf) raf = requestAnimationFrame(tick); };
audio.addEventListener("play", () => { updatePlayerInfo(); kick(); });
audio.addEventListener("pause", () => { updatePlayerInfo(); kick(); });
audio.addEventListener("seeked", kick);
audio.addEventListener("loadedmetadata", kick);
audio.addEventListener("ended", () => {
  updatePlayerInfo();
  if (S.autoplay && !S.loop) {
    const i = S.order.indexOf(S.playing);
    if (i >= 0 && i < S.order.length - 1) stepClip(1);
  }
});
audio.addEventListener("error", () => { if (audio.getAttribute("src")) toast("This file can't be played in the browser. You can still convert it.", "err"); });

let seeking = false;
function setRange(input, v) {
  input.value = v;
  const p = ((v - input.min) / (input.max - input.min)) * 100;
  input.style.setProperty("--p", `${p}%`);
}
$("#plSeek").classList.add("filled");
$("#plSeek").addEventListener("input", (e) => { seeking = true; if (audio.duration) audio.currentTime = (e.target.value / 1000) * audio.duration; S.stopAt = null; });
$("#plSeek").addEventListener("change", () => { seeking = false; });
$("#plPlay").onclick = () => {
  if (S.playing) togglePlay(S.clips.get(S.playing));
  else if (S.order.length) playClip(S.clips.get(S.order[0]), 0);
};
$("#plPrev").onclick = () => stepClip(-1);
$("#plNext").onclick = () => stepClip(1);
$("#plAuto").setAttribute("aria-pressed", S.autoplay);
$("#plAuto").onclick = (e) => {
  S.autoplay = !S.autoplay;
  e.currentTarget.setAttribute("aria-pressed", S.autoplay);
  store("ds.autoplay", S.autoplay ? "1" : "0");
  toast(S.autoplay ? "Autoplay on — the next clip plays automatically" : "Autoplay off", "info", { timeout: 2000 });
};
$("#plRate").onchange = (e) => { audio.playbackRate = +e.target.value; };
$("#plVol").classList.add("filled");
setRange($("#plVol"), audio.volume);
$("#plVol").addEventListener("input", (e) => { audio.volume = +e.target.value; setRange(e.target, audio.volume); store("ds.vol", audio.volume); });

// ---------------------------------------------------------------------------
// editor: waveform
// ---------------------------------------------------------------------------
const wave = $("#wave"), ruler = $("#ruler");
let actx = null;

async function openEditor(clip) {
  if (!clip) return;
  if (clip.trash) { toast("Restore the clip before editing it.", "info"); return; }
  const same = S.editing?.path === clip.path && S.ed?.mtime === clip.mtime;
  S.editing = clip;
  $("#editor").hidden = false;
  renderEditorHead();
  markRows();
  $("#outName").value = `${clip.stem}_edit`;
  $("#outFolder").value = clip.folder;
  $("#previewBox").hidden = true;
  setFormat(S.exportFormat || fmtOf(clip.ext), false);
  if (same) { resizeWave(); return; }
  resetEffects();
  S.ed = { buffer: null, env: null, peak: 1, duration: clip.duration || 0, sel: null, cursor: 0, view: { start: 0, end: clip.duration || 1 }, mtime: clip.mtime };
  $("#zoom").value = 1;
  updateSelUi();
  $("#edNow").textContent = fmtTime(0, true);
  $("#edDur").textContent = fmtTime(S.ed.duration, true);
  $("#waveLoading").hidden = false;
  $("#waveLoading").innerHTML = `<span class="spinner"></span> Drawing waveform…`;
  resizeWave();
  const token = clip.path + clip.mtime;
  try {
    const buf = await (await fetch(mediaUrl(clip))).arrayBuffer();
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await actx.decodeAudioData(buf);
    if (!S.editing || S.editing.path + S.editing.mtime !== token) return;
    buildEnvelope(decoded);
    S.ed.duration = decoded.duration;
    S.ed.view = { start: 0, end: decoded.duration };
    $("#edDur").textContent = fmtTime(decoded.duration, true);
    $("#waveLoading").hidden = true;
  } catch {
    if (!S.editing || S.editing.path + S.editing.mtime !== token) return;
    $("#waveLoading").innerHTML = `The browser can't draw this format's waveform — you can still type start/end times and convert it.`;
  }
  drawAll();
  updateSummary();
}
function closeEditor() {
  S.editing = null;
  $("#editor").hidden = true;
  $("#pvAudio").pause(); $("#pvVideo").pause();
  markRows();
}
/** Refresh row highlight classes without rebuilding the list (keeps focus, dblclick, scroll). */
function markRows() {
  $$(".clip").forEach((li) => li.classList.toggle("editing", li.dataset.path === S.editing?.path));
}
function renderEditorHead() {
  const c = S.editing;
  $("#edName").textContent = c.stem;
  $("#edName").title = `${c.name} — click to rename`;
  const b = $("#edExt");
  b.textContent = c.ext; b.className = `badge ${c.ext}`;
  $("#edMeta").textContent = `${folderLabel(c.folder)} · ${fmtTime(c.duration, true)} · ${fmtSize(c.size)} · edited ${new Date(c.mtime * 1000).toLocaleString()}`;
  $("#edFav").textContent = c.favorite ? "★" : "☆";
  $("#edFav").classList.toggle("fav-on", c.favorite);
  const dl = $("#edDownload");
  dl.href = mediaUrl(c, true); dl.download = c.name;
}

function buildEnvelope(buffer) {
  const BLOCK = 128;
  const n = Math.ceil(buffer.length / BLOCK);
  const env = new Float32Array(n);
  let peak = 0;
  for (let ch = 0; ch < Math.min(buffer.numberOfChannels, 2); ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) {
      let m = env[i];
      const end = Math.min((i + 1) * BLOCK, data.length);
      for (let j = i * BLOCK; j < end; j++) { const v = data[j] < 0 ? -data[j] : data[j]; if (v > m) m = v; }
      env[i] = m;
      if (m > peak) peak = m;
    }
  }
  S.ed.env = env;
  S.ed.envRate = buffer.sampleRate / BLOCK;
  S.ed.peak = peak || 1;
}

function resizeWave() {
  const dpr = devicePixelRatio || 1;
  for (const c of [wave, ruler]) {
    c.width = Math.max(1, Math.round(c.clientWidth * dpr));
    c.height = Math.max(1, Math.round(c.clientHeight * dpr));
  }
  drawAll();
}
new ResizeObserver(() => { if (S.editing) resizeWave(); }).observe($("#waveWrap"));

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const tToX = (t) => ((t - S.ed.view.start) / (S.ed.view.end - S.ed.view.start)) * wave.width;
const xToT = (x) => S.ed.view.start + (x / wave.width) * (S.ed.view.end - S.ed.view.start);

function drawAll() { if (S.ed) { drawRuler(); drawWave(); updateScrollbar(); } }

function drawRuler() {
  const ctx = ruler.getContext("2d");
  const dpr = devicePixelRatio || 1, W = ruler.width, H = ruler.height;
  ctx.clearRect(0, 0, W, H);
  const span = S.ed.view.end - S.ed.view.start;
  const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
  const step = steps.find((s) => (s / span) * W >= 80 * dpr) || 3600;
  ctx.fillStyle = css("--faint");
  ctx.strokeStyle = css("--line-2");
  ctx.font = `${10 * dpr}px ${css("--mono")}`;
  ctx.textBaseline = "middle";
  const first = Math.ceil(S.ed.view.start / step) * step;
  for (let t = first; t <= S.ed.view.end; t += step) {
    const x = Math.round(tToX(t)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, H * 0.55); ctx.lineTo(x, H); ctx.stroke();
    const label = step < 1 ? fmtTime(t, true).replace(/0+$/, "").replace(/\.$/, "") : fmtTime(t);
    ctx.fillText(label, x + 4 * dpr, H * 0.42);
    for (let k = 1; k < 5; k++) {
      const xs = Math.round(tToX(t + (step * k) / 5)) + 0.5;
      ctx.beginPath(); ctx.moveTo(xs, H * 0.8); ctx.lineTo(xs, H); ctx.stroke();
    }
  }
}

function drawWave() {
  if (!S.ed) return;
  const ctx = wave.getContext("2d");
  const dpr = devicePixelRatio || 1, W = wave.width, H = wave.height, mid = H / 2;
  ctx.clearRect(0, 0, W, H);
  const { sel, env, view } = S.ed;
  const light = document.documentElement.dataset.theme === "light";

  // centre line
  ctx.fillStyle = css("--line");
  ctx.fillRect(0, Math.round(mid), W, 1);

  // selection background
  if (sel) {
    const x0 = tToX(sel.start), x1 = tToX(sel.end);
    ctx.fillStyle = css("--sel");
    ctx.fillRect(x0, 0, x1 - x0, H);
  }

  // bars
  if (env) {
    const bar = Math.max(2, Math.round(3 * dpr)), gapPx = Math.max(1, Math.round(dpr));
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, css("--accent")); grad.addColorStop(0.55, css("--accent-2")); grad.addColorStop(1, css("--accent-3"));
    const playX = tToX(S.ed.cursor);
    const scale = (H * 0.46) / S.ed.peak;
    for (let x = 0; x < W; x += bar + gapPx) {
      const t0 = xToT(x), t1 = xToT(x + bar + gapPx);
      const i0 = Math.max(0, Math.floor(t0 * S.ed.envRate)), i1 = Math.min(env.length, Math.ceil(t1 * S.ed.envRate));
      let m = 0;
      for (let i = i0; i < i1; i++) if (env[i] > m) m = env[i];
      if (i1 <= i0 && i0 < env.length) m = env[i0];
      const h = Math.max(dpr, m * scale);
      const t = (t0 + t1) / 2;
      const inSel = sel && t >= sel.start && t <= sel.end;
      ctx.globalAlpha = x < playX ? 1 : inSel ? 0.9 : light ? 0.5 : 0.42;
      ctx.fillStyle = grad;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, mid - h, bar, h * 2, bar / 2); else ctx.rect(x, mid - h, bar, h * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // selection edges & handles
  if (sel) {
    ctx.fillStyle = css("--accent");
    for (const t of [sel.start, sel.end]) {
      const x = Math.round(tToX(t));
      ctx.fillRect(x - dpr, 0, 2 * dpr, H);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x - 5 * dpr, 0, 10 * dpr, 16 * dpr, 3 * dpr); else ctx.rect(x - 5 * dpr, 0, 10 * dpr, 16 * dpr);
      ctx.fill();
    }
  }

  // hover line
  if (hoverX != null && !drag) {
    ctx.fillStyle = light ? "rgba(0,0,0,.25)" : "rgba(255,255,255,.3)";
    ctx.fillRect(hoverX, 0, dpr, H);
    const label = fmtTime(xToT(hoverX), true);
    ctx.font = `${10.5 * dpr}px ${css("--mono")}`;
    const tw = ctx.measureText(label).width + 10 * dpr;
    const lx = clamp(hoverX + 6 * dpr, 0, W - tw);
    ctx.fillStyle = light ? "rgba(255,255,255,.9)" : "rgba(10,8,20,.85)";
    ctx.fillRect(lx, H - 20 * dpr, tw, 16 * dpr);
    ctx.fillStyle = css("--text");
    ctx.textBaseline = "middle";
    ctx.fillText(label, lx + 5 * dpr, H - 12 * dpr);
  }

  // playhead
  const px = Math.round(tToX(S.ed.cursor));
  if (px >= -2 && px <= W + 2) {
    ctx.shadowColor = css("--accent"); ctx.shadowBlur = 10 * dpr;
    ctx.fillStyle = light ? "#1c1830" : "#ffffff";
    ctx.fillRect(px - dpr / 2, 0, 1.5 * dpr, H);
    ctx.shadowBlur = 0;
    ctx.beginPath(); ctx.moveTo(px - 6 * dpr, 0); ctx.lineTo(px + 6 * dpr, 0); ctx.lineTo(px, 8 * dpr); ctx.fill();
  }
  // view extent note (so a clip without a decoded waveform still shows something)
  if (!env && S.ed.duration) {
    ctx.fillStyle = css("--faint");
  }
}

function followPlayhead() {
  const { view, cursor } = S.ed;
  const span = view.end - view.start;
  if (span >= S.ed.duration - 1e-6) return;
  if (cursor > view.end || cursor < view.start) setViewStart(cursor - span * 0.1);
}
function setViewStart(start) {
  const span = S.ed.view.end - S.ed.view.start;
  start = clamp(start, 0, Math.max(0, S.ed.duration - span));
  S.ed.view = { start, end: start + span };
  drawRuler();
  updateScrollbar();
}
function setZoom(z, anchorT = null) {
  if (!S.ed || !S.ed.duration) return;
  z = clamp(z, 1, 60);
  $("#zoom").value = z;
  const span = S.ed.duration / z;
  const a = anchorT ?? S.ed.cursor;
  const frac = S.ed.view.end > S.ed.view.start ? (a - S.ed.view.start) / (S.ed.view.end - S.ed.view.start) : 0.5;
  S.ed.view = { start: 0, end: span };
  setViewStart(a - span * clamp(frac, 0, 1));
  drawWave();
}
function updateScrollbar() {
  const sb = $("#scroll");
  const span = S.ed.view.end - S.ed.view.start;
  const zoomed = span < S.ed.duration - 1e-3;
  sb.hidden = !zoomed;
  if (zoomed) sb.value = (S.ed.view.start / (S.ed.duration - span)) * 1000;
}
$("#scroll").addEventListener("input", (e) => {
  const span = S.ed.view.end - S.ed.view.start;
  setViewStart((e.target.value / 1000) * (S.ed.duration - span));
  drawWave();
});
$("#zoom").addEventListener("input", (e) => setZoom(+e.target.value));
$("#zoomIn").onclick = () => setZoom(+$("#zoom").value * 1.6);
$("#zoomOut").onclick = () => setZoom(+$("#zoom").value / 1.6);

// pointer interaction
let drag = null, hoverX = null;
const HANDLE_PX = 9;
function eventX(e) { const r = wave.getBoundingClientRect(); return clamp((e.clientX - r.left) * (wave.width / r.width), 0, wave.width); }
function handleAt(x) {
  if (!S.ed.sel) return null;
  const dpr = devicePixelRatio || 1;
  const ds = Math.abs(x - tToX(S.ed.sel.start)), de = Math.abs(x - tToX(S.ed.sel.end));
  if (Math.min(ds, de) > HANDLE_PX * dpr) return null;
  return ds <= de ? "start" : "end";
}
wave.addEventListener("pointerdown", (e) => {
  if (!S.ed || !S.ed.duration) return;
  wave.setPointerCapture(e.pointerId);
  const x = eventX(e);
  const h = handleAt(x);
  drag = { kind: h || "new", anchor: xToT(x), x0: e.clientX, moved: false };
});
wave.addEventListener("pointermove", (e) => {
  if (!S.ed) return;
  const x = eventX(e);
  hoverX = x;
  if (!drag) {
    wave.style.cursor = handleAt(x) ? "ew-resize" : "crosshair";
    return drawWave();
  }
  if (Math.abs(e.clientX - drag.x0) > 3) drag.moved = true;
  if (!drag.moved) return;
  const t = clamp(xToT(x), 0, S.ed.duration);
  if (drag.kind === "new") S.ed.sel = { start: Math.min(drag.anchor, t), end: Math.max(drag.anchor, t) };
  else {
    const other = drag.kind === "start" ? S.ed.sel.end : S.ed.sel.start;
    S.ed.sel = { start: Math.min(other, t), end: Math.max(other, t) };
    if (t > other && drag.kind === "start") drag.kind = "end";
    else if (t < other && drag.kind === "end") drag.kind = "start";
  }
  updateSelUi();
  drawWave();
});
wave.addEventListener("pointerup", (e) => {
  if (!drag) return;
  if (!drag.moved) seekEditor(clamp(xToT(eventX(e)), 0, S.ed.duration));
  else if (S.ed.sel && S.ed.sel.end - S.ed.sel.start < 0.01) S.ed.sel = null;
  else if (currentMode() === "none") setMode("keep");
  drag = null;
  updateSelUi();
  drawWave();
});
wave.addEventListener("pointerleave", () => { hoverX = null; if (!drag) drawWave(); });
wave.addEventListener("dblclick", () => selectAll());
wave.addEventListener("wheel", (e) => {
  if (!S.ed || !S.ed.duration) return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    setZoom(+$("#zoom").value * (e.deltaY < 0 ? 1.25 : 0.8), xToT(eventX(e)));
  } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    e.preventDefault();
    const span = S.ed.view.end - S.ed.view.start;
    setViewStart(S.ed.view.start + ((e.deltaX || e.deltaY) / 600) * span);
    drawWave();
  }
}, { passive: false });

function seekEditor(t) {
  S.ed.cursor = t;
  if (S.playing === S.editing.path) { audio.currentTime = t; S.stopAt = null; }
  $("#edNow").textContent = fmtTime(t, true);
  drawWave();
}
function edTogglePlay() {
  const clip = S.editing;
  if (S.playing === clip.path && !audio.paused) return audio.pause();
  const from = S.ed.cursor >= S.ed.duration - 0.02 ? 0 : S.ed.cursor;
  playClip(clip, from);
}
function edPlaySelection() {
  const s = S.ed.sel;
  if (!s) return edTogglePlay();
  playClip(S.editing, s.start, s.end);
}

// selection UI
function updateSelUi() {
  const s = S.ed?.sel;
  $("#selStart").value = s ? fmtTime(s.start, true) : "—";
  $("#selEnd").value = s ? fmtTime(s.end, true) : "—";
  $("#selLen").textContent = s ? `${(s.end - s.start).toFixed(2)} s` : "";
  updateSummary();
}
function selectAll() { if (!S.ed?.duration) return; S.ed.sel = { start: 0, end: S.ed.duration }; updateSelUi(); drawWave(); }
function clearSel() { if (!S.ed) return; S.ed.sel = null; updateSelUi(); drawWave(); }
function setEdge(which) {
  if (!S.ed) return;
  const t = S.ed.cursor;
  const s = S.ed.sel || { start: 0, end: S.ed.duration };
  if (which === "start") S.ed.sel = { start: Math.min(t, s.end), end: Math.max(t, s.end) };
  else S.ed.sel = { start: Math.min(s.start, t), end: Math.max(s.start, t) };
  if (S.ed.sel.end - S.ed.sel.start < 0.01) S.ed.sel = null;
  else if (currentMode() === "none") setMode("keep");
  updateSelUi(); drawWave();
}
for (const [id, key] of [["#selStart", "start"], ["#selEnd", "end"]]) {
  $(id).addEventListener("change", (e) => {
    const t = parseTime(e.target.value);
    if (t == null || !S.ed) return updateSelUi();
    const s = S.ed.sel || { start: 0, end: S.ed.duration };
    const v = clamp(t, 0, S.ed.duration);
    S.ed.sel = key === "start" ? { start: Math.min(v, s.end), end: Math.max(v, s.end) } : { start: Math.min(s.start, v), end: Math.max(s.start, v) };
    if (currentMode() === "none") setMode("keep");
    updateSelUi(); drawWave();
  });
  $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
}

// ---------------------------------------------------------------------------
// editor: tools
// ---------------------------------------------------------------------------
const currentMode = () => $("input[name=mode]:checked").value;
const setMode = (m) => { $(`input[name=mode][value=${m}]`).checked = true; updateSummary(); };

function wireSliders(root) {
  $$(".slider input[type=range]", root).forEach((inp) => {
    inp.classList.add("filled");
    const out = inp.nextElementSibling;
    const unit = out?.dataset.unit ?? "s";
    const upd = () => {
      const v = +inp.value;
      setRange(inp, v);
      if (out) {
        out.textContent = `${unit === "dB" || unit === "st" ? (v > 0 ? "+" : "") : ""}${v}${unit === "×" ? "×" : ` ${unit}`}`;
        out.classList.toggle("changed", String(v) !== inp.defaultValue);
      }
    };
    inp.addEventListener("input", upd);
    upd();
  });
}
const FX_INPUTS = { gain: "#fxGain", speed: "#fxSpeed", pitch: "#fxPitch", fadeIn: "#fxFadeIn", fadeOut: "#fxFadeOut", normalize: "#fxNormalize", trimSilence: "#fxTrimSilence", reverse: "#fxReverse" };
function readFx() {
  const fx = {};
  for (const [k, sel] of Object.entries(FX_INPUTS)) { const el = $(sel); fx[k] = el.type === "checkbox" ? el.checked : +el.value; }
  return fx;
}
function writeFx(fx) {
  for (const [k, sel] of Object.entries(FX_INPUTS)) {
    const el = $(sel);
    if (el.type === "checkbox") el.checked = !!fx[k]; else el.value = fx[k];
    el.dispatchEvent(new Event("input"));
  }
  onFxChange();
}
function resetEffects() { writeFx(FX_DEFAULTS); }
function onFxChange() {
  const fx = readFx();
  $$(".preset[data-preset]").forEach((b) => {
    const p = PRESETS[b.dataset.preset];
    b.classList.toggle("on", !!p && Object.entries(p).every(([k, v]) => fx[k] === v));
  });
  updateSummary();
}
function fxPayload() {
  const fx = readFx();
  return { gain_db: fx.gain, speed: fx.speed, pitch: fx.pitch, fade_in: fx.fadeIn, fade_out: fx.fadeOut, normalize: fx.normalize, trim_silence: fx.trimSilence, reverse: fx.reverse };
}

function setFormat(fmt, sticky = true) {
  const r = $(`input[name=exFmt][value=${fmt}]`);
  if (r) r.checked = true;
  if (sticky) S.exportFormat = fmt;
  const info = FORMAT_INFO[fmt];
  $("#bitrateField").hidden = !info[2];
  $("#exBitrate").options[0].textContent = info[2] ? `Default (${info[2]})` : "Default";
  $("#videoOpts").hidden = fmt !== "mp4";
  updateVideoUi();
  updateSummary();
}
function videoStyle() { return $("input[name=vstyle]:checked").value; }
function updateVideoUi() {
  const st = videoStyle();
  $("#waveColorField").hidden = st !== "waveform";
  $("#imageField").hidden = st !== "image";
  const root = $("#videoOpts");
  root.style.setProperty("--vcolor", $("#vColor").value);
  root.style.setProperty("--vwave", $("#vWave").value);
}
function videoPayload() {
  return { style: videoStyle(), size: $("#vSize").value, color: $("#vColor").value.slice(1), wave_color: $("#vWave").value.slice(1), image: S.videoImage };
}

function processPayload(extra = {}) {
  let mode = currentMode();
  const sel = S.ed?.sel;
  if (!sel) mode = "none";
  return {
    path: S.editing.path, mode, start: sel?.start ?? null, end: sel?.end ?? null,
    effects: fxPayload(), format: $("input[name=exFmt]:checked").value,
    bitrate: $("#exBitrate").value || null, sample_rate: $("#exRate").value ? +$("#exRate").value : null,
    channels: $("#exChannels").value || null, video: videoPayload(),
    name: $("#outName").value.trim(), folder: $("#outFolder").value, ...extra,
  };
}

function updateSummary() {
  if (!S.editing || !S.ed) return;
  const parts = [];
  const sel = S.ed.sel, mode = currentMode();
  if (sel && mode === "keep") parts.push(`<b>trim</b> to ${fmtTime(sel.start, true)}–${fmtTime(sel.end, true)} (${(sel.end - sel.start).toFixed(2)} s)`);
  else if (sel && mode === "remove") parts.push(`<b>cut out</b> ${fmtTime(sel.start, true)}–${fmtTime(sel.end, true)}`);
  const fx = readFx();
  if (fx.gain) parts.push(`volume ${fx.gain > 0 ? "+" : ""}${fx.gain} dB`);
  if (fx.speed !== 1) parts.push(`speed ${fx.speed}×`);
  if (fx.pitch) parts.push(`pitch ${fx.pitch > 0 ? "+" : ""}${fx.pitch} st`);
  if (fx.fadeIn) parts.push(`fade in ${fx.fadeIn} s`);
  if (fx.fadeOut) parts.push(`fade out ${fx.fadeOut} s`);
  if (fx.normalize) parts.push("normalise");
  if (fx.trimSilence) parts.push("trim silence");
  if (fx.reverse) parts.push("reverse");
  const fmt = $("input[name=exFmt]:checked")?.value || "wav";
  const br = FORMAT_INFO[fmt][2] ? ` ${$("#exBitrate").value || FORMAT_INFO[fmt][2]}` : "";
  const vid = fmt === "mp4" ? { none: " (audio only)", color: " + solid colour", waveform: " + waveform video", image: " + image" }[videoStyle()] : "";
  const conv = fmt !== fmtOf(S.editing.ext) ? `convert to <b>${fmt.toUpperCase()}${br}</b>${vid}` : `keep <b>${fmt.toUpperCase()}${br}</b>${vid}`;
  $("#summary").innerHTML = (parts.length ? `Will ${parts.join(" · ")} and ` : "No edits yet — will ") + conv + ".";
}

async function doPreview(btn) {
  if (!S.editing) return;
  const r = await busy(btn || $("#btnPreview"), () => api("/api/process", processPayload({ preview: true })));
  if (!r) return;
  audio.pause();
  const box = $("#previewBox");
  box.hidden = false;
  const a = $("#pvAudio"), v = $("#pvVideo");
  a.hidden = r.kind !== "audio"; v.hidden = r.kind !== "video";
  const el = r.kind === "video" ? v : a;
  (r.kind === "video" ? a : v).pause();
  el.src = r.preview;
  el.play().catch(() => {});
  box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
async function doSave(replace, btn) {
  if (!S.editing) return;
  const clip = S.editing;
  if (replace) {
    const ok = await confirmBox("Replace the original?", `<b>${esc(clip.name)}</b> will be overwritten with the edited version. The current version moves to <b>Trash</b>, so you can restore it later.`, "Replace original");
    if (!ok) return;
  }
  const payload = processPayload({ replace });
  if (replace && payload.name === `${clip.stem}_edit`) payload.name = clip.stem;
  if (replace && S.playing === clip.path) { audio.pause(); audio.removeAttribute("src"); audio.load(); S.playing = null; }
  const r = await busy(btn, () => api("/api/process", payload));
  if (!r) return;
  addRecent(r.path);
  await loadLibrary();
  const saved = S.clips.get(r.path);
  if (replace) { toast(`Replaced ${clip.name}`, "ok", { action: { label: "View Trash", fn: () => setView("trash") } }); S.editing = null; openEditor(saved); }
  else toast(`Saved ${r.path.split("/").pop()}`, "ok", { action: { label: "Open", fn: () => openEditor(S.clips.get(r.path)) } });
}
async function doSplit() {
  if (!S.editing || !S.ed) return;
  const t = S.ed.cursor;
  const body = openModal({
    title: "Split clip",
    body: `<p>Split <b>${esc(S.editing.stem)}</b> at <b class="mono">${fmtTime(t, true)}</b> into two clips: <i>${esc(S.editing.stem)}_part1</i> and <i>_part2</i>.</p>
      <label class="toggle"><input type="checkbox" id="splitReplace"><span></span>Move the original to Trash</label>`,
    buttons: [
      { label: "Cancel" },
      {
        label: "✂ Split", cls: "primary", onClick: async () => {
          const replace = $("#splitReplace", body).checked;
          if (replace && S.playing === S.editing.path) { audio.pause(); audio.removeAttribute("src"); S.playing = null; }
          const r = await api("/api/split", { path: S.editing.path, at: t, replace });
          r.paths.forEach(addRecent);
          if (replace) closeEditor();
          await loadLibrary();
          toast("Split into two clips", "ok", { action: { label: "Open part 1", fn: () => openEditor(S.clips.get(r.paths[0])) } });
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// uploads & drag-and-drop
// ---------------------------------------------------------------------------
function uploadTarget() {
  return S.view.type === "folder" && !S.search ? S.view.folder : "Uploads";
}
async function uploadFiles(files) {
  files = [...files];
  if (!files.length) return;
  const form = new FormData();
  files.forEach((f) => form.append("files", f));
  const folder = uploadTarget();
  form.append("folder", folder);
  const dismiss = toast(`Uploading ${files.length} file${files.length === 1 ? "" : "s"}…`, "info", { timeout: 600000 });
  try {
    const r = await apiForm("/api/upload", form);
    await loadLibrary();
    toast(`Uploaded ${r.paths.length} file${r.paths.length === 1 ? "" : "s"} to ${folderLabel(folder)}`, "ok", { action: { label: "Open", fn: () => openEditor(S.clips.get(r.paths[0])) } });
  } catch (err) { toast(err.message, "err"); }
  finally { dismiss(); }
}
$("#btnUpload").onclick = () => $("#uploadInput").click();
$("#uploadInput").onchange = (e) => { uploadFiles(e.target.files); e.target.value = ""; };

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  $("#dropTarget").textContent = `into ${folderLabel(uploadTarget())}`;
  if (!$("#modalBack").hidden) return;
  $("#dropOverlay").hidden = false;
});
window.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $("#dropOverlay").hidden = true; } });
window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("#dropOverlay").hidden = true;
  if (e.target.closest?.(".dropzone")) return;  // handled by the extract dialog
  if (!$("#modalBack").hidden) return;
  uploadFiles(e.dataTransfer.files);
});

// drag clips onto sidebar folders to move them
$("#clipList").addEventListener("dragstart", (e) => {
  const li = e.target.closest(".clip");
  if (!li) return;
  const p = li.dataset.path;
  const paths = S.selected.has(p) ? [...S.selected] : [p];
  e.dataTransfer.setData("application/x-clips", JSON.stringify(paths));
  e.dataTransfer.effectAllowed = "copyMove";
  li.classList.add("dragging");
});
$("#clipList").addEventListener("dragend", (e) => e.target.closest?.(".clip")?.classList.remove("dragging"));
$("#folderList").addEventListener("dragover", (e) => {
  if (![...e.dataTransfer.types].includes("application/x-clips")) return;
  const item = e.target.closest(".side-item");
  if (!item) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
  $$(".side-item.drop-hover").forEach((x) => x !== item && x.classList.remove("drop-hover"));
  item.classList.add("drop-hover");
});
$("#folderList").addEventListener("dragleave", (e) => e.target.closest?.(".side-item")?.classList.remove("drop-hover"));
$("#folderList").addEventListener("drop", async (e) => {
  const item = e.target.closest(".side-item");
  const raw = e.dataTransfer.getData("application/x-clips");
  $$(".side-item.drop-hover").forEach((x) => x.classList.remove("drop-hover"));
  if (!item || !raw) return;
  e.preventDefault();
  const folder = item.dataset.folder, copy = e.ctrlKey;
  const r = await busy(null, () => api("/api/move", { paths: JSON.parse(raw), folder, copy }));
  if (!r) return;
  toast(`${copy ? "Copied" : "Moved"} ${r.paths.length} clip${r.paths.length === 1 ? "" : "s"} to ${folderLabel(folder)}`);
  S.selected.clear();
  await loadLibrary();
});

// ---------------------------------------------------------------------------
// extraction jobs
// ---------------------------------------------------------------------------
let extractTab = "clips", jobTimer = null;
function openExtractModal() {
  const body = openModal({
    title: "Extract audio", wide: true,
    body: `<div class="seg" role="tablist">
        <button data-et="clips" class="${extractTab === "clips" ? "active" : ""}">🃏 Dialogue clips</button>
        <button data-et="full" class="${extractTab === "full" ? "active" : ""}">🎵 Full audio</button>
        <button data-et="file" class="${extractTab === "file" ? "active" : ""}">📁 From a file</button>
      </div>
      <div data-ep="clips" class="stack">
        <label class="field"><span>YouTube video or playlist URL</span><input class="input" id="exUrl" placeholder="https://youtube.com/playlist?list=…" autocomplete="off"></label>
        <p class="hint muted" style="margin:0">Runs the full clipper: reads title cards with OCR (exact names and cut points), or splits on silence and names clips with Whisper. Each video gets its own folder. Finished videos are skipped on re-runs.</p>
      </div>
      <div data-ep="full" class="stack" hidden>
        <label class="field"><span>Video URL</span><input class="input" id="fuUrl" placeholder="https://youtu.be/…" autocomplete="off"></label>
        <div class="grid2">
          <label class="field"><span>Format</span><select class="select" id="fuFmt"><option value="mp3">MP3</option><option value="m4a">M4A</option><option value="wav">WAV</option><option value="flac">FLAC</option><option value="opus">OPUS</option></select></label>
          <label class="field"><span>From (optional)</span><input class="input mono" id="fuStart" placeholder="1:23"></label>
          <label class="field"><span>To (optional)</span><input class="input mono" id="fuEnd" placeholder="1:45.5"></label>
          <label class="field"><span>Folder</span><input class="input" id="fuFolder" value="Downloads"></label>
        </div>
        <label class="toggle"><input type="checkbox" id="fuPlaylist"><span></span>If it's a playlist, download every video</label>
        <p class="hint muted" style="margin:0">Saves the whole soundtrack, or just the part between From and To. Handy for grabbing one scene from a full movie upload, then trimming it here.</p>
      </div>
      <div data-ep="file" class="stack" hidden>
        <div class="dropzone" id="exDrop" tabindex="0"><div style="font-size:30px">🎞</div><b>Drop a video or audio file</b><span class="muted">or click to choose. It's split on silence and each clip named with Whisper.</span></div>
        <input type="file" id="exFile" accept="audio/*,video/*,.mkv,.opus,.flac" hidden>
      </div>
      <div id="jobArea" hidden>
        <div class="job-status"><span class="status-pill" id="jobPill">idle</span><b id="jobTitle"></b><span class="muted mono" id="jobTime"></span></div>
        <div class="console" id="console" aria-live="off"></div>
      </div>`,
    buttons: [
      { label: "Close" },
      { label: "■ Stop", id: "btnStopJob", cls: "ghost danger", onClick: async () => { await api("/api/extract/stop"); toast("Stopping…", "info"); return false; } },
      { label: "✦ Start", id: "btnStartJob", cls: "primary", onClick: startExtract },
    ],
  });
  const showTab = (t) => {
    extractTab = t;
    $$(".seg button", body).forEach((b) => b.classList.toggle("active", b.dataset.et === t));
    $$("[data-ep]", body).forEach((p) => (p.hidden = p.dataset.ep !== t));
    $("#btnStartJob").hidden = t === "file";
  };
  $$(".seg button", body).forEach((b) => (b.onclick = () => showTab(b.dataset.et)));
  showTab(extractTab);
  const drop = $("#exDrop", body), fileIn = $("#exFile", body);
  drop.onclick = () => fileIn.click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") fileIn.click(); };
  fileIn.onchange = () => fileIn.files[0] && startFileExtract(fileIn.files[0]);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("hover"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("hover"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("hover"); if (e.dataTransfer.files[0]) startFileExtract(e.dataTransfer.files[0]); });
  for (const id of ["#exUrl", "#fuUrl"]) $(id, body).addEventListener("keydown", (e) => { if (e.key === "Enter") $("#btnStartJob").click(); });
  S.job.rendered = 0;
  renderJob(S.job.last, true);
}
async function startExtract() {
  let payload;
  if (extractTab === "clips") payload = { mode: "clips", url: $("#exUrl").value.trim() };
  else payload = { mode: "full", url: $("#fuUrl").value.trim(), format: $("#fuFmt").value, start: $("#fuStart").value, end: $("#fuEnd").value, folder: $("#fuFolder").value, playlist: $("#fuPlaylist").checked };
  await api("/api/extract", payload);
  resetJobView();
  pollJob();
  return false;
}
async function startFileExtract(file) {
  const form = new FormData();
  form.append("file", file);
  const dismiss = toast(`Uploading ${file.name}…`, "info", { timeout: 600000 });
  try { await apiForm("/api/extract/file", form); resetJobView(); pollJob(); }
  catch (err) { toast(err.message, "err"); }
  finally { dismiss(); }
}
function resetJobView() {
  S.job = { id: null, total: 0, running: true, lines: [], rendered: 0 };
  const c = $("#console");
  if (c) c.innerHTML = "";
}
async function pollJob() {
  clearTimeout(jobTimer);
  let r;
  try { r = await (await fetch(`/api/extract/status?since=${S.job.id ? S.job.total : 0}`)).json(); }
  catch { jobTimer = setTimeout(pollJob, 3000); return; }
  const j = r.job;
  if (!j) return renderJob(null);
  const wasRunning = S.job.running;
  if (j.id !== S.job.id) {
    S.job = { id: j.id, total: 0, running: j.running, lines: [], rendered: 0, announced: S.job.announced };
    if ($("#console")) $("#console").innerHTML = "";
  }
  S.job.lines.push(...j.lines);
  if (S.job.lines.length > 3000) { S.job.lines.splice(0, S.job.lines.length - 3000); S.job.rendered = 0; if ($("#console")) $("#console").innerHTML = ""; }
  S.job.total = j.total;
  S.job.running = j.running;
  S.job.last = j;
  renderJob(j);
  if (j.running) jobTimer = setTimeout(pollJob, 900);
  else if (wasRunning && S.job.announced !== j.id) {
    S.job.announced = j.id;
    await loadLibrary();
    if (j.exit_code === 0) toast("Extraction finished — new clips are in the library", "ok", { action: { label: "Show", fn: () => setView("all") } });
    else toast(`Job ended with code ${j.exit_code}. Check the log for details.`, "err", { action: { label: "Log", fn: openExtractModal } });
  }
}
function lineClass(t) {
  if (/error|failed|traceback|exception/i.test(t)) return "err";
  if (/successfully|model ready|found \d+ title cards|-> \d+ clips|\[download\] 100%/i.test(t)) return "ok";
  return "";
}
function renderJob(j, fresh = false) {
  const btn = $("#btnJob");
  btn.hidden = !(j && j.running);
  if (j && j.running) $("#jobLabel").textContent = `Extracting · ${fmtTime(j.elapsed)}`;
  const area = $("#jobArea");
  if (!area || $("#modalBack").hidden) return;
  $("#btnStopJob").hidden = !(j && j.running);
  $("#btnStartJob").disabled = !!(j && j.running);
  if (!j) { area.hidden = true; return; }
  area.hidden = false;
  const pill = $("#jobPill");
  pill.className = `status-pill ${j.running ? "running" : j.exit_code === 0 ? "done" : "failed"}`;
  pill.textContent = j.running ? "running" : j.exit_code === 0 ? "finished" : `stopped · code ${j.exit_code}`;
  $("#jobTitle").textContent = j.title;
  $("#jobTime").textContent = fmtTime(j.elapsed);
  const c = $("#console");
  const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 40;
  if (fresh) { c.innerHTML = ""; S.job.rendered = 0; }
  c.querySelector(".live")?.remove();
  const frag = document.createDocumentFragment();
  for (const line of (S.job.lines || []).slice(S.job.rendered)) {
    const d = document.createElement("div");
    d.textContent = line || " ";
    const cls = lineClass(line);
    if (cls) d.className = cls;
    frag.append(d);
  }
  S.job.rendered = (S.job.lines || []).length;
  c.append(frag);
  if (j.live) { const d = document.createElement("div"); d.className = "live"; d.textContent = j.live; c.append(d); }
  if (!c.childElementCount) c.innerHTML = `<div class="muted">Waiting for output…</div>`;
  if (atBottom || fresh) c.scrollTop = c.scrollHeight;
}
$("#btnExtract").onclick = openExtractModal;
$("#btnJob").onclick = openExtractModal;

// ---------------------------------------------------------------------------
// shortcuts
// ---------------------------------------------------------------------------
const SHORTCUTS = [
  ["Space", "Play / pause"], ["P", "Play selection"], ["L", "Loop on/off"], ["[  /  ]", "Selection start / end at playhead"],
  ["A", "Select whole clip"], ["Esc", "Clear selection · close"], ["S", "Split at playhead"], ["← / →", "Nudge playhead 0.5 s"],
  ["Alt + ← / →", "Nudge 0.05 s"], ["Shift + ← / →", "Previous / next clip"], ["+ / −", "Zoom waveform"], ["Ctrl + Enter", "Preview edit"],
  ["Ctrl + S", "Save as new clip"], ["F2", "Rename"], ["F", "Favourite"], ["Delete", "Move clip to Trash"], ["/", "Search"], ["?", "This help"],
];
function openHelp() {
  openModal({
    title: "Keyboard shortcuts",
    body: `<div class="shortcuts">${SHORTCUTS.map(([k, d]) => `<div><span>${esc(d)}</span><kbd>${esc(k)}</kbd></div>`).join("")}</div>
      <p class="hint muted">Tip: drag clips onto a folder in the sidebar to move them (hold Ctrl to copy). Drop audio files anywhere to upload.</p>`,
    buttons: [{ label: "Got it", cls: "primary" }],
  });
}
$("#btnHelp").onclick = openHelp;

document.addEventListener("keydown", (e) => {
  const tag = e.target.tagName;
  const typing = (tag === "INPUT" && !["checkbox", "radio", "range", "color"].includes(e.target.type)) || tag === "TEXTAREA" || tag === "SELECT" || e.target.isContentEditable;
  const modalOpen = !$("#modalBack").hidden;
  if (e.key === "Escape") {
    if ($("#ctxMenu")) return closeMenu();
    if (modalOpen) return closeModal();
    if (typing) return e.target.blur();
    if (S.ed?.sel) return clearSel();
    if (S.editing) return closeEditor();
    if (S.selected.size) { S.selected.clear(); return renderList(); }
    return;
  }
  if (modalOpen) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); if (S.editing) doSave(false, $("#btnSave")); return; }
  if (ctrl && e.key === "Enter") { e.preventDefault(); if (S.editing) doPreview(); return; }
  if (typing || ctrl) return;
  const ed = S.editing && S.ed;
  switch (e.key) {
    case " ":
      e.preventDefault();
      if (ed) edTogglePlay();
      else $("#plPlay").click();
      break;
    case "/": e.preventDefault(); $("#search").focus(); break;
    case "?": openHelp(); break;
    case "p": case "P": if (ed) edPlaySelection(); break;
    case "l": case "L": $("#edLoop").click(); break;
    case "[": if (ed) setEdge("start"); break;
    case "]": if (ed) setEdge("end"); break;
    case "a": case "A": if (ed) selectAll(); break;
    case "s": case "S": if (ed) doSplit(); break;
    case "f": case "F": { const c = S.editing || S.clips.get(S.playing); if (c && !c.trash) toggleFavorite(c); break; }
    case "F2": { const c = S.editing || S.clips.get(S.playing); if (c && !c.trash) startInlineRename(c); e.preventDefault(); break; }
    case "Delete": { const c = S.editing; if (c) deleteClips([c]); else if (S.selected.size) bulk("delete"); break; }
    case "+": case "=": if (ed) setZoom(+$("#zoom").value * 1.6); break;
    case "-": case "_": if (ed) setZoom(+$("#zoom").value / 1.6); break;
    case "ArrowLeft": case "ArrowRight": {
      const dir = e.key === "ArrowLeft" ? -1 : 1;
      if (e.shiftKey) { e.preventDefault(); stepClip(dir); break; }
      if (ed) { e.preventDefault(); seekEditor(clamp(S.ed.cursor + dir * (e.altKey ? 0.05 : 0.5), 0, S.ed.duration)); followPlayhead(); drawAll(); }
      else if (S.playing) { e.preventDefault(); audio.currentTime = clamp(audio.currentTime + dir * 2, 0, audio.duration || 0); }
      break;
    }
  }
});

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------
$("#clipList").addEventListener("click", (e) => {
  const li = e.target.closest(".clip");
  if (!li || e.target.closest(".rename-input")) return;
  const clip = S.clips.get(li.dataset.path);
  if (!clip) return;
  const cb = e.target.closest(".check input");
  if (cb) {
    const paths = S.order;
    if (e.shiftKey && S.lastChecked && paths.includes(S.lastChecked)) {
      const [a, b] = [paths.indexOf(S.lastChecked), paths.indexOf(clip.path)].sort((x, y) => x - y);
      paths.slice(a, b + 1).forEach((p) => (cb.checked ? S.selected.add(p) : S.selected.delete(p)));
    } else if (cb.checked) S.selected.add(clip.path);
    else S.selected.delete(clip.path);
    S.lastChecked = clip.path;
    return renderList();
  }
  if (e.target.closest(".check")) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "play") return togglePlay(clip);
  if (act === "fav") return toggleFavorite(clip);
  if (act === "menu") return clipMenu(clip, e.target.closest("[data-act]"));
  if (clip.trash) return togglePlay(clip);
  // Double-click on a name = rename. Opening the editor narrows the list, so when it's closed
  // wait a moment before opening it; otherwise the second click would land on another element.
  if (e.detail >= 2 && openTimer.clip) {
    clearTimeout(openTimer.id);
    const target = openTimer.clip;
    openTimer.clip = null;
    return startInlineRename(target);
  }
  clearTimeout(openTimer.id);
  openTimer.clip = act === "open" ? clip : null;
  if (S.editing || act !== "open") openEditor(clip);
  else openTimer.id = setTimeout(() => { openTimer.clip = null; openEditor(clip); }, 230);
  if (S.editing) setTimeout(() => { openTimer.clip = null; }, 400);
});
const openTimer = { id: 0, clip: null };
$("#clipList").addEventListener("contextmenu", (e) => {
  const li = e.target.closest(".clip");
  if (!li || e.target.closest("input")) return;
  e.preventDefault();
  const clip = S.clips.get(li.dataset.path);
  const anchor = { getBoundingClientRect: () => ({ right: e.clientX + 200, bottom: e.clientY, top: e.clientY }) };
  clipMenu(clip, anchor);
});
$("#checkAll").addEventListener("change", (e) => {
  if (e.target.checked) S.order.forEach((p) => S.selected.add(p));
  else S.order.forEach((p) => S.selected.delete(p));
  renderList();
});
$("#selbar").addEventListener("click", (e) => { const b = e.target.closest("[data-bulk]"); if (b) bulk(b.dataset.bulk); });

document.querySelector(".sidebar").addEventListener("click", (e) => {
  const b = e.target.closest(".side-item");
  if (b) setView(b.dataset.view, b.dataset.view === "folder" ? b.dataset.folder : null);
});
$("#btnSidebar").onclick = () => $("#sidebar").classList.toggle("open");
$("#btnNewFolder").onclick = async () => {
  const name = await promptBox("New folder", "Folder name", "", "Create");
  if (!name) return;
  const r = await busy(null, () => api("/api/folder/create", { name }));
  if (r) { await loadLibrary(); setView("folder", r.name); toast(`Created ${r.name}`); }
};
$("#btnRenameFolder").onclick = async () => {
  const old = S.view.folder;
  const name = await promptBox("Rename folder", "New folder name", old, "Rename");
  if (!name || name === old) return;
  const r = await busy(null, () => api("/api/folder/rename", { folder: old, name }));
  if (!r) return;
  const prefix = `${old}/`;
  store("ds.recent", JSON.stringify(recent().map((p) => (p.startsWith(prefix) ? `${r.name}/${p.slice(prefix.length)}` : p))));
  if (S.playing?.startsWith(prefix)) S.playing = `${r.name}/${S.playing.slice(prefix.length)}`;
  if (S.editing?.path.startsWith(prefix)) S.editing.path = `${r.name}/${S.editing.path.slice(prefix.length)}`;
  S.view.folder = r.name;
  await loadLibrary();
  toast(`Renamed folder to ${r.name}`);
};
$("#btnDeleteFolder").onclick = async () => {
  const f = S.view.folder;
  const n = S.folders.find((x) => x.name === f)?.clips.length || 0;
  const ok = await confirmBox("Delete folder?", `<b>${esc(f)}</b> will be removed and its <b>${n}</b> clip${n === 1 ? "" : "s"} moved to Trash.`, "Delete folder", true);
  if (!ok) return;
  if (S.editing?.folder === f) closeEditor();
  const r = await busy(null, () => api("/api/folder/delete", { folder: f }));
  if (r) { setView("all"); await loadLibrary(); toast(`Deleted folder ${f}`); }
};
$("#btnEmptyTrash").onclick = async () => {
  const ok = await confirmBox("Empty trash?", "Every clip in the Trash will be deleted permanently.", "Empty trash", true);
  if (!ok) return;
  const r = await busy(null, () => api("/api/trash/empty"));
  if (r) { S.selected.clear(); await loadLibrary(); toast(`Deleted ${r.removed} clip${r.removed === 1 ? "" : "s"} forever`); }
};
$("#sortBy").onchange = (e) => { S.sort = e.target.value; store("ds.sort", S.sort); renderList(); };
let searchTimer = null;
$("#search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { S.search = e.target.value; S.selected.clear(); renderSidebar(); renderList(); }, 120);
});
$("#search").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && S.order.length) openEditor(S.clips.get(S.order[0]));
  if (e.key === "Escape") { e.target.value = ""; S.search = ""; renderSidebar(); renderList(); }
});

// editor controls
$("#edClose").onclick = closeEditor;
$("#edPlay").onclick = edTogglePlay;
$("#edPlaySel").onclick = edPlaySelection;
$("#edLoop").onclick = (e) => {
  S.loop = !S.loop;
  e.currentTarget.setAttribute("aria-pressed", S.loop);
  audio.loop = S.loop && !S.stopAt;
};
$("#edFav").onclick = () => S.editing && toggleFavorite(S.editing);
$("#edRename").onclick = () => S.editing && renameViaPrompt(S.editing);
$("#edName").onclick = () => S.editing && renameViaPrompt(S.editing);
$("#edName").onkeydown = (e) => { if (e.key === "Enter") renameViaPrompt(S.editing); };
$("#setIn").onclick = () => setEdge("start");
$("#setOut").onclick = () => setEdge("end");
$("#selAll").onclick = selectAll;
$("#selClear").onclick = clearSel;
$("#splitHere").onclick = doSplit;
$$(".tab").forEach((t) => (t.onclick = () => {
  $$(".tab").forEach((x) => x.classList.toggle("active", x === t));
  $$(".tab-panel").forEach((p) => (p.hidden = p.dataset.panel !== t.dataset.tab));
}));
$$("input[name=mode]").forEach((r) => r.addEventListener("change", () => { updateSummary(); if (r.value !== "none" && !S.ed?.sel) toast("Drag on the waveform to select a region first.", "info", { timeout: 2500 }); }));
wireSliders($("#editor"));
Object.values(FX_INPUTS).forEach((sel) => $(sel).addEventListener(sel.startsWith("#fxN") || sel.startsWith("#fxT") || sel.startsWith("#fxR") ? "change" : "input", onFxChange));
$("#presets").addEventListener("click", (e) => {
  const b = e.target.closest("[data-preset]");
  if (!b) return;
  if (b.dataset.preset === "reset") return resetEffects();
  writeFx({ ...FX_DEFAULTS, ...PRESETS[b.dataset.preset] });
});
$("#formatPills").innerHTML = formatPillsHtml("exFmt", "wav");
$("#formatPills").addEventListener("change", (e) => setFormat(e.target.value));
for (const id of ["#exBitrate", "#exRate", "#exChannels", "#vSize"]) $(id).addEventListener("change", updateSummary);
$$("input[name=vstyle]").forEach((r) => r.addEventListener("change", () => { updateVideoUi(); updateSummary(); }));
$("#vColor").addEventListener("input", updateVideoUi);
$("#vWave").addEventListener("input", updateVideoUi);
$("#vImageBtn").onclick = () => $("#vImage").click();
$("#vImage").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const form = new FormData();
  form.append("image", f);
  const r = await busy($("#vImageBtn"), () => apiForm("/api/upload-image", form));
  if (!r) return;
  S.videoImage = r.image;
  $("#vImageBtn").textContent = f.name;
  const prev = $("#vsImgPrev");
  prev.style.backgroundImage = `url(${URL.createObjectURL(f)})`;
  prev.textContent = "";
  e.target.value = "";
};
$("#btnPreview").onclick = (e) => doPreview(e.currentTarget);
$("#btnSave").onclick = (e) => doSave(false, e.currentTarget);
$("#btnReplace").onclick = (e) => doSave(true, e.currentTarget);
$("#pvClose").onclick = () => { $("#pvAudio").pause(); $("#pvVideo").pause(); $("#previewBox").hidden = true; };

// modal & theme
$("#modalClose").onclick = closeModal;
$("#modalBack").addEventListener("pointerdown", (e) => { if (e.target === e.currentTarget) closeModal(); });
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  store("ds.theme", t);
  if (S.editing) drawAll();
}
$("#btnTheme").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
applyTheme(localStorage.getItem("ds.theme") || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"));

// boot
(async () => {
  try { await loadLibrary(); }
  catch { toast("Couldn't reach the server. Is `python src/webui.py` still running?", "err", { timeout: 20000 }); }
  pollJob();
})();
