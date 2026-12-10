"use strict";
/* AudioMix — интерфейс. Вся обработка звука выполняется ffmpeg на локальном сервере,
   прослушивание — потоком через Web Audio (работает и в WebKit/Safari, и в Chrome). */

const TOKEN = new URLSearchParams(location.search).get("t") || "";
const $ = (id) => document.getElementById(id);
const LANE_H = 86, RULER_H = 30, PAD = 16, EDGE = 7;
const STORE_KEY = "audiomix.project.v2", OLD_STORE_KEY = "audiomix.project.v1", PREF_KEY = "audiomix.prefs.v1";
const RATE = 48000;

const CURVES = [
  ["tri", "Линейная"], ["qsin", "Плавная"], ["hsin", "S-образная"],
  ["log", "Логарифм."], ["exp", "Экспонента"],
];
const COLORS = {
  voice: ["#7a5cff", "#00c2ff"], music: ["#00c7a6", "#00a3ff"], muted: ["#aab2c8", "#c9cfdd"],
};
const FONT = () => getComputedStyle(document.body).fontFamily;
const MONO = () => getComputedStyle(document.body).getPropertyValue("--mono");

// ------------------------------------------------------------------ модель
function defaultProject() {
  return {
    tracks: [], length_mode: "voice", tail: 2.0, manual_length: 60.0,
    master_volume_db: 0, master_fade_in: 0, master_fade_out: 0,
    ducking: false, duck_preset: "medium", normalize: false, target_lufs: -16, limiter: true,
  };
}
function mkClip(info) {
  return { path: info.path, name: info.name, duration: info.duration || 0,
           trim_start: 0, trim_end: null, gain_db: 0, gap: 0 };
}
function normTrack(t) {
  // понимает и старый формат (один файл прямо в дорожке)
  const clips = Array.isArray(t.clips) ? t.clips :
    [{ path: t.path, name: t.name, duration: t.duration, trim_start: t.trim_start || 0, trim_end: t.trim_end ?? null }];
  return {
    name: t.name || (clips[0] && clips[0].name) || "", role: t.role || "music", volume_db: t.volume_db || 0,
    muted: !!t.muted, offset: t.offset || 0, fade_in: t.fade_in || 0, fade_out: t.fade_out || 0,
    fade_curve: t.fade_curve || "qsin", loop: !!t.loop, loop_crossfade: t.loop_crossfade ?? 1,
    crossfade: t.crossfade || 0,
    clips: clips.filter((c) => c && c.path).map((c) => ({ ...mkClip(c), ...c })),
  };
}
const clipEnd = (c) => {
  const end = c.trim_end == null ? c.duration : Math.min(c.trim_end, c.duration || c.trim_end);
  return Math.max(end, c.trim_start);
};
const clipLen = (c) => Math.max(0, clipEnd(c) - c.trim_start);
function layoutOf(t) {
  const out = []; let tt = 0, prev = null;
  t.clips.forEach((c, idx) => {
    const seg = clipLen(c);
    if (seg <= 0) return;
    let start, xf = 0;
    if (prev == null) start = 0;
    else if (c.gap > 0) start = tt + c.gap;
    else { xf = t.crossfade > 0 ? Math.min(t.crossfade, prev / 2, seg / 2) : 0; start = tt - xf; }
    out.push({ c, idx, start, seg, xf });
    tt = start + seg; prev = seg;
  });
  return out;
}
const segLen = (t) => { const l = layoutOf(t); return l.length ? l[l.length - 1].start + l[l.length - 1].seg : 0; };
const loopSeam = (t) => (t.loop_crossfade > 0 ? Math.max(0, Math.min(t.loop_crossfade, segLen(t) / 4)) : 0);
function seqPos(t, local, seq = segLen(t), x = loopSeam(t)) {
  if (!t.loop || local < seq || seq <= 0) return local;
  return x + ((local - x) % (seq - x));
}
const naturalEnd = (t) => t.offset + segLen(t);
function playLen(t, mixEnd) {
  const avail = mixEnd - t.offset;
  if (t.loop && segLen(t) > 0) return Math.max(0, avail);
  return Math.max(0, Math.min(segLen(t), avail));
}
function effFades(t, mixEnd) {
  const L = playLen(t, mixEnd);
  let fi = Math.max(0, Math.min(t.fade_in, L)), fo = Math.max(0, Math.min(t.fade_out, L));
  if (fi + fo > L && L > 0) { const k = L / (fi + fo); fi *= k; fo *= k; }
  return [fi, fo];
}
function fadeShape(x, c) {
  x = Math.max(0, Math.min(1, x));
  if (c === "qsin") return Math.sin(x * Math.PI / 2);
  if (c === "hsin") return (1 - Math.cos(Math.PI * x)) / 2;
  if (c === "log") return x > 0 ? Math.max(0, Math.min(1, 1 + 0.2 * Math.log10(x))) : 0;
  if (c === "exp") return Math.exp(-11.512925464970227 * (1 - x));
  return x;
}
function gainAt(t, time, mixEnd) {
  const L = playLen(t, mixEnd), local = time - t.offset;
  if (t.muted || local < 0 || local > L) return 0;
  let g = Math.pow(10, t.volume_db / 20);
  const [fi, fo] = effFades(t, mixEnd);
  if (fi > 0 && local < fi) g *= fadeShape(local / fi, t.fade_curve);
  if (fo > 0 && local > L - fo) g *= fadeShape((L - local) / fo, t.fade_curve);
  return g;
}
function activeTracks(p) { return p.tracks.filter((t) => !t.muted && segLen(t) > 0); }
function mixLength(p) {
  const act = activeTracks(p);
  if (p.length_mode === "manual") return Math.max(0, p.manual_length);
  if (p.length_mode === "voice") {
    const v = act.filter((t) => t.role === "voice");
    if (v.length) return Math.max(...v.map(naturalEnd)) + Math.max(0, p.tail);
  }
  if (!act.length) return 0;
  const nl = act.filter((t) => !t.loop);
  return Math.max(...(nl.length ? nl : act).map(naturalEnd));
}
function guessRole(name, tracks) {
  const n = name.toLowerCase();
  if (["voice", "vocal", "speech", "narrat", "голос", "диктор", "речь", "озвуч"].some((k) => n.includes(k))) return "voice";
  if (["music", "bgm", "back", "музык", "фон", "minus", "минус"].some((k) => n.includes(k))) return "music";
  return tracks.some((t) => t.role === "voice") ? "music" : "voice";
}
function newTrack(info, tracks) {
  const role = guessRole(info.name, tracks);
  const t = normTrack({ clips: [mkClip(info)], name: info.name, role });
  if (role === "music") Object.assign(t, { volume_db: -14, fade_in: 1.5, fade_out: 3, loop: true, crossfade: 2 });
  return t;
}
function sanitize(t) {
  t.offset = Math.max(0, t.offset);
  t.fade_in = Math.max(0, t.fade_in); t.fade_out = Math.max(0, t.fade_out);
  t.crossfade = Math.max(0, t.crossfade || 0); t.loop_crossfade = Math.max(0, t.loop_crossfade || 0);
  for (const c of t.clips) {
    c.gap = Math.max(0, c.gap || 0);
    if (c.duration > 0) {
      c.trim_start = Math.max(0, Math.min(c.trim_start, Math.max(0, c.duration - 0.05)));
      if (c.trim_end != null) {
        c.trim_end = Math.min(c.trim_end, c.duration);
        if (c.trim_end <= c.trim_start + 0.05) c.trim_end = Math.min(c.duration, c.trim_start + 0.05);
        if (c.trim_end >= c.duration - 1e-3) c.trim_end = null;
      }
    }
  }
  t.name = t.clips.length ? (t.clips.length > 1 ? `${t.clips[0].name} + ещё ${t.clips.length - 1}` : t.clips[0].name) : t.name;
}

// ------------------------------------------------------------------ время
function fmt(sec, precise = true) {
  if (sec == null || !isFinite(sec)) return "";
  const neg = sec < 0; sec = Math.abs(sec);
  let m = Math.floor(sec / 60); const s = sec - m * 60; const h = Math.floor(m / 60); m %= 60;
  const ss = precise ? s.toFixed(2).padStart(5, "0") : String(Math.floor(s)).padStart(2, "0");
  return (neg ? "-" : "") + (h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`);
}
function parseTime(text) {
  let s = String(text).trim().replace(",", ".");
  if (!s) throw new Error("empty");
  const neg = s.startsWith("-"); if (neg) s = s.slice(1);
  const parts = s.split(":");
  if (parts.length > 3) throw new Error("bad");
  let total = 0;
  for (const p of parts) {
    const v = p === "" ? 0 : Number(p);
    if (!isFinite(v)) throw new Error("bad");
    total = total * 60 + v;
  }
  return neg ? -total : total;
}
const dbPct = (db) => Math.round(Math.pow(10, db / 20) * 100);
const sign = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1).replace(/\.0$/, "");

// ------------------------------------------------------------------ состояние
const S = {
  p: defaultProject(), sel: null, clip: 0, playhead: 0, pps: 20, autoFit: true, peaks: {}, missing: new Set(),
  info: null, playing: false, restartTimer: null, drag: null, projectName: "проект", hoverClip: null,
};
const H = { stack: [], idx: -1 };

// ------------------------------------------------------------------ API
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "X-Token": TOKEN, "Content-Type": "application/json", ...(opts.headers || {}) } });
  let data = null;
  try { data = await res.json(); } catch (e) { /* пусто */ }
  if (!res.ok) throw new Error((data && data.error) || `Ошибка ${res.status}`);
  return data;
}
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body || {}) });
const projectPayload = () => JSON.parse(JSON.stringify(S.p));

// ------------------------------------------------------------------ тосты
function toast(msg, kind = "", ms = 4200) {
  const el = document.createElement("div");
  el.className = "toast " + kind; el.textContent = msg;
  $("toasts").appendChild(el);
  if (ms) setTimeout(() => { el.style.transition = "opacity .3s"; el.style.opacity = 0; setTimeout(() => el.remove(), 300); }, ms);
  return el;
}

// ------------------------------------------------------------------ история
function snapshot() { return JSON.stringify({ p: S.p, sel: S.sel, clip: S.clip }); }
function persist() { try { localStorage.setItem(STORE_KEY, JSON.stringify({ p: S.p, name: S.projectName })); } catch (e) { /* */ } }
function commit() {
  const snap = snapshot();
  if (H.stack[H.idx] !== snap) {
    H.stack = H.stack.slice(0, H.idx + 1); H.stack.push(snap);
    if (H.stack.length > 150) H.stack.shift();
    H.idx = H.stack.length - 1;
  }
  persist(); renderAll(); scheduleRestart();
}
function restore(snap) {
  const d = JSON.parse(snap); S.p = d.p; S.sel = d.sel; S.clip = d.clip || 0;
  persist(); renderAll(); scheduleRestart();
}
function undo() { if (H.idx > 0) restore(H.stack[--H.idx]); }
function redo() { if (H.idx < H.stack.length - 1) restore(H.stack[++H.idx]); }
function resetHistory() { H.stack = [snapshot()]; H.idx = 0; }

function live() { renderAll(); scheduleRestart(220); }   // изменение «на лету» без записи в историю
const curTrack = () => (S.sel != null && S.p.tracks[S.sel]) || null;
const curClip = () => { const t = curTrack(); return t ? t.clips[Math.min(S.clip, t.clips.length - 1)] || null : null; };
function setTrack(patch, final = true) {
  const t = curTrack(); if (!t) return;
  Object.assign(t, patch); sanitize(t);
  final ? commit() : live();
}
function setClip(patch, final = true) {
  const t = curTrack(), c = curClip(); if (!c) return;
  Object.assign(c, patch); sanitize(t);
  final ? commit() : live();
}
function setMix(patch, final = true) { Object.assign(S.p, patch); final ? commit() : live(); }

// ------------------------------------------------------------------ загрузка файлов
async function uploadOne(f) {
  const el = toast(`Загрузка: ${f.name}`, "", 0);
  const bar = document.createElement("div"); bar.className = "tbar"; bar.innerHTML = "<i></i>"; el.appendChild(bar);
  try {
    return await new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("POST", "/api/upload");
      x.setRequestHeader("X-Token", TOKEN);
      x.setRequestHeader("X-File-Name", encodeURIComponent(f.name));
      x.upload.onprogress = (e) => { if (e.lengthComputable) bar.firstChild.style.width = (e.loaded / e.total * 100) + "%"; };
      x.onload = () => {
        let d = {}; try { d = JSON.parse(x.responseText); } catch (e) { /* */ }
        x.status === 200 ? resolve(d) : reject(new Error(d.error || `Ошибка ${x.status}`));
      };
      x.onerror = () => reject(new Error("нет связи с программой AudioMix"));
      x.send(f);
    });
  } finally { el.remove(); }
}
/** Добавить файлы: lane == null — каждый файл новой дорожкой; иначе — в конец дорожки lane. */
async function addFiles(files, lane = null) {
  files = [...files];
  for (const f of files) {
    let info;
    try { info = await uploadOne(f); } catch (e) { toast(`${f.name}: ${e.message}`, "err", 7000); continue; }
    S.missing.delete(info.path);
    loadPeaks(info.path);
    if (lane != null && S.p.tracks[lane]) {
      const t = S.p.tracks[lane];
      t.clips.push(mkClip(info)); sanitize(t);
      S.sel = lane; S.clip = t.clips.length - 1;
      toast(`${info.name} → в дорожку «${t.clips[0].name}» (${t.clips.length}-й фрагмент)`, "ok", 2600);
    } else {
      const t = newTrack(info, S.p.tracks);
      S.p.tracks.push(t); S.sel = S.p.tracks.length - 1; S.clip = 0;
      toast(`${info.name} — ${t.role === "voice" ? "голос" : "музыка, повтор по кругу"}, ${fmt(info.duration, false)}`, "ok", 2600);
    }
    S.autoFit = true;
    commit();
  }
}
async function loadPeaks(path) {
  if (S.peaks[path]) return;
  S.peaks[path] = "loading";
  try {
    const d = await api(`/api/peaks?path=${encodeURIComponent(path)}`);
    S.peaks[path] = { per: d.per_sec, data: Uint8Array.from(d.peaks) };
    S.missing.delete(path);
  } catch (e) {
    S.peaks[path] = null; S.missing.add(path);
    renderHeaders(); renderInspector();
  }
  draw();
}

// ------------------------------------------------------------------ таймлайн: размеры
const canvas = $("tlCanvas"), ctx = canvas.getContext("2d"), scroller = $("tlScroll");
let CW = 600, CH = 200;
function contentLen() {
  const p = S.p;
  return Math.max(mixLength(p), ...p.tracks.filter((t) => !t.loop).map(naturalEnd), 10);
}
const X = (t) => PAD + t * S.pps - scroller.scrollLeft;
const T = (x) => (x + scroller.scrollLeft - PAD) / S.pps;
function layout() {
  const n = S.p.tracks.length;
  CW = Math.max(200, scroller.clientWidth);
  CH = RULER_H + Math.max(n, 2) * LANE_H;
  const clen = contentLen();
  if (S.autoFit) S.pps = Math.max(0.3, (CW - 2 * PAD) / (clen * 1.03));
  const total = Math.max(CW, PAD * 2 + clen * 1.05 * S.pps);
  $("tlSpacer").style.width = total + "px";
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(CW * dpr) || canvas.height !== Math.round(CH * dpr)) {
    canvas.width = Math.round(CW * dpr); canvas.height = Math.round(CH * dpr);
    canvas.style.width = CW + "px"; canvas.style.height = CH + "px";
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  $("timeline").style.height = (n ? CH + (scroller.offsetHeight - scroller.clientHeight) : 230) + "px";
}

// ------------------------------------------------------------------ таймлайн: рисование
function niceStep() {
  for (const s of [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]) if (s * S.pps >= 80) return s;
  return 1800;
}
function rrect(x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
function pill(text, x, y, maxW, color, bg = "rgba(255,255,255,.9)") {
  ctx.font = "700 11px " + FONT(); ctx.textBaseline = "middle";
  const w = Math.min(ctx.measureText(text).width + 14, maxW);
  if (w < 24) return;
  ctx.fillStyle = bg; rrect(x, y, w, 18, 9); ctx.fill();
  ctx.save(); ctx.beginPath(); ctx.rect(x, y, w - 6, 18); ctx.clip();
  ctx.fillStyle = color; ctx.fillText(text, x + 7, y + 9.5); ctx.restore();
}

function draw() {
  layout();
  const p = S.p, mixEnd = mixLength(p), n = p.tracks.length;
  ctx.clearRect(0, 0, CW, CH);
  for (let i = 0; i < Math.max(n, 2); i++) {
    const y = RULER_H + i * LANE_H;
    ctx.fillStyle = i === S.sel ? "rgba(122,92,255,.065)" : (i % 2 ? "rgba(240,244,255,.55)" : "rgba(255,255,255,.25)");
    if (S.dropLane === i) ctx.fillStyle = "rgba(0,194,255,.16)";
    ctx.fillRect(0, y, CW, LANE_H);
    ctx.fillStyle = "rgba(120,135,190,.16)"; ctx.fillRect(0, y + LANE_H - 1, CW, 1);
  }
  const step = niceStep(), t0 = Math.max(0, Math.floor(T(0) / step) * step), t1 = T(CW);
  const rg = ctx.createLinearGradient(0, 0, 0, RULER_H);
  rg.addColorStop(0, "rgba(255,255,255,.95)"); rg.addColorStop(1, "rgba(246,248,255,.9)");
  ctx.fillStyle = rg; ctx.fillRect(0, 0, CW, RULER_H);
  ctx.fillStyle = "rgba(120,135,190,.2)"; ctx.fillRect(0, RULER_H - 1, CW, 1);
  ctx.font = "600 10.5px " + MONO(); ctx.textBaseline = "top";
  for (let t = t0; t <= t1 + step; t += step) {
    const x = Math.round(X(t)) + 0.5;
    ctx.fillStyle = "rgba(120,135,190,.12)"; ctx.fillRect(x, RULER_H, 1, CH - RULER_H);
    ctx.fillStyle = "rgba(109,118,152,.75)"; ctx.fillRect(x, RULER_H - 10, 1, 10);
    ctx.fillText(fmt(t, step < 1).replace(/\.00$/, ""), x + 4, 6);
    for (let k = 1; k < 5; k++) {
      const xs = Math.round(X(t + k * step / 5)) + 0.5;
      ctx.fillStyle = "rgba(120,135,190,.4)"; ctx.fillRect(xs, RULER_H - 5, 1, 5);
    }
  }
  p.tracks.forEach((t, i) => drawLane(t, i, mixEnd));
  if (mixEnd > 0) {
    const xe = X(mixEnd);
    if (xe < CW) {
      ctx.fillStyle = "rgba(242,245,252,.72)"; ctx.fillRect(xe, RULER_H, CW - xe, CH - RULER_H);
      ctx.save(); ctx.beginPath(); ctx.rect(xe, RULER_H, CW - xe, CH - RULER_H); ctx.clip();
      ctx.strokeStyle = "rgba(255,79,123,.08)"; ctx.lineWidth = 6;
      for (let x = xe - CH; x < CW; x += 16) { ctx.beginPath(); ctx.moveTo(x, CH); ctx.lineTo(x + CH, 0); ctx.stroke(); }
      ctx.restore();
    }
    const g = ctx.createLinearGradient(0, 0, 0, CH);
    g.addColorStop(0, "#ff4fd8"); g.addColorStop(1, "#ff4f7b");
    ctx.fillStyle = g; ctx.fillRect(xe - 1, 0, 2, CH);
    const label = "КОНЕЦ " + fmt(mixEnd);
    ctx.font = "700 9.5px " + FONT();
    const w = ctx.measureText(label).width + 12;
    ctx.fillStyle = "#ff4f9e"; rrect(xe + 4, 7, w, 16, 8); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.textBaseline = "middle"; ctx.fillText(label, xe + 10, 15.5);
  }
  drawPlayhead();
}

function drawLane(t, i, mixEnd) {
  const y0 = RULER_H + i * LANE_H, top = y0 + 9, bot = y0 + LANE_H - 10, h = bot - top;
  const pl = playLen(t, mixEnd), x0 = X(t.offset), x1 = X(t.offset + pl);
  const sel = i === S.sel;
  const [c1, c2] = t.muted ? COLORS.muted : COLORS[t.role] || COLORS.music;
  const lay = layoutOf(t), seq = segLen(t), seam = loopSeam(t);

  const ne = naturalEnd(t);
  if (!t.loop && ne > t.offset + pl + 0.01) {
    const gx0 = Math.max(X(t.offset + pl), x0);
    ctx.setLineDash([4, 4]); ctx.strokeStyle = "rgba(120,135,190,.5)"; ctx.lineWidth = 1.2;
    rrect(gx0, top, X(ne) - gx0, h, 12); ctx.fillStyle = "rgba(120,135,190,.05)"; ctx.fill(); ctx.stroke();
    ctx.setLineDash([]);
    if (pl <= 0) {
      ctx.fillStyle = "rgba(109,118,152,.9)"; ctx.font = "600 11px " + FONT();
      ctx.textBaseline = "middle"; ctx.fillText(t.name + " — за концом микса", gx0 + 10, top + h / 2);
      return;
    }
  }
  if (pl <= 0) return;
  const w = x1 - x0;

  ctx.save();
  if (sel) { ctx.shadowColor = alpha(c1, .45); ctx.shadowBlur = 22; ctx.shadowOffsetY = 6; }
  const bg = ctx.createLinearGradient(x0, 0, x1, 0);
  bg.addColorStop(0, alpha(c1, .16)); bg.addColorStop(1, alpha(c2, .14));
  rrect(x0, top, w, h, 12);
  ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.fillStyle = bg; ctx.fill();
  ctx.lineWidth = sel ? 2 : 1.2; ctx.strokeStyle = alpha(c1, sel ? .95 : .45); ctx.stroke();
  ctx.restore();

  ctx.save(); rrect(x0, top, w, h, 12); ctx.clip();
  const wTop = top + 20, wBot = bot - 4, mid = (wTop + wBot) / 2, half = (wBot - wTop) / 2;

  // выбранный фрагмент — подсветка (первый проход и повторы)
  const passes = (startQ, endQ, fn) => {   // вызвать fn(local0, local1) для всех появлений участка цепочки
    fn(startQ, endQ);
    if (t.loop && seq > 0 && pl > seq) {
      const body = seq - seam;
      for (let k = 1; ; k++) {
        const a = Math.max(startQ, seam) + k * body, b = endQ + k * body;
        if (a > pl) break;
        fn(a, b);
      }
    }
  };
  if (sel && t.clips.length > 1) {
    const L = lay.find((l) => l.idx === S.clip);
    if (L) passes(L.start, L.start + L.seg, (a, b) => {
      ctx.fillStyle = alpha(c1, .12); ctx.fillRect(X(t.offset + a), top, (b - a) * S.pps, h);
    });
  }
  // паузы между фрагментами
  for (const L of lay) {
    if (L.c.gap > 0 && L.idx !== lay[0].idx) passes(L.start - L.c.gap, L.start, (a, b) => {
      ctx.fillStyle = "rgba(120,135,190,.08)"; ctx.fillRect(X(t.offset + a), wTop, (b - a) * S.pps, wBot - wTop);
    });
  }

  // волна
  const a = Math.max(x0, 0), b = Math.min(x1, CW), spp = 1 / S.pps;
  const up = [], dn = [];
  let anyPeaks = false;
  for (let x = a; x <= b; x += 1) {
    const local = T(x) - t.offset;
    const g = gainAt(t, t.offset + local, mixEnd);
    const q = seqPos(t, local, seq, seam);
    let v = 0;
    for (const L of lay) {
      if (q < L.start || q >= L.start + L.seg) continue;
      const pk = S.peaks[L.c.path];
      if (!pk || !pk.data) continue;
      anyPeaks = true;
      const src = L.c.trim_start + (q - L.start);
      const i0 = Math.floor(src * pk.per), i1 = Math.max(i0 + 1, Math.floor((src + spp) * pk.per));
      let m = 0;
      for (let k = Math.max(0, i0); k < Math.min(i1, pk.data.length); k++) if (pk.data[k] > m) m = pk.data[k];
      v = Math.max(v, (m / 255) * Math.pow(10, (L.c.gain_db || 0) / 20));
    }
    const amp = Math.sqrt(Math.max(0, v * g)) * half;
    up.push(x, mid - amp); dn.push(x, mid + amp);
  }
  if (anyPeaks && up.length > 2) {
    const wg = ctx.createLinearGradient(0, wTop, 0, wBot);
    wg.addColorStop(0, alpha(c1, .9)); wg.addColorStop(.5, alpha(c2, .95)); wg.addColorStop(1, alpha(c1, .9));
    ctx.beginPath(); ctx.moveTo(up[0], up[1]);
    for (let k = 2; k < up.length; k += 2) ctx.lineTo(up[k], up[k + 1]);
    for (let k = dn.length - 2; k >= 0; k -= 2) ctx.lineTo(dn[k], dn[k + 1]);
    ctx.closePath(); ctx.fillStyle = wg; ctx.fill();
  } else if (!anyPeaks && !t.clips.every((c) => S.missing.has(c.path))) {
    ctx.fillStyle = alpha(c1, .5); ctx.font = "500 11px " + FONT();
    ctx.textBaseline = "middle"; ctx.fillText("построение волны…", x0 + 12, mid);
  }

  // границы фрагментов (сплошные) и повторов (пунктир)
  for (const L of lay.slice(1)) {
    passes(L.start, L.start, (q) => {
      const xl = X(t.offset + q);
      ctx.fillStyle = alpha(c1, .75); ctx.fillRect(xl - 1, top + 3, 2, h - 6);
      if (L.xf > 0) { ctx.fillStyle = alpha(c2, .12); ctx.fillRect(xl, top, L.xf * S.pps, h); }
    });
  }
  if (t.loop && seq > 0) {
    ctx.setLineDash([3, 4]); ctx.strokeStyle = alpha(c1, .8); ctx.lineWidth = 1.5;
    for (let k = 0; seq + k * (seq - seam) < pl; k++) {
      const q = seq + k * (seq - seam), xl = X(t.offset + q);
      ctx.beginPath(); ctx.moveTo(xl, top); ctx.lineTo(xl, bot); ctx.stroke();
      if ((seq - seam) * S.pps > 40) { ctx.fillStyle = alpha(c1, .9); ctx.font = "700 11px " + FONT(); ctx.textBaseline = "top"; ctx.fillText("↻", xl + 4, bot - 16); }
    }
    ctx.setLineDash([]);
  }

  // огибающая громкости
  const [fi, fo] = effFades(t, mixEnd);
  const yOf = (g) => wBot - Math.min(1, Math.sqrt(Math.max(0, g)) / 2) * (wBot - wTop);
  const pts = [];
  const pushPt = (lt, force0) => {
    const g = force0 ? 0 : gainAt(t, t.offset + Math.min(Math.max(lt, 1e-6), pl - 1e-6), mixEnd);
    pts.push(X(t.offset + lt), yOf(g));
  };
  pushPt(0, fi > 0);
  for (let k = 1; k <= 24 && fi > 0; k++) pushPt(fi * k / 24);
  for (let k = 0; k < 24 && fo > 0; k++) pushPt(pl - fo + fo * k / 24);
  pushPt(pl, fo > 0);
  ctx.fillStyle = "rgba(255,79,216,.07)";
  if (fi > 0) { ctx.beginPath(); ctx.moveTo(x0, wTop - 20); ctx.lineTo(X(t.offset + fi), wTop - 20); ctx.lineTo(x0, bot); ctx.closePath(); ctx.fill(); }
  if (fo > 0) { ctx.beginPath(); ctx.moveTo(x1, wTop - 20); ctx.lineTo(X(t.offset + pl - fo), wTop - 20); ctx.lineTo(x1, bot); ctx.closePath(); ctx.fill(); }
  ctx.save();
  ctx.shadowColor = "rgba(255,79,216,.6)"; ctx.shadowBlur = 6;
  ctx.strokeStyle = t.muted ? "rgba(150,150,170,.7)" : "#ff4fd8"; ctx.lineWidth = 2; ctx.lineJoin = "round";
  ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
  for (let k = 2; k < pts.length; k += 2) ctx.lineTo(pts[k], pts[k + 1]);
  ctx.stroke(); ctx.restore();

  // подписи фрагментов (на первом проходе)
  lay.forEach((L, j) => {
    const lx0 = X(t.offset + L.start), lx1 = X(t.offset + Math.min(L.start + L.seg, pl));
    const next = lay[j + 1];
    const limit = next ? X(t.offset + next.start) : lx1;
    const lx = Math.max(lx0 + 6, Math.min(6, limit - 60));
    const miss = S.missing.has(L.c.path);
    const text = (lay.length > 1 ? `${j + 1}. ` : "") + (miss ? "⚠ нет файла — " : "") + L.c.name;
    pill(text, lx, top + 5, Math.max(0, limit - lx - 6), miss ? "#ff4f7b" : alpha(c1, 1));
  });
  ctx.restore();

  // ручки фейдов и краёв
  if (sel || S.hoverClip === i) {
    for (const hx of [x0 + fi * S.pps, x1 - fo * S.pps]) {
      ctx.beginPath(); ctx.arc(hx, top + 1, 6, 0, Math.PI * 2);
      ctx.fillStyle = "#fff"; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = "#ff4fd8"; ctx.stroke();
    }
    ctx.fillStyle = "#fff"; ctx.strokeStyle = alpha(c1, .9); ctx.lineWidth = 1.5;
    const edges = [x0];
    if (!t.loop) edges.push(x1);
    for (const L of lay.slice(0, -1)) if (L.start + L.seg < pl) edges.push(X(t.offset + L.start + L.seg));
    for (const ex of edges) { rrect(ex - 3, top + h / 2 - 13, 6, 26, 3); ctx.fill(); ctx.stroke(); }
  }
}

function drawPlayhead() {
  const x = X(S.playhead);
  if (x < -10 || x > CW + 10) return;
  ctx.save();
  ctx.shadowColor = "rgba(0,194,255,.7)"; ctx.shadowBlur = 10;
  const g = ctx.createLinearGradient(0, 0, 0, CH);
  g.addColorStop(0, "#00c2ff"); g.addColorStop(1, "#7a5cff");
  ctx.fillStyle = g; ctx.fillRect(x - 1, 4, 2, CH);
  ctx.beginPath(); ctx.moveTo(x - 7, 2); ctx.lineTo(x + 7, 2); ctx.lineTo(x + 7, 10); ctx.lineTo(x, 17); ctx.lineTo(x - 7, 10);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}

// ------------------------------------------------------------------ таймлайн: мышь
function clipIndexAt(t, local) {
  const lay = layoutOf(t), q = seqPos(t, local);
  let best = null;
  for (const L of lay) if (q >= L.start && q < L.start + L.seg) best = L.idx;
  if (best == null) for (const L of lay) if (q >= L.start - L.c.gap) best = L.idx;   // в паузе — следующий
  return best ?? 0;
}
function hit(cx, cy) {
  if (cy < RULER_H) return { zone: "ruler" };
  const i = Math.floor((cy - RULER_H) / LANE_H);
  const t = S.p.tracks[i];
  if (!t) return { zone: "empty" };
  const mixEnd = mixLength(S.p), pl = playLen(t, mixEnd);
  const y0 = RULER_H + i * LANE_H, top = y0 + 9, bot = y0 + LANE_H - 10;
  const x0 = X(t.offset), x1 = pl > 0 ? X(t.offset + pl) : X(naturalEnd(t));
  if (cy < top - 8 || cy > bot + 2) return { zone: "lane", i };
  if (pl > 0 && cy < top + 14) {
    const [fi, fo] = effFades(t, mixEnd);
    const din = Math.abs(cx - (x0 + fi * S.pps)), dout = Math.abs(cx - (x1 - fo * S.pps));
    if (Math.min(din, dout) <= 9) return { zone: din <= dout ? "fadein" : "fadeout", i };
  }
  if (Math.abs(cx - x0) <= EDGE) return { zone: "left", i };
  if (!t.loop && pl > 0 && Math.abs(cx - x1) <= EDGE) return { zone: "right", i };
  const lay = layoutOf(t);
  for (const L of lay.slice(0, -1)) {
    const xe = X(t.offset + L.start + L.seg);
    if (L.start + L.seg < pl && Math.abs(cx - xe) <= EDGE) return { zone: "cend", i, ci: L.idx };
  }
  if (cx >= x0 && cx <= x1) return { zone: "body", i, ci: clipIndexAt(t, T(cx) - t.offset) };
  return { zone: "lane", i };
}
const CURSORS = { left: "ew-resize", right: "ew-resize", cend: "ew-resize", body: "grab", fadein: "col-resize", fadeout: "col-resize", ruler: "pointer" };
function pos(e) { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }

canvas.addEventListener("pointermove", (e) => {
  const [cx, cy] = pos(e);
  const d = S.drag;
  if (!d) {
    const h = hit(cx, cy);
    canvas.style.cursor = CURSORS[h.zone] || "default";
    const hc = h.i != null && h.zone !== "lane" ? h.i : null;
    if (hc !== S.hoverClip) { S.hoverClip = hc; draw(); }
    return;
  }
  if (d.mode === "seek") { seek(T(cx)); return; }
  if (!d.moved && Math.abs(cx - d.x) < 3) return;
  d.moved = true;
  canvas.style.cursor = d.mode === "body" ? "grabbing" : CURSORS[d.mode];
  const t = S.p.tracks[d.i], o = d.orig, dt = (cx - d.x) / S.pps;
  const snap = S.pps > 60 ? 0.01 : 0.05, r = (v) => Math.round(v / snap) * snap;
  S.autoFit = false;
  if (d.mode === "body") t.offset = Math.max(0, r(o.offset + dt));
  else if (d.mode === "left") {
    const c = t.clips[o.ci];
    let k = Math.max(dt, -o.trim_start, -o.offset);
    k = r(Math.min(k, o.end - o.trim_start - 0.05));
    c.trim_start = Math.max(0, o.trim_start + k); t.offset = Math.max(0, o.offset + k);
  } else if (d.mode === "right" || d.mode === "cend") {
    const c = t.clips[o.ci];
    const ne = r(Math.max(c.trim_start + 0.05, Math.min(c.duration, o.end + dt)));
    c.trim_end = ne >= c.duration - 1e-3 ? null : ne;
  } else if (d.mode === "fadein" || d.mode === "fadeout") {
    const pl = playLen(t, mixLength(S.p));
    if (d.mode === "fadein") t.fade_in = Math.max(0, Math.min(pl - t.fade_out, Math.round((T(cx) - t.offset) * 10) / 10));
    else t.fade_out = Math.max(0, Math.min(pl - t.fade_in, Math.round((t.offset + pl - T(cx)) * 10) / 10));
  }
  live();
});
canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  const [cx, cy] = pos(e);
  const h = hit(cx, cy);
  if (h.i != null && (h.i !== S.sel || (h.ci != null && h.ci !== S.clip))) {
    S.sel = h.i; if (h.ci != null) S.clip = h.ci; else if (h.i !== S.sel) S.clip = 0;
    renderAll();
  }
  if (h.i == null || h.zone === "lane" || h.zone === "ruler" || h.zone === "empty") {
    S.drag = { mode: "seek" }; seek(T(cx)); return;
  }
  const t = S.p.tracks[h.i], lay = layoutOf(t);
  let ci = h.ci;
  if (h.zone === "left") ci = lay.length ? lay[0].idx : 0;
  if (h.zone === "right") ci = lay.length ? lay[lay.length - 1].idx : 0;
  const c = t.clips[ci ?? 0];
  S.drag = { mode: h.zone, i: h.i, x: cx, moved: false,
             orig: { offset: t.offset, ci: ci ?? 0, trim_start: c ? c.trim_start : 0, end: c ? clipEnd(c) : 0 } };
});
canvas.addEventListener("pointerup", (e) => {
  const d = S.drag; S.drag = null;
  if (!d || d.mode === "seek") return;
  if (d.moved) { sanitize(S.p.tracks[d.i]); commit(); }
  else seek(T(pos(e)[0]));
});
canvas.addEventListener("pointerleave", () => { if (!S.drag && S.hoverClip != null) { S.hoverClip = null; draw(); } });
canvas.addEventListener("wheel", (e) => {
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, pos(e)[0]); }
  else if (e.shiftKey && !e.deltaX) { e.preventDefault(); scroller.scrollLeft += e.deltaY; }
}, { passive: false });
scroller.addEventListener("scroll", () => draw());
window.addEventListener("resize", () => draw());

function zoomAt(k, cx) {
  const tm = T(cx);
  S.autoFit = false;
  S.pps = Math.max(0.3, Math.min(1500, S.pps * k));
  layout();
  scroller.scrollLeft = PAD + tm * S.pps - cx;
  draw();
}

// ------------------------------------------------------------------ рендер панелей
function renderAll() {
  const n = S.p.tracks.length;
  if (S.sel != null && (S.sel >= n || S.sel < 0)) S.sel = n ? n - 1 : null;
  const t = curTrack();
  if (t && S.clip >= t.clips.length) S.clip = Math.max(0, t.clips.length - 1);
  $("tlEmpty").hidden = n > 0;
  $("hint").textContent = n ? "Тяните клип — сдвиг, края — обрезка, розовые точки — fade. Файл, брошенный на дорожку, встанет в неё следом."
    : "Перетащите файлы сюда или нажмите «Добавить аудио»";
  renderHeaders(); renderInspector(); renderMix(); draw(); updateTime();
  $("btnUndo").disabled = H.idx <= 0; $("btnRedo").disabled = H.idx >= H.stack.length - 1;
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function renderHeaders() {
  $("tlHeaderList").innerHTML = S.p.tracks.map((t, i) => {
    const extra = [];
    if (t.clips.length > 1) extra.push(`${t.clips.length} файла подряд`);
    if (t.loop) extra.push("∞ по кругу");
    if (t.fade_in || t.fade_out) extra.push(`fade ${+t.fade_in.toFixed(1)}/${+t.fade_out.toFixed(1)}`);
    const miss = t.clips.some((c) => S.missing.has(c.path));
    return `<div class="tl-head ${t.role} ${t.muted ? "muted" : ""} ${i === S.sel ? "sel" : ""}" data-i="${i}">
      <div class="nm" title="${esc(t.clips.map((c) => c.name).join(" → "))}">${esc(t.name)}</div>
      <div class="meta"><span class="pill ${t.role}">${t.role === "voice" ? "ГОЛОС" : "МУЗЫКА"}</span>
        <span>${sign(t.volume_db) || "0"} дБ</span>
        ${miss ? '<span class="pill warn">НЕТ ФАЙЛА</span>' : ""}</div>
      <div class="meta">${extra.join(" · ") || "&nbsp;"}</div>
      <div class="mini-btns">
        <button data-act="mute" class="${t.muted ? "on" : ""}" title="Выключить / включить">M</button>
        ${i > 0 ? '<button data-act="merge" title="Присоединить к дорожке выше (звучать после неё)"><svg viewBox="0 0 24 24"><path d="M12 19V7M7 11l5-5 5 5M5 4h14"/></svg></button>' : ""}
        <button data-act="up" title="Выше"><svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg></button>
        <button data-act="down" title="Ниже"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
      </div></div>`;
  }).join("");
}
$("tlHeaderList").addEventListener("click", (e) => {
  const head = e.target.closest(".tl-head"); if (!head) return;
  const i = +head.dataset.i, act = e.target.closest("button")?.dataset.act;
  if (S.sel !== i) S.clip = 0;
  S.sel = i;
  const tr = S.p.tracks;
  if (act === "mute") { tr[i].muted = !tr[i].muted; return commit(); }
  if (act === "up" && i > 0) { [tr[i - 1], tr[i]] = [tr[i], tr[i - 1]]; S.sel = i - 1; return commit(); }
  if (act === "down" && i < tr.length - 1) { [tr[i + 1], tr[i]] = [tr[i], tr[i + 1]]; S.sel = i + 1; return commit(); }
  if (act === "merge" && i > 0) {
    const up = tr[i - 1];
    up.clips.push(...tr[i].clips); tr.splice(i, 1); sanitize(up);
    S.sel = i - 1; S.clip = up.clips.length - 1;
    toast("Дорожки объединены: фрагменты звучат один за другим.", "ok", 2500);
    return commit();
  }
  renderAll();
});

function setRangeFill(el) { el.style.setProperty("--p", ((el.value - el.min) / (el.max - el.min) * 100) + "%"); }
function setSeg(id, value) { for (const b of $(id).querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === String(value)); }
function setTimeInput(el, v) { if (document.activeElement !== el) { el.value = v == null ? "" : fmt(v); el.classList.remove("bad"); } }
function setNum(el, v) { if (document.activeElement !== el) el.value = +(+v).toFixed(2); }

function renderInspector() {
  const t = curTrack(), mixEnd = mixLength(S.p);
  $("inspector").classList.toggle("disabled", !t);
  if (!t) { $("inName").textContent = "не выбрана"; $("inInfo").innerHTML = ""; $("clipList").innerHTML = ""; return; }
  $("inName").textContent = t.name;
  setSeg("inRole", t.role);
  $("inMute").checked = t.muted;
  const vol = $("inVol");
  vol.value = Math.max(-40, Math.min(12, t.volume_db)); setRangeFill(vol);
  $("inVolOut").textContent = `${sign(t.volume_db) || "0"} дБ · ${dbPct(t.volume_db)}%`;
  setTimeInput($("inOffset"), t.offset);
  const pl = playLen(t, mixEnd);
  const fmax = Math.max(5, Math.ceil(Math.min(60, pl || 20)));
  for (const [id, v, out] of [["inFadeIn", t.fade_in, "inFadeInOut"], ["inFadeOut", t.fade_out, "inFadeOutOut"]]) {
    const el = $(id); el.max = fmax; el.value = Math.min(v, fmax); setRangeFill(el);
    $(out).textContent = `${(+v).toFixed(1)} с`;
  }
  setSeg("inCurve", t.fade_curve);
  $("inLoop").checked = t.loop;
  setNum($("inSeam"), t.loop_crossfade);
  $("inSeamBox").classList.toggle("off", !t.loop);
  setNum($("inXfade"), t.crossfade);

  // список фрагментов
  const lay = layoutOf(t);
  $("clipList").innerHTML = t.clips.map((c, j) => {
    const L = lay.find((l) => l.idx === j);
    const miss = S.missing.has(c.path);
    const trimmed = c.trim_start > 0 || c.trim_end != null;
    const sub = [L ? `с ${fmt(L.start)} дорожки` : "пустой фрагмент", trimmed ? "обрезан" : "",
                 c.gap > 0 && j > 0 ? `пауза ${+c.gap.toFixed(2)} с` : "", c.gain_db ? `${sign(c.gain_db)} дБ` : ""].filter(Boolean).join(" · ");
    return `<div class="clip-row ${j === S.clip ? "on" : ""} ${miss ? "missing" : ""}" data-j="${j}">
      <span class="num-badge">${j + 1}</span>
      <div class="cn" title="${esc(c.name)}">${miss ? "⚠ " : ""}${esc(c.name)}<small>${esc(sub)}</small></div>
      <span class="cd">${fmt(clipLen(c))}</span>
      <div class="cb">
        <button data-act="up" title="Раньше"><svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg></button>
        <button data-act="down" title="Позже"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
        ${t.clips.length > 1 ? '<button data-act="split" title="Вынести в отдельную дорожку"><svg viewBox="0 0 24 24"><path d="M4 7h10M4 17h16M14 3l4 4-4 4"/></svg></button>' : ""}
        <button data-act="del" class="del" title="Убрать из дорожки"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
      </div></div>`;
  }).join("");

  const c = curClip();
  $("clipDetail").classList.toggle("disabled", !c);
  if (c) {
    $("clipLabel").textContent = t.clips.length > 1 ? `Фрагмент ${S.clip + 1}: взять из файла с … по` : "Взять из файла: с … по";
    setTimeInput($("inTrimStart"), c.trim_start);
    setTimeInput($("inTrimEnd"), c.trim_end);
    setNum($("inGap"), c.gap);
    $("inGap").disabled = S.clip === 0;
    const g = $("inGain"); g.value = c.gain_db || 0; setRangeFill(g);
    $("inGainOut").textContent = `${sign(c.gain_db || 0) || "0"} дБ`;
  }
  const seq = segLen(t);
  const cut = !t.loop && naturalEnd(t) > mixEnd + 0.01 && !t.muted;
  const reps = t.loop && seq > 0 && pl > seq ? 1 + (pl - seq) / (seq - loopSeam(t)) : 1;
  $("inInfo").innerHTML =
    `<span>Цепочка: <b>${fmt(seq)}</b></span>` +
    `<span>Звучит в миксе: <b>${fmt(pl)}</b></span>` +
    (reps > 1.001 ? `<span>Повторов: <b>${reps.toFixed(1).replace(".", ",")}</b></span>` : "") +
    (cut ? `<span class="warn">обрезана по длине микса — fade out стоит у конца микса</span>` : "") +
    (!t.loop && t.role === "music" && naturalEnd(t) < mixEnd - 0.05 ? `<span class="warn">музыка кончится раньше микса — включите «Повтор по кругу»</span>` : "");
}
$("clipList").addEventListener("click", (e) => {
  const row = e.target.closest(".clip-row"); if (!row) return;
  const t = curTrack(); if (!t) return;
  const j = +row.dataset.j, act = e.target.closest("button")?.dataset.act;
  S.clip = j;
  if (act === "up" && j > 0) { [t.clips[j - 1], t.clips[j]] = [t.clips[j], t.clips[j - 1]]; S.clip = j - 1; sanitize(t); return commit(); }
  if (act === "down" && j < t.clips.length - 1) { [t.clips[j + 1], t.clips[j]] = [t.clips[j], t.clips[j + 1]]; S.clip = j + 1; sanitize(t); return commit(); }
  if (act === "del") {
    if (t.clips.length === 1) return removeSelected();
    t.clips.splice(j, 1); S.clip = Math.max(0, j - 1); sanitize(t); return commit();
  }
  if (act === "split" && t.clips.length > 1) {
    const [c] = t.clips.splice(j, 1);
    const nt = { ...JSON.parse(JSON.stringify(t)), clips: [{ ...c, gap: 0 }] };
    sanitize(t); sanitize(nt);
    S.p.tracks.splice(S.sel + 1, 0, nt); S.sel += 1; S.clip = 0;
    return commit();
  }
  renderAll();
  // курсор — на начало фрагмента
  const L = layoutOf(t).find((l) => l.idx === j);
  if (L && !act) seek(t.offset + L.start);
});
function renderMix() {
  const p = S.p;
  setSeg("mxMode", p.length_mode);
  $("mxVoiceExtra").style.display = p.length_mode === "voice" ? "" : "none";
  $("mxManualExtra").style.display = p.length_mode === "manual" ? "" : "none";
  setNum($("mxTail"), p.tail);
  setTimeInput($("mxLen"), p.manual_length);
  const noVoice = p.length_mode === "voice" && !p.tracks.some((t) => t.role === "voice" && !t.muted);
  $("mxNote").textContent = noVoice && p.tracks.length ? "Нет дорожки голоса — длина считается по самой длинной дорожке." : "";
  const v = $("mxVol"); v.value = p.master_volume_db; setRangeFill(v);
  $("mxVolOut").textContent = `${sign(p.master_volume_db) || "0"} дБ`;
  setNum($("mxFadeIn"), p.master_fade_in); setNum($("mxFadeOut"), p.master_fade_out);
  $("mxDuck").checked = p.ducking; setSeg("mxDuckPreset", p.duck_preset);
  $("mxDuck").closest(".toggle-row").classList.toggle("off", !p.ducking);
  $("mxNorm").checked = p.normalize;
  $("mxNorm").closest(".toggle-row").classList.toggle("off", !p.normalize);
  const sel = $("mxLufs");
  if (![...sel.options].some((o) => +o.value === p.target_lufs)) sel.add(new Option(`${p.target_lufs} LUFS`, p.target_lufs));
  sel.value = String(p.target_lufs);
  $("mxLim").checked = p.limiter;
  $("mxTotal").textContent = fmt(mixLength(p));
}
function updateTime() {
  $("tcNow").textContent = fmt(S.playhead);
  $("tcTotal").textContent = fmt(mixLength(S.p));
}

// ------------------------------------------------------------------ элементы управления
function bindTime(id, fn, allowEmpty = false) {
  const el = $(id);
  const apply = () => {
    const txt = el.value.trim();
    let v = null;
    if (txt || !allowEmpty) {
      try { v = parseTime(txt); } catch (e) { el.classList.add("bad"); return; }
    }
    el.classList.remove("bad");
    el.blur();
    fn(v);
  };
  el.addEventListener("change", apply);
  el.addEventListener("keydown", (e) => { if (e.key === "Enter") apply(); if (e.key === "Escape") { el.blur(); renderAll(); } });
}
function bindSeg(id, fn) { $(id).addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) fn(b.dataset.v); }); }
function bindNum(id, fn) {
  const el = $(id);
  el.addEventListener("change", () => { const v = parseFloat(String(el.value).replace(",", ".")); if (isFinite(v)) fn(Math.max(0, v)); else renderAll(); });
}
function bindRange(id, fn, finalFn = () => commit()) {
  $(id).addEventListener("input", (e) => fn(+e.target.value, false));
  $(id).addEventListener("change", () => finalFn());
}

$("inCurve").innerHTML = CURVES.map(([k, l]) => {
  let d = "";
  for (let s = 0; s <= 20; s++) d += `${s ? "L" : "M"}${1 + s}  ${13 - fadeShape(s / 20, k) * 12} `;
  return `<button data-v="${k}"><svg viewBox="0 0 22 14"><path d="${d}"/></svg>${l}</button>`;
}).join("");

bindSeg("inRole", (v) => setTrack({ role: v }));
$("inMute").addEventListener("change", (e) => setTrack({ muted: e.target.checked }));
bindRange("inVol", (v, f) => setTrack({ volume_db: v }, f));
$("inVol").addEventListener("dblclick", () => setTrack({ volume_db: 0 }));
bindTime("inOffset", (v) => setTrack({ offset: Math.max(0, v || 0) }));
bindRange("inFadeIn", (v, f) => setTrack({ fade_in: v }, f));
bindRange("inFadeOut", (v, f) => setTrack({ fade_out: v }, f));
bindSeg("inCurve", (v) => setTrack({ fade_curve: v }));
$("inLoop").addEventListener("change", (e) => setTrack({ loop: e.target.checked }));
bindNum("inSeam", (v) => setTrack({ loop_crossfade: v }));
bindNum("inXfade", (v) => setTrack({ crossfade: v }));
bindTime("inTrimStart", (v) => setClip({ trim_start: Math.max(0, v || 0) }));
bindTime("inTrimEnd", (v) => setClip({ trim_end: v }), true);
bindNum("inGap", (v) => setClip({ gap: v }));
bindRange("inGain", (v, f) => setClip({ gain_db: v }, f));
$("inGain").addEventListener("dblclick", () => setClip({ gain_db: 0 }));
$("btnOffsetCursor").onclick = () => setTrack({ offset: S.playhead });
$("btnResetTrim").onclick = () => setClip({ trim_start: 0, trim_end: null });
$("btnAddClip").onclick = () => { if (curTrack()) $("clipInput").click(); };
$("clipInput").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; addFiles(f, S.sel); });

/** Фрагмент под курсором: {t, L, q} или null. */
function clipUnderCursor() {
  const t = curTrack(); if (!t) return null;
  const local = S.playhead - t.offset, pl = playLen(t, mixLength(S.p));
  if (local <= 0 || local >= pl) return null;
  const q = seqPos(t, local);
  const L = layoutOf(t).filter((l) => q > l.start && q < l.start + l.seg).pop();
  return L ? { t, L, q } : null;
}
$("btnCutBefore").onclick = () => {
  const h = clipUnderCursor();
  if (!h) return toast("Поставьте курсор (щелчок по шкале) внутри фрагмента выбранной дорожки.");
  const { t, L, q } = h;
  S.clip = L.idx;
  if (L === layoutOf(t)[0] && q === S.playhead - t.offset) {
    // первый фрагмент, первый проход: начало дорожки остаётся под курсором
    setClip({ trim_start: L.c.trim_start + (q - L.start) }, false); setTrack({ offset: S.playhead });
  } else setClip({ trim_start: L.c.trim_start + (q - L.start) });
};
$("btnCutAfter").onclick = () => {
  const h = clipUnderCursor();
  if (!h) return toast("Поставьте курсор внутри фрагмента выбранной дорожки.");
  const { t, L, q } = h;
  S.clip = L.idx;
  const last = layoutOf(t).slice(-1)[0] === L;
  setClip({ trim_end: L.c.trim_start + (q - L.start) }, !last);
  if (last && q === S.playhead - t.offset) setTrack({ loop: false });
  else if (last) commit();
};
$("btnRemove").onclick = removeSelected;
function removeSelected() {
  if (S.sel == null) return;
  S.p.tracks.splice(S.sel, 1);
  S.sel = S.p.tracks.length ? Math.min(S.sel, S.p.tracks.length - 1) : null; S.clip = 0;
  S.autoFit = true;
  commit();
}

bindSeg("mxMode", (v) => setMix({ length_mode: v }));
bindNum("mxTail", (v) => setMix({ tail: v }));
bindTime("mxLen", (v) => setMix({ manual_length: Math.max(0.1, v || 0.1) }));
bindRange("mxVol", (v, f) => setMix({ master_volume_db: v }, f));
$("mxVol").addEventListener("dblclick", () => setMix({ master_volume_db: 0 }));
bindNum("mxFadeIn", (v) => setMix({ master_fade_in: v }));
bindNum("mxFadeOut", (v) => setMix({ master_fade_out: v }));
$("mxDuck").addEventListener("change", (e) => setMix({ ducking: e.target.checked }));
bindSeg("mxDuckPreset", (v) => setMix({ duck_preset: v, ducking: true }));
$("mxNorm").addEventListener("change", (e) => setMix({ normalize: e.target.checked }));
$("mxLufs").addEventListener("change", (e) => setMix({ target_lufs: +e.target.value, normalize: true }));
$("mxLim").addEventListener("change", (e) => setMix({ limiter: e.target.checked }));

// ------------------------------------------------------------------ воспроизведение (Web Audio)
/* Сервер сводит микс ffmpeg'ом и отдаёт поток 16-битных отсчётов (48 кГц, стерео).
   Мы читаем его по мере проигрывания (держим ~4 с запаса) и ставим кусочки
   встык в AudioContext — без пауз, в любом браузере, включая Safari/WebKit. */
const P = { ctx: null, gen: 0, sources: [], abort: null, t0: 0, pos0: 0, endAt: 0, done: false, raf: 0 };
const AHEAD = 4, CHUNK_SEC = 0.25;
function audioCtx() {
  if (!P.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    try { P.ctx = new AC({ sampleRate: RATE, latencyHint: "interactive" }); } catch (e) { P.ctx = new AC(); }
  }
  if (P.ctx.state !== "running") P.ctx.resume();
  return P.ctx;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function seek(t) {
  S.playhead = Math.max(0, Math.min(t, mixLength(S.p)));
  draw(); updateTime();
  if (S.playing) scheduleRestart(120, false);
}
function scheduleRestart(ms = 300, keepPos = true) {
  if (!S.playing) return;
  clearTimeout(S.restartTimer);
  S.restartTimer = setTimeout(() => play(keepPos), ms);
}
/** keepPos: продолжить с текущего места без шва (при правке во время прослушивания). */
async function play(keepPos = false) {
  const ac = audioCtx();   // создаём/возобновляем сразу — в Safari это нужно делать по нажатию
  const total = mixLength(S.p);
  if (!activeTracks(S.p).length) return toast("Добавьте хотя бы одну дорожку.");
  const gen = ++P.gen;
  const wasPlaying = S.playing && keepPos;
  const LAT = 0.35;   // запас на подготовку нового потока
  let start = S.playhead, when = ac.currentTime + 0.12;
  if (wasPlaying) { start = Math.min(total, S.playhead + LAT); when = P.t0 + (start - P.pos0); }
  if (start >= total - 0.05) { start = 0; when = ac.currentTime + 0.12; }
  if (P.abort) P.abort.abort();
  const old = P.sources; P.sources = [];
  if (!wasPlaying) { old.forEach((s) => { try { s.stop(); } catch (e) { /* */ } }); }
  S.playing = true; document.body.classList.add("playing");
  try {
    const r = await post("/api/preview", { project: projectPayload(), start });
    if (gen !== P.gen) return;
    P.abort = new AbortController();
    const res = await fetch(`/api/stream/${r.id}.pcm?t=${encodeURIComponent(TOKEN)}`, { signal: P.abort.signal });
    if (!res.ok || !res.body) throw new Error("не удалось получить звук для прослушивания");
    const reader = res.body.getReader();
    let next = Math.max(when, ac.currentTime + 0.05);
    P.t0 = next; P.pos0 = start; P.done = false; P.endAt = Infinity;
    old.forEach((s) => { try { s.stop(next); } catch (e) { /* */ } });   // старый звук до шва
    if (!P.raf) tick();
    const need = Math.round(RATE * CHUNK_SEC) * 4;
    let parts = [], have = 0;
    const flush = (all) => {
      const bytes = all ? have - (have % 4) : need;
      if (bytes <= 0) return;
      const buf = new Uint8Array(bytes);
      let off = 0;
      while (off < bytes) {
        const p0 = parts[0], take = Math.min(p0.length, bytes - off);
        buf.set(p0.subarray(0, take), off); off += take;
        if (take === p0.length) parts.shift(); else parts[0] = p0.subarray(take);
      }
      have -= bytes;
      const frames = bytes / 4, ab = ac.createBuffer(2, frames, RATE);
      const L = ab.getChannelData(0), R = ab.getChannelData(1), dv = new DataView(buf.buffer);
      for (let k = 0; k < frames; k++) { L[k] = dv.getInt16(k * 4, true) / 32768; R[k] = dv.getInt16(k * 4 + 2, true) / 32768; }
      const src = ac.createBufferSource(); src.buffer = ab; src.connect(ac.destination);
      if (next < ac.currentTime + 0.01) {   // не успели — сдвигаем время, чтобы не было обрыва
        const shift = ac.currentTime + 0.03 - next; next += shift; P.t0 += shift;
      }
      src.start(next); next += frames / RATE;
      P.sources.push(src);
      src.onended = () => { const i = P.sources.indexOf(src); if (i >= 0) P.sources.splice(i, 1); };
    };
    for (;;) {
      while (gen === P.gen && next - ac.currentTime > AHEAD) await sleep(100);
      if (gen !== P.gen) { reader.cancel().catch(() => {}); return; }
      const { done, value } = await reader.read();
      if (gen !== P.gen) { reader.cancel().catch(() => {}); return; }
      if (done) break;
      parts.push(value); have += value.length;
      while (have >= need) flush(false);
    }
    flush(true);
    P.done = true; P.endAt = next;
  } catch (e) {
    if (e.name === "AbortError" || gen !== P.gen) return;
    stop(); toast("Прослушивание: " + e.message, "err", 7000);
  }
}
function tick() {
  P.raf = 0;
  if (!S.playing || !P.ctx) return;
  const ac = P.ctx, total = mixLength(S.p);
  if (ac.currentTime >= P.t0) S.playhead = Math.min(total, P.pos0 + (ac.currentTime - P.t0));
  draw(); updateTime();
  const x = X(S.playhead);
  if (x > CW - 40) scroller.scrollLeft += x - 80;
  if (P.done && ac.currentTime >= P.endAt) { stop(); return; }
  P.raf = requestAnimationFrame(tick);
}
function stop() {
  clearTimeout(S.restartTimer);
  P.gen++;
  if (P.abort) { P.abort.abort(); P.abort = null; }
  P.sources.forEach((s) => { try { s.stop(); } catch (e) { /* */ } });
  P.sources = [];
  if (P.raf) cancelAnimationFrame(P.raf); P.raf = 0;
  S.playing = false; document.body.classList.remove("playing");
  post("/api/preview/stop").catch(() => {});
  draw();
}
$("btnPlay").onclick = () => (S.playing ? stop() : play());
$("btnHome").onclick = () => { seek(0); scroller.scrollLeft = 0; };

// ------------------------------------------------------------------ проект
$("btnAdd").onclick = $("btnAdd2").onclick = () => $("fileInput").click();
$("fileInput").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; addFiles(f); });
$("btnUndo").onclick = undo; $("btnRedo").onclick = redo;
$("btnZoomIn").onclick = () => zoomAt(1.5, CW / 2);
$("btnZoomOut").onclick = () => zoomAt(1 / 1.5, CW / 2);
$("btnZoomFit").onclick = () => { S.autoFit = true; scroller.scrollLeft = 0; draw(); };
$("btnNew").onclick = () => {
  if (S.p.tracks.length && !confirm("Начать новый проект? Несохранённые изменения пропадут.")) return;
  stop(); S.p = defaultProject(); S.sel = null; S.clip = 0; S.playhead = 0; S.autoFit = true; S.projectName = "проект";
  commit(); resetHistory(); renderAll();
};
$("btnSave").onclick = saveProject;
const native = () => (window.pywebview && window.pywebview.api) || null;
async function saveProject() {
  const text = JSON.stringify({ version: 2, ...S.p }, null, 2);
  if (native()) {
    try {
      const path = await native().save_project(S.projectName, text);
      if (!path) return;
      S.projectName = path.split(/[\\/]/).pop().replace(/\.amix$/i, "");
      commit();
      toast("Проект сохранён:\n" + path, "ok");
    } catch (e) { toast("Не удалось сохранить проект: " + e.message, "err"); }
    return;
  }
  const name = prompt("Имя файла проекта:", S.projectName);
  if (!name) return;
  S.projectName = name.replace(/\.amix$/i, "");
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = S.projectName + ".amix"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  commit();
  toast("Проект сохранён в папку загрузок браузера. Звуковые файлы хранятся в рабочей папке AudioMix.", "ok");
}
$("btnOpen").onclick = () => $("projInput").click();
$("projInput").addEventListener("change", async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (!Array.isArray(d.tracks)) throw new Error("это не проект AudioMix");
    loadProjectData(d, f.name.replace(/\.amix$/i, ""));
    toast(`Открыт проект «${S.projectName}»`, "ok", 2500);
  } catch (err) { toast("Не удалось открыть проект: " + err.message, "err", 7000); }
});
function loadProjectData(d, name) {
  stop();
  const p = defaultProject();
  for (const k of Object.keys(p)) if (k in d && k !== "tracks") p[k] = d[k];
  p.tracks = d.tracks.map(normTrack);
  p.tracks.forEach(sanitize);
  S.p = p; S.sel = p.tracks.length ? 0 : null; S.clip = 0; S.playhead = 0; S.autoFit = true; S.projectName = name || "проект";
  S.peaks = {}; S.missing = new Set();
  p.tracks.forEach((t) => t.clips.forEach((c) => loadPeaks(c.path)));
  resetHistory(); commit();
}

// ------------------------------------------------------------------ перетаскивание файлов
let dragDepth = 0;
function laneAt(e) {
  const r = canvas.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top + RULER_H || e.clientY > r.bottom) {
    const hr = $("tlHeaders").getBoundingClientRect();
    if (!(e.clientX >= hr.left && e.clientX <= hr.right && e.clientY >= r.top + RULER_H && e.clientY <= r.bottom)) return null;
  }
  const i = Math.floor((e.clientY - r.top - RULER_H) / LANE_H);
  return S.p.tracks[i] ? i : null;
}
window.addEventListener("dragenter", (e) => { if ([...e.dataTransfer.types].includes("Files")) { dragDepth++; document.body.classList.add("dragging"); } });
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    document.body.classList.remove("dragging"); S.dropLane = null; draw();
    $("bxMusicBox").classList.remove("drop"); $("bxVoiceBox").classList.remove("drop");
  }
});
window.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (!$("batchModal").hidden) {
    const m = $("bxMusicBox").contains(e.target);
    $("bxMusicBox").classList.toggle("drop", m); $("bxVoiceBox").classList.toggle("drop", !m);
    return;
  }
  const lane = laneAt(e);
  if (lane !== S.dropLane) {
    S.dropLane = lane; draw();
    $("dropText").textContent = lane != null
      ? `Добавить в дорожку «${S.p.tracks[lane].clips[0]?.name || ""}» — после последнего фрагмента`
      : "Отпустите, чтобы добавить файлы новыми дорожками";
    document.body.classList.toggle("drop-lane", lane != null);
  }
});
window.addEventListener("drop", (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging", "drop-lane");
  if (!$("batchModal").hidden) {
    const m = $("bxMusicBox").contains(e.target);
    $("bxMusicBox").classList.remove("drop"); $("bxVoiceBox").classList.remove("drop");
    bxAdd([...e.dataTransfer.files], m ? "m" : "v");
    return;
  }
  const lane = laneAt(e); S.dropLane = null;
  const files = [...e.dataTransfer.files];
  const proj = files.find((f) => /\.amix$/i.test(f.name));
  if (proj) {
    proj.text().then((txt) => loadProjectData(JSON.parse(txt), proj.name.replace(/\.amix$/i, "")))
      .catch((err) => toast("Не удалось открыть проект: " + err.message, "err"));
    return;
  }
  addFiles(files, lane);
});

// ------------------------------------------------------------------ клавиатура
document.addEventListener("keydown", (e) => {
  const ae = document.activeElement;
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName) && ae.type !== "range" && ae.type !== "checkbox";
  const mod = e.ctrlKey || e.metaKey;
  if (!$("exportModal").hidden) { if (e.key === "Escape") closeExport(); return; }
  if (!$("batchModal").hidden) { if (e.key === "Escape") closeBatch(); return; }
  if (mod && e.key.toLowerCase() === "z" && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === "y" && !typing) { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); saveProject(); return; }
  if (mod && e.key.toLowerCase() === "e") { e.preventDefault(); openExport(); return; }
  if (typing) return;
  if (e.code === "Space") { e.preventDefault(); S.playing ? stop() : play(); }
  else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); removeSelected(); }
  else if (e.key === "Home") seek(0);
  else if (e.key === "End") seek(mixLength(S.p));
  else if (e.key === "ArrowLeft") seek(S.playhead - (e.shiftKey ? 5 : 1));
  else if (e.key === "ArrowRight") seek(S.playhead + (e.shiftKey ? 5 : 1));
});

// ------------------------------------------------------------------ экспорт
const SHORT = { mp3: "MP3", aac: "AAC", he_aac: "HE-AAC", opus: "OPUS", ogg: "OGG", flac: "FLAC", alac: "ALAC", wav: "WAV" };
const EX = { fmt: null, rate: 48000, ch: 2, job: null };
function prefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch (e) { return {}; } }
function savePrefs(p) { try { localStorage.setItem(PREF_KEY, JSON.stringify({ ...prefs(), ...p })); } catch (e) { /* */ } }

$("btnExport").onclick = openExport;
function openExport() {
  if (!S.info) return toast("Программа ещё запускается, попробуйте через секунду.", "err");
  if (!S.info.ffmpeg) return toast(S.info.error, "err", 9000);
  if (!activeTracks(S.p).length) return toast("Сначала добавьте дорожки.");
  stop();
  const pr = prefs();
  const fmts = S.info.formats;
  $("exFormats").innerHTML = fmts.map((f) => `<button class="fmt" data-k="${f.key}">
      ${f.lossless ? '<span class="tag">LOSSLESS</span>' : ""}
      <div class="ext-big">${SHORT[f.key] || f.key.toUpperCase()}</div>
      <div class="lbl">${esc(f.label.replace(/^[^(]*\(?/, "").replace(/\)$/, "") || f.label)}</div></button>`).join("");
  selectFormat(fmts.find((f) => f.key === pr.format) ? pr.format : fmts[0].key, pr.quality);
  EX.rate = pr.rate || 48000; EX.ch = pr.ch || 2;
  renderRates(); setSeg("exCh", EX.ch);
  const voice = S.p.tracks.find((t) => t.role === "voice");
  const vname = voice && voice.clips[0] ? voice.clips[0].name.replace(/\.[^.]+$/, "") : "";
  const base = vname ? vname + "_mix" : S.projectName;
  $("exName").value = base; $("exTitle").value = vname || base;
  $("exArtist").value = pr.artist || "";
  $("exInfo").textContent = `Длина ${fmt(mixLength(S.p))}` + (S.p.normalize ? ` · нормализация ${S.p.target_lufs} LUFS` : "");
  $("exWhere").textContent = "Папка: " + S.info.exports;
  $("exProgress").hidden = true; $("exDone").hidden = true; $("exGo").disabled = false;
  $("exCancel").textContent = "Отмена";
  $("exportModal").hidden = false;
}
function selectFormat(key, quality) {
  const f = S.info.formats.find((x) => x.key === key);
  EX.fmt = f;
  for (const b of $("exFormats").children) b.classList.toggle("on", b.dataset.k === key);
  $("exQuality").innerHTML = f.qualities.map((q, i) => `<option value="${i}">${esc(q)}</option>`).join("");
  $("exQuality").value = String(quality != null && quality < f.qualities.length ? quality : f.default);
  $("exExt").textContent = "." + f.ext;
  renderRates();
}
function renderRates() {
  const f = EX.fmt; if (!f) return;
  if (!f.rates.includes(EX.rate)) EX.rate = f.rates.includes(48000) ? 48000 : f.rates[0];
  $("exRate").innerHTML = f.rates.map((r) => `<button data-v="${r}">${(r / 1000).toString().replace(".", ",")} кГц</button>`).join("");
  setSeg("exRate", EX.rate);
}
$("exFormats").addEventListener("click", (e) => { const b = e.target.closest(".fmt"); if (b) selectFormat(b.dataset.k); });
bindSeg("exRate", (v) => { EX.rate = +v; setSeg("exRate", v); });
bindSeg("exCh", (v) => { EX.ch = +v; setSeg("exCh", v); });
$("exClose").onclick = closeExport;
$("exCancel").onclick = () => { if (EX.job) post(`/api/job/${EX.job}/cancel`); else closeExport(); };
$("exportModal").addEventListener("mousedown", (e) => { if (e.target === $("exportModal") && !EX.job) closeExport(); });
function closeExport() { if (!EX.job) $("exportModal").hidden = true; }
$("exGo").onclick = async () => {
  const f = EX.fmt, q = +$("exQuality").value;
  savePrefs({ format: f.key, quality: q, rate: EX.rate, ch: EX.ch, artist: $("exArtist").value });
  $("exDone").hidden = true; $("exProgress").hidden = false; $("exBar").style.width = "0";
  $("exStage").textContent = "Подготовка…"; $("exGo").disabled = true;
  try {
    const r = await post("/api/export", {
      project: projectPayload(), format: f.key, quality: q, rate: EX.rate, channels: EX.ch,
      filename: ($("exName").value.trim() || "mix") + "." + f.ext,
      metadata: { title: $("exTitle").value.trim(), artist: $("exArtist").value.trim() },
    });
    EX.job = r.id;
    $("exCancel").textContent = "Остановить";
    pollJob();
  } catch (e) {
    $("exGo").disabled = false; $("exProgress").hidden = true; toast(e.message, "err", 9000);
  }
};
async function pollJob() {
  const id = EX.job; if (!id) return;
  let st;
  try { st = await api(`/api/job/${id}`); } catch (e) { setTimeout(pollJob, 600); return; }
  $("exBar").style.width = (st.progress * 100).toFixed(1) + "%";
  $("exStage").textContent = `${st.stage} ${Math.round(st.progress * 100)}%`;
  if (!st.done) { setTimeout(pollJob, 250); return; }
  EX.job = null; $("exGo").disabled = false; $("exCancel").textContent = "Закрыть";
  if (st.error) {
    $("exProgress").hidden = true;
    toast(st.error === "Отменено" ? "Экспорт отменён." : "Ошибка экспорта:\n" + st.error, st.error === "Отменено" ? "" : "err", 10000);
    return;
  }
  $("exProgress").hidden = true; $("exDone").hidden = false;
  $("exDoneName").textContent = st.name;
  $("exDoneInfo").textContent = `${(st.size / 1048576).toFixed(2)} МБ · готово за ${st.seconds} с · ${st.path}`;
  const dl = $("exDownload");
  if (native()) {
    dl.removeAttribute("href"); dl.removeAttribute("download");
    dl.textContent = "Сохранить как…";
    dl.onclick = async (ev) => {
      ev.preventDefault();
      try { const pth = await native().save_copy(st.path); if (pth) toast("Сохранено:\n" + pth, "ok"); }
      catch (e) { toast(e.message, "err"); }
    };
  } else {
    dl.textContent = "Скачать"; dl.onclick = null;
    dl.href = `/api/download/${id}?t=${encodeURIComponent(TOKEN)}`;
    dl.setAttribute("download", st.name);
  }
  $("exFolder").onclick = () => post("/api/open-folder", { path: st.path }).catch((e) => toast(e.message, "err"));
}

// ------------------------------------------------------------------ пакетная обработка
const BX = { voices: [], music: [], fmt: null, rate: 48000, ch: 2, id: null, folder: "" };
const XICON = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>';
function projMusic() { return S.p.tracks.filter((t) => t.role !== "voice" && !t.muted && segLen(t) > 0); }
function projVoice() { return S.p.tracks.find((t) => t.role === "voice" && !t.muted); }

$("btnBatch").onclick = openBatch;
function openBatch() {
  if (!S.info) return toast("Программа ещё запускается, попробуйте через секунду.", "err");
  if (!S.info.ffmpeg) return toast(S.info.error, "err", 9000);
  stop();
  const pr = prefs();
  const fmts = S.info.formats;
  $("bxFormat").innerHTML = fmts.map((f) => `<option value="${f.key}">${SHORT[f.key] || f.key} — ${esc(f.label)}</option>`).join("");
  bxSelectFormat(fmts.find((f) => f.key === pr.format) ? pr.format : fmts[0].key, pr.quality);
  BX.rate = pr.rate || 48000; BX.ch = pr.ch || 2;
  bxRenderRates(); setSeg("bxCh", BX.ch);
  $("bxWhere").textContent = BX.folder ? "" : "Файлы появятся в папке: " + S.info.exports;
  document.body.classList.add("batch-open");
  $("batchModal").hidden = false;
  bxRender();
}
function bxSelectFormat(key, quality) {
  const f = S.info.formats.find((x) => x.key === key);
  BX.fmt = f; $("bxFormat").value = key;
  $("bxQuality").innerHTML = f.qualities.map((q, i) => `<option value="${i}">${esc(q)}</option>`).join("");
  $("bxQuality").value = String(quality != null && quality < f.qualities.length ? quality : f.default);
  bxRenderRates();
}
function bxRenderRates() {
  const f = BX.fmt; if (!f) return;
  if (!f.rates.includes(BX.rate)) BX.rate = f.rates.includes(48000) ? 48000 : f.rates[0];
  $("bxRate").innerHTML = f.rates.map((r) => `<button data-v="${r}">${(r / 1000).toString().replace(".", ",")} кГц</button>`).join("");
  setSeg("bxRate", BX.rate);
}
$("bxFormat").addEventListener("change", (e) => bxSelectFormat(e.target.value));
bindSeg("bxRate", (v) => { BX.rate = +v; setSeg("bxRate", v); });
bindSeg("bxCh", (v) => { BX.ch = +v; setSeg("bxCh", v); });

function bxRow(it, j, kind, status) {
  const st = status ? status.state : "";
  const sub = status
    ? ({ wait: "в очереди", run: `сводится… ${Math.round(status.progress * 100)}%`, ok: "готово",
         error: status.error.split("\n")[0], skip: "пропущено" }[st] || "")
    : "";
  const mark = st === "ok" ? "✓" : st === "error" ? "!" : String(j + 1);
  return `<div class="bx-row ${st}" data-j="${j}" data-kind="${kind}" title="${esc(status && status.error ? status.error : it.name)}">
    <span class="st">${mark}</span>
    <div class="nm">${esc(it.name)}${sub ? `<small>${esc(sub)}</small>` : ""}</div>
    <span class="du">${fmt(it.duration, false)}</span>
    ${BX.id ? "<span></span>" : `<button data-act="del" title="Убрать">${XICON}</button>`}
    ${st === "run" ? `<i class="pb" style="width:${(status.progress * 100).toFixed(1)}%"></i>` : ""}
  </div>`;
}
function bxRender(status) {
  const items = status ? status.items : null;
  $("bxVoices").innerHTML = BX.voices.map((v, j) => bxRow(v, j, "v", items && items[j])).join("");
  $("bxMusic").innerHTML = BX.music.map((m, j) => bxRow(m, j, "m")).join("");
  $("bxVoiceEmpty").hidden = BX.voices.length > 0;
  const total = BX.voices.reduce((a, v) => a + (v.duration || 0), 0);
  $("bxVoiceCount").textContent = BX.voices.length ? `${BX.voices.length} шт. · ${fmt(total, false)}` : "";
  const pm = projMusic();
  $("bxMusicEmpty").innerHTML = BX.music.length ? "" : pm.length
    ? `Будет использована музыка из проекта:<br><b>${esc(pm.map((t) => t.name).join(", "))}</b><br><small>или добавьте другую сюда</small>`
    : "Перетащите сюда фоновую музыку<br><small>несколько файлов зазвучат один за другим</small>";
  const v = projVoice(), m = pm[0];
  const parts = [];
  parts.push(v ? `голос ${sign(v.volume_db) || "0"} дБ${v.offset ? `, начинается с ${fmt(v.offset)}` : ""}` : "голос 0 дБ");
  const mv = m ? m.volume_db : -14;
  parts.push(`музыка ${sign(mv) || "0"} дБ, fade ${m ? +m.fade_in.toFixed(1) : 1.5}/${m ? +m.fade_out.toFixed(1) : 3} с` +
             (!m || m.loop ? ", по кругу" : ""));
  parts.push(`хвост ${+S.p.tail.toFixed(1)} с`);
  if (S.p.ducking) parts.push("приглушение музыки под голос");
  if (S.p.normalize) parts.push(`нормализация ${S.p.target_lufs} LUFS`);
  $("bxNote").innerHTML = `Настройки берутся из текущего проекта: ${esc(parts.join(" · "))}. ` +
    "Чтобы их поменять, закройте окно и настройте проект на одной записи.";
  const running = !!BX.id;
  $("bxGo").disabled = running || !BX.voices.length || (!BX.music.length && !pm.length);
  $("bxAddVoice").disabled = $("bxAddMusic").disabled = running;
  $("bxCancel").textContent = running ? "Остановить" : "Закрыть";
}
$("batchModal").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act=del]"); if (!b || BX.id) return;
  const row = b.closest(".bx-row");
  (row.dataset.kind === "v" ? BX.voices : BX.music).splice(+row.dataset.j, 1);
  bxRender();
});
$("bxAddVoice").onclick = () => $("bxVoiceInput").click();
$("bxAddMusic").onclick = () => $("bxMusicInput").click();
$("bxVoiceInput").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; bxAdd(f, "v"); });
$("bxMusicInput").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; bxAdd(f, "m"); });
async function bxAdd(files, kind) {
  if (BX.id) return;
  files = files.filter((f) => !/\.amix$/i.test(f.name));
  files.sort((a, b) => a.name.localeCompare(b.name, "ru", { numeric: true }));
  for (const f of files) {
    try {
      const info = await uploadOne(f);
      (kind === "v" ? BX.voices : BX.music).push({ path: info.path, name: info.name, duration: info.duration });
      bxRender();
    } catch (e) { toast(`${f.name}: ${e.message}`, "err", 7000); }
  }
}
function closeBatch() {
  if (BX.id) return;
  $("batchModal").hidden = true; document.body.classList.remove("batch-open");
}
$("bxClose").onclick = closeBatch;
$("bxCancel").onclick = () => { if (BX.id) post(`/api/batch/${BX.id}/cancel`); else closeBatch(); };
$("bxFolder").onclick = () => post("/api/open-folder", { path: BX.folder }).catch((e) => toast(e.message, "err"));
$("bxGo").onclick = async () => {
  const f = BX.fmt, q = +$("bxQuality").value;
  savePrefs({ format: f.key, quality: q, rate: EX.rate = BX.rate, ch: EX.ch = BX.ch });
  $("bxGo").disabled = true;
  try {
    const r = await post("/api/batch", {
      project: projectPayload(), voices: BX.voices, music: BX.music, format: f.key, quality: q,
      rate: BX.rate, channels: BX.ch, metadata: { artist: prefs().artist || "" },
    });
    BX.id = r.id; BX.folder = r.folder;
    $("bxProgress").hidden = false; $("bxFolder").hidden = true;
    $("bxWhere").textContent = "Папка: " + r.folder;
    bxPoll();
  } catch (e) { toast(e.message, "err", 9000); bxRender(); }
};
async function bxPoll() {
  const id = BX.id; if (!id) return;
  let st;
  try { st = await api(`/api/batch/${id}`); } catch (e) { setTimeout(bxPoll, 700); return; }
  const n = st.items.length, ok = st.items.filter((i) => i.state === "ok").length;
  const errs = st.items.filter((i) => i.state === "error").length;
  $("bxBar").style.width = (st.progress * 100).toFixed(1) + "%";
  $("bxStage").textContent = st.done ? `Готово: ${ok} из ${n}` + (errs ? `, с ошибкой: ${errs}` : "")
    : `${st.current + 1} из ${n}: ${st.items[st.current] ? st.items[st.current].name : ""} · всего ${Math.round(st.progress * 100)}%`;
  if (!st.done) { bxRender(st); setTimeout(bxPoll, 400); return; }
  BX.id = null; bxRender(st);
  $("bxFolder").hidden = ok === 0;
  toast(errs ? `Пакет: готово ${ok} из ${n}. Наведите на строку с «!», чтобы увидеть ошибку.` : `Пакет готов: ${ok} файл(ов).`,
        errs ? "err" : "ok", 6000);
}

// ------------------------------------------------------------------ старт
(async function init() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || localStorage.getItem(OLD_STORE_KEY) || "null");
    if (saved && saved.p && Array.isArray(saved.p.tracks)) loadProjectData(saved.p, saved.name);
  } catch (e) { /* */ }
  resetHistory(); renderAll();
  try {
    S.info = await api("/api/info");
    if (!S.info.ffmpeg) toast(S.info.error + "\nСкачать: https://ffmpeg.org/download.html", "err", 0);
  } catch (e) {
    toast(TOKEN ? "Нет связи с программой AudioMix. Запустите её заново." :
      "Откройте AudioMix по ссылке из окна запуска (в ней есть ключ доступа).", "err", 0);
  }
})();
