"use strict";
/* AudioMix — интерфейс. Вся обработка звука выполняется ffmpeg на локальном сервере. */

const TOKEN = new URLSearchParams(location.search).get("t") || "";
const $ = (id) => document.getElementById(id);
const LANE_H = 86, RULER_H = 30, PAD = 16, EDGE = 7;
const STORE_KEY = "audiomix.project.v1", PREF_KEY = "audiomix.prefs.v1";

const CURVES = [
  ["tri", "Линейная"], ["qsin", "Плавная"], ["hsin", "S-образная"],
  ["log", "Логарифм."], ["exp", "Экспонента"],
];
const COLORS = {
  voice: ["#7a5cff", "#00c2ff"], music: ["#00c7a6", "#00a3ff"], muted: ["#aab2c8", "#c9cfdd"],
};

// ------------------------------------------------------------------ модель
function defaultProject() {
  return {
    tracks: [], length_mode: "voice", tail: 2.0, manual_length: 60.0,
    master_volume_db: 0, master_fade_in: 0, master_fade_out: 0,
    ducking: false, duck_preset: "medium", normalize: false, target_lufs: -16, limiter: true,
  };
}
const srcEnd = (t) => {
  const end = t.trim_end == null ? t.duration : Math.min(t.trim_end, t.duration || t.trim_end);
  return Math.max(end, t.trim_start);
};
const segLen = (t) => Math.max(0, srcEnd(t) - t.trim_start);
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
  const t = {
    path: info.path, name: info.name, role, volume_db: 0, muted: false, offset: 0,
    trim_start: 0, trim_end: null, fade_in: 0, fade_out: 0, fade_curve: "qsin", loop: false,
    duration: info.duration,
  };
  if (role === "music") Object.assign(t, { volume_db: -14, fade_in: 1.5, fade_out: 3 });
  return t;
}
function sanitize(t) {
  t.offset = Math.max(0, t.offset);
  if (t.duration > 0) {
    t.trim_start = Math.max(0, Math.min(t.trim_start, Math.max(0, t.duration - 0.05)));
    if (t.trim_end != null) {
      t.trim_end = Math.min(t.trim_end, t.duration);
      if (t.trim_end <= t.trim_start + 0.05) t.trim_end = Math.min(t.duration, t.trim_start + 0.05);
      if (t.trim_end >= t.duration - 1e-3) t.trim_end = null;
    }
  }
  t.fade_in = Math.max(0, t.fade_in); t.fade_out = Math.max(0, t.fade_out);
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
  p: defaultProject(), sel: null, playhead: 0, pps: 20, autoFit: true, peaks: {}, missing: new Set(),
  info: null, playing: false, playStart: 0, restartTimer: null, drag: null, projectName: "проект",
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
function snapshot() { return JSON.stringify({ p: S.p, sel: S.sel }); }
function commit() {
  const snap = snapshot();
  if (H.stack[H.idx] !== snap) {
    H.stack = H.stack.slice(0, H.idx + 1); H.stack.push(snap);
    if (H.stack.length > 150) H.stack.shift();
    H.idx = H.stack.length - 1;
  }
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ p: S.p, name: S.projectName })); } catch (e) { /* */ }
  renderAll();
  scheduleRestart();
}
function restore(snap) {
  const d = JSON.parse(snap); S.p = d.p; S.sel = d.sel;
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ p: S.p, name: S.projectName })); } catch (e) { /* */ }
  renderAll(); scheduleRestart();
}
function undo() { if (H.idx > 0) restore(H.stack[--H.idx]); }
function redo() { if (H.idx < H.stack.length - 1) restore(H.stack[++H.idx]); }
function resetHistory() { H.stack = [snapshot()]; H.idx = 0; }

function live() { renderAll(); }   // изменение «на лету» без записи в историю
const curTrack = () => (S.sel != null && S.p.tracks[S.sel]) || null;
function setTrack(patch, final = true) {
  const t = curTrack(); if (!t) return;
  Object.assign(t, patch); sanitize(t);
  final ? commit() : live();
}
function setMix(patch, final = true) { Object.assign(S.p, patch); final ? commit() : live(); }

// ------------------------------------------------------------------ загрузка файлов
async function addFiles(files) {
  files = [...files];
  if (!files.length) return;
  for (const f of files) {
    const el = toast(`Загрузка: ${f.name}`, "", 0);
    const bar = document.createElement("div"); bar.className = "tbar"; bar.innerHTML = "<i></i>"; el.appendChild(bar);
    try {
      const info = await new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open("POST", "/api/upload");
        x.setRequestHeader("X-Token", TOKEN);
        x.setRequestHeader("X-File-Name", encodeURIComponent(f.name));
        x.upload.onprogress = (e) => { if (e.lengthComputable) bar.firstChild.style.width = (e.loaded / e.total * 100) + "%"; };
        x.onload = () => {
          let d = {}; try { d = JSON.parse(x.responseText); } catch (e) { /* */ }
          x.status === 200 ? resolve(d) : reject(new Error(d.error || `Ошибка ${x.status}`));
        };
        x.onerror = () => reject(new Error("Сервер недоступен"));
        x.send(f);
      });
      const t = newTrack(info, S.p.tracks);
      S.p.tracks.push(t); S.sel = S.p.tracks.length - 1; S.autoFit = true;
      S.missing.delete(t.path);
      loadPeaks(t.path);
      commit();
      el.remove();
      toast(`${info.name} — ${t.role === "voice" ? "голос" : "музыка"}, ${fmt(info.duration, false)}`, "ok", 2600);
    } catch (e) {
      el.remove(); toast(`${f.name}: ${e.message}`, "err", 7000);
    }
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
    renderHeaders();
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
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

function draw() {
  layout();
  const p = S.p, mixEnd = mixLength(p), n = p.tracks.length;
  ctx.clearRect(0, 0, CW, CH);

  // дорожки — фон
  for (let i = 0; i < Math.max(n, 2); i++) {
    const y = RULER_H + i * LANE_H;
    ctx.fillStyle = i === S.sel ? "rgba(122,92,255,.065)" : (i % 2 ? "rgba(240,244,255,.55)" : "rgba(255,255,255,.25)");
    ctx.fillRect(0, y, CW, LANE_H);
    ctx.fillStyle = "rgba(120,135,190,.16)"; ctx.fillRect(0, y + LANE_H - 1, CW, 1);
  }
  // сетка и линейка
  const step = niceStep(), t0 = Math.max(0, Math.floor(T(0) / step) * step), t1 = T(CW);
  const rg = ctx.createLinearGradient(0, 0, 0, RULER_H);
  rg.addColorStop(0, "rgba(255,255,255,.95)"); rg.addColorStop(1, "rgba(246,248,255,.9)");
  ctx.fillStyle = rg; ctx.fillRect(0, 0, CW, RULER_H);
  ctx.fillStyle = "rgba(120,135,190,.2)"; ctx.fillRect(0, RULER_H - 1, CW, 1);
  ctx.font = "600 10.5px " + getComputedStyle(document.body).getPropertyValue("--mono");
  ctx.textBaseline = "top";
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

  p.tracks.forEach((t, i) => drawClip(t, i, mixEnd));

  // конец микса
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
    ctx.font = "700 9.5px " + getComputedStyle(document.body).fontFamily;
    const w = ctx.measureText(label).width + 12;
    ctx.fillStyle = "#ff4f9e"; rrect(xe + 4, 7, w, 16, 8); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.textBaseline = "middle"; ctx.fillText(label, xe + 10, 15.5);
  }
  drawPlayhead();
}

function drawClip(t, i, mixEnd) {
  const y0 = RULER_H + i * LANE_H, top = y0 + 9, bot = y0 + LANE_H - 10, h = bot - top;
  const pl = playLen(t, mixEnd), x0 = X(t.offset), x1 = X(t.offset + pl);
  const sel = i === S.sel;
  const [c1, c2] = t.muted ? COLORS.muted : COLORS[t.role] || COLORS.music;
  const missing = S.missing.has(t.path);

  // отрезанная концом микса часть
  const ne = naturalEnd(t);
  if (!t.loop && ne > t.offset + pl + 0.01) {
    const gx0 = Math.max(X(t.offset + pl), x0);
    ctx.setLineDash([4, 4]); ctx.strokeStyle = "rgba(120,135,190,.5)"; ctx.lineWidth = 1.2;
    rrect(gx0, top, X(ne) - gx0, h, 12); ctx.fillStyle = "rgba(120,135,190,.05)"; ctx.fill(); ctx.stroke();
    ctx.setLineDash([]);
    if (pl <= 0) {
      ctx.fillStyle = "rgba(109,118,152,.9)"; ctx.font = "600 11px " + getComputedStyle(document.body).fontFamily;
      ctx.textBaseline = "middle"; ctx.fillText(t.name + " — за концом микса", gx0 + 10, top + h / 2);
      return;
    }
  }
  if (pl <= 0) return;
  const w = x1 - x0;

  // корпус клипа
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
  // волна
  const pk = S.peaks[t.path];
  const wTop = top + 20, wBot = bot - 4, mid = (wTop + wBot) / 2, half = (wBot - wTop) / 2;
  if (pk && pk.data) {
    const a = Math.max(x0, 0), b = Math.min(x1, CW), spp = 1 / S.pps, seg = segLen(t);
    const up = [], dn = [];
    for (let x = a; x <= b; x += 1) {
      const local = T(x) - t.offset;
      const g = gainAt(t, t.offset + local, mixEnd);
      const src = t.trim_start + (t.loop && seg > 0 ? local % seg : local);
      const i0 = Math.floor(src * pk.per), i1 = Math.max(i0 + 1, Math.floor((src + spp) * pk.per));
      let v = 0;
      for (let k = Math.max(0, i0); k < Math.min(i1, pk.data.length); k++) if (pk.data[k] > v) v = pk.data[k];
      const amp = Math.sqrt(Math.max(0, (v / 255) * g)) * half;
      up.push(x, mid - amp); dn.push(x, mid + amp);
    }
    if (up.length > 2) {
      const wg = ctx.createLinearGradient(0, wTop, 0, wBot);
      wg.addColorStop(0, alpha(c1, .9)); wg.addColorStop(.5, alpha(c2, .95)); wg.addColorStop(1, alpha(c1, .9));
      ctx.beginPath(); ctx.moveTo(up[0], up[1]);
      for (let k = 2; k < up.length; k += 2) ctx.lineTo(up[k], up[k + 1]);
      for (let k = dn.length - 2; k >= 0; k -= 2) ctx.lineTo(dn[k], dn[k + 1]);
      ctx.closePath(); ctx.fillStyle = wg; ctx.fill();
    }
  } else if (!missing) {
    ctx.fillStyle = alpha(c1, .5); ctx.font = "500 11px " + getComputedStyle(document.body).fontFamily;
    ctx.textBaseline = "middle"; ctx.fillText("построение волны…", x0 + 12, mid);
  }
  // границы повторов
  if (t.loop && segLen(t) > 0) {
    ctx.setLineDash([3, 4]); ctx.strokeStyle = alpha(c1, .6); ctx.lineWidth = 1;
    for (let k = 1; segLen(t) * k < pl; k++) {
      const xl = X(t.offset + segLen(t) * k); ctx.beginPath(); ctx.moveTo(xl, top); ctx.lineTo(xl, bot); ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  // огибающая громкости
  const [fi, fo] = effFades(t, mixEnd);
  const yOf = (g) => {
    // та же шкала, что у волны: sqrt(линейной громкости), 0 дБ — середина
    return wBot - Math.min(1, Math.sqrt(Math.max(0, g)) / 2) * (wBot - wTop);
  };
  const pts = [];
  const pushPt = (lt, force0) => {
    const g = force0 ? 0 : gainAt(t, t.offset + Math.min(Math.max(lt, 1e-6), pl - 1e-6), mixEnd);
    pts.push(X(t.offset + lt), yOf(g));
  };
  pushPt(0, fi > 0);
  for (let k = 1; k <= 24 && fi > 0; k++) pushPt(fi * k / 24);
  for (let k = 0; k < 24 && fo > 0; k++) pushPt(pl - fo + fo * k / 24);
  pushPt(pl, fo > 0);
  // заливка под фейдами
  ctx.fillStyle = "rgba(255,79,216,.07)";
  if (fi > 0) { ctx.beginPath(); ctx.moveTo(x0, wTop - 20); ctx.lineTo(X(t.offset + fi), wTop - 20); ctx.lineTo(x0, bot); ctx.closePath(); ctx.fill(); }
  if (fo > 0) { ctx.beginPath(); ctx.moveTo(x1, wTop - 20); ctx.lineTo(X(t.offset + pl - fo), wTop - 20); ctx.lineTo(x1, bot); ctx.closePath(); ctx.fill(); }
  ctx.save();
  ctx.shadowColor = "rgba(255,79,216,.6)"; ctx.shadowBlur = 6;
  ctx.strokeStyle = t.muted ? "rgba(150,150,170,.7)" : "#ff4fd8"; ctx.lineWidth = 2; ctx.lineJoin = "round";
  ctx.beginPath(); ctx.moveTo(pts[0], pts[1]);
  for (let k = 2; k < pts.length; k += 2) ctx.lineTo(pts[k], pts[k + 1]);
  ctx.stroke(); ctx.restore();

  // название
  ctx.font = "700 11.5px " + getComputedStyle(document.body).fontFamily; ctx.textBaseline = "middle";
  const label = (missing ? "⚠ файл не найден — " : "") + t.name;
  const lw = Math.min(ctx.measureText(label).width + 14, Math.max(0, w - 12));
  if (lw > 20) {
    const lx = Math.max(x0 + 6, Math.min(6, x1 - lw - 6));
    ctx.fillStyle = "rgba(255,255,255,.88)"; rrect(lx, top + 5, lw, 18, 9); ctx.fill();
    ctx.save(); ctx.beginPath(); ctx.rect(lx, top + 5, lw - 6, 18); ctx.clip();
    ctx.fillStyle = missing ? "#ff4f7b" : alpha(c1, 1); ctx.fillText(label, lx + 7, top + 14.5); ctx.restore();
  }
  ctx.restore();

  // ручки фейдов и краёв
  if (sel || S.hoverClip === i) {
    const hx = [[x0 + fi * S.pps, "in"], [x1 - fo * S.pps, "out"]];
    for (const [hxx] of hx) {
      ctx.beginPath(); ctx.arc(hxx, top + 1, 6, 0, Math.PI * 2);
      ctx.fillStyle = "#fff"; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = "#ff4fd8"; ctx.stroke();
    }
    ctx.fillStyle = "#fff"; ctx.strokeStyle = alpha(c1, .9); ctx.lineWidth = 1.5;
    for (const ex of (t.loop ? [x0] : [x0, x1])) { rrect(ex - 3, top + h / 2 - 13, 6, 26, 3); ctx.fill(); ctx.stroke(); }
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
    const hin = x0 + fi * S.pps, hout = x1 - fo * S.pps;
    const din = Math.abs(cx - hin), dout = Math.abs(cx - hout);
    if (Math.min(din, dout) <= 9) return { zone: din <= dout ? "fadein" : "fadeout", i };
  }
  if (Math.abs(cx - x0) <= EDGE) return { zone: "left", i };
  if (!t.loop && pl > 0 && Math.abs(cx - x1) <= EDGE) return { zone: "right", i };
  if (cx >= x0 && cx <= x1) return { zone: "body", i };
  return { zone: "lane", i };
}
const CURSORS = { left: "ew-resize", right: "ew-resize", body: "grab", fadein: "col-resize", fadeout: "col-resize", ruler: "pointer" };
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
    let k = Math.max(dt, -o.trim_start, -o.offset);
    k = r(Math.min(k, o.end - o.trim_start - 0.05));
    t.trim_start = Math.max(0, o.trim_start + k); t.offset = Math.max(0, o.offset + k);
  } else if (d.mode === "right") {
    const ne = r(Math.max(t.trim_start + 0.05, Math.min(t.duration, o.end + dt)));
    t.trim_end = ne >= t.duration - 1e-3 ? null : ne;
  } else if (d.mode === "fadein" || d.mode === "fadeout") {
    const mixEnd = mixLength(S.p), pl = playLen(t, mixEnd);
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
  if (h.i != null && h.i !== S.sel) { S.sel = h.i; renderAll(); }
  if (!h.i && h.i !== 0 || h.zone === "lane" || h.zone === "ruler" || h.zone === "empty") {
    S.drag = { mode: "seek" }; seek(T(cx)); return;
  }
  const t = S.p.tracks[h.i];
  S.drag = { mode: h.zone, i: h.i, x: cx, moved: false, orig: { offset: t.offset, trim_start: t.trim_start, end: srcEnd(t) } };
});
canvas.addEventListener("pointerup", (e) => {
  const d = S.drag; S.drag = null;
  if (!d || d.mode === "seek") return;
  if (d.moved) { sanitize(S.p.tracks[d.i]); commit(); }
  else seek(T(pos(e)[0]));
});
canvas.addEventListener("pointerleave", () => { if (!S.drag && S.hoverClip != null) { S.hoverClip = null; draw(); } });
canvas.addEventListener("wheel", (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, pos(e)[0]);
  } else if (e.shiftKey && !e.deltaX) {
    e.preventDefault(); scroller.scrollLeft += e.deltaY;
  }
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
  $("tlEmpty").hidden = n > 0;
  $("hint").textContent = n ? "Тяните клип — сдвиг, края — обрезка, розовые точки — fade. Ctrl + колесо — масштаб."
    : "Перетащите файлы сюда или нажмите «Добавить аудио»";
  renderHeaders(); renderInspector(); renderMix(); draw(); updateTime();
  $("btnUndo").disabled = H.idx <= 0; $("btnRedo").disabled = H.idx >= H.stack.length - 1;
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function renderHeaders() {
  const box = $("tlHeaderList");
  box.innerHTML = S.p.tracks.map((t, i) => {
    const extra = [];
    if (t.loop) extra.push("∞ по кругу");
    if (t.fade_in || t.fade_out) extra.push(`fade ${+t.fade_in.toFixed(1)}/${+t.fade_out.toFixed(1)}`);
    return `<div class="tl-head ${t.role} ${t.muted ? "muted" : ""} ${i === S.sel ? "sel" : ""}" data-i="${i}">
      <div class="nm" title="${esc(t.name)}">${esc(t.name)}</div>
      <div class="meta"><span class="pill ${t.role}">${t.role === "voice" ? "ГОЛОС" : "МУЗЫКА"}</span>
        <span>${sign(t.volume_db) || "0"} дБ</span>
        ${S.missing.has(t.path) ? '<span class="pill warn">НЕТ ФАЙЛА</span>' : ""}</div>
      <div class="meta">${extra.join(" · ") || "&nbsp;"}</div>
      <div class="mini-btns">
        <button data-act="mute" class="${t.muted ? "on" : ""}" title="Выключить / включить">M</button>
        <button data-act="up" title="Выше"><svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg></button>
        <button data-act="down" title="Ниже"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
      </div></div>`;
  }).join("");
}
$("tlHeaderList").addEventListener("click", (e) => {
  const head = e.target.closest(".tl-head"); if (!head) return;
  const i = +head.dataset.i, act = e.target.closest("button")?.dataset.act;
  S.sel = i;
  const tr = S.p.tracks;
  if (act === "mute") { tr[i].muted = !tr[i].muted; return commit(); }
  if (act === "up" && i > 0) { [tr[i - 1], tr[i]] = [tr[i], tr[i - 1]]; S.sel = i - 1; return commit(); }
  if (act === "down" && i < tr.length - 1) { [tr[i + 1], tr[i]] = [tr[i], tr[i + 1]]; S.sel = i + 1; return commit(); }
  renderAll();
});

function setRangeFill(el) {
  const p = (el.value - el.min) / (el.max - el.min) * 100;
  el.style.setProperty("--p", p + "%");
}
function setSeg(id, value) {
  for (const b of $(id).querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === String(value));
}
function setTimeInput(el, v) { if (document.activeElement !== el) { el.value = v == null ? "" : fmt(v); el.classList.remove("bad"); } }
function setNum(el, v) { if (document.activeElement !== el) el.value = +(+v).toFixed(2); }

function renderInspector() {
  const t = curTrack(), mixEnd = mixLength(S.p);
  $("inspector").classList.toggle("disabled", !t);
  if (!t) { $("inName").textContent = "не выбрана"; $("inInfo").innerHTML = ""; return; }
  $("inName").textContent = t.name;
  setSeg("inRole", t.role);
  $("inMute").checked = t.muted;
  const vol = $("inVol");
  vol.value = Math.max(-40, Math.min(12, t.volume_db)); setRangeFill(vol);
  $("inVolOut").textContent = `${sign(t.volume_db) || "0"} дБ · ${dbPct(t.volume_db)}%`;
  setTimeInput($("inOffset"), t.offset);
  setTimeInput($("inTrimStart"), t.trim_start);
  setTimeInput($("inTrimEnd"), t.trim_end);
  const pl = playLen(t, mixEnd);
  const fmax = Math.max(5, Math.ceil(Math.min(60, pl || 20)));
  for (const [id, v, out] of [["inFadeIn", t.fade_in, "inFadeInOut"], ["inFadeOut", t.fade_out, "inFadeOutOut"]]) {
    const el = $(id); el.max = fmax; el.value = Math.min(v, fmax); setRangeFill(el);
    $(out).textContent = `${(+v).toFixed(1)} с`;
  }
  setSeg("inCurve", t.fade_curve);
  $("inLoop").checked = t.loop;
  const cut = !t.loop && naturalEnd(t) > mixEnd + 0.01 && !t.muted;
  $("inInfo").innerHTML =
    `<span>Файл: <b>${fmt(t.duration, false)}</b></span>` +
    `<span>Фрагмент: <b>${fmt(segLen(t))}</b></span>` +
    `<span>Звучит в миксе: <b>${fmt(pl)}</b></span>` +
    (cut ? `<span class="warn">обрезана по длине микса — fade out стоит у конца микса</span>` : "");
}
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
function bindSeg(id, fn) {
  $(id).addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) fn(b.dataset.v); });
}
function bindNum(id, fn) {
  const el = $(id);
  el.addEventListener("change", () => { const v = parseFloat(String(el.value).replace(",", ".")); if (isFinite(v)) fn(Math.max(0, v)); else renderAll(); });
}

$("inCurve").innerHTML = CURVES.map(([k, l]) => {
  let d = "";
  for (let s = 0; s <= 20; s++) d += `${s ? "L" : "M"}${1 + s}  ${13 - fadeShape(s / 20, k) * 12} `;
  return `<button data-v="${k}"><svg viewBox="0 0 22 14"><path d="${d}"/></svg>${l}</button>`;
}).join("");

bindSeg("inRole", (v) => setTrack({ role: v }));
$("inMute").addEventListener("change", (e) => setTrack({ muted: e.target.checked }));
$("inVol").addEventListener("input", (e) => setTrack({ volume_db: +e.target.value }, false));
$("inVol").addEventListener("change", () => commit());
$("inVol").addEventListener("dblclick", () => setTrack({ volume_db: 0 }));
bindTime("inOffset", (v) => setTrack({ offset: Math.max(0, v || 0) }));
bindTime("inTrimStart", (v) => setTrack({ trim_start: Math.max(0, v || 0) }));
bindTime("inTrimEnd", (v) => setTrack({ trim_end: v }), true);
$("inFadeIn").addEventListener("input", (e) => setTrack({ fade_in: +e.target.value }, false));
$("inFadeOut").addEventListener("input", (e) => setTrack({ fade_out: +e.target.value }, false));
$("inFadeIn").addEventListener("change", () => commit());
$("inFadeOut").addEventListener("change", () => commit());
bindSeg("inCurve", (v) => setTrack({ fade_curve: v }));
$("inLoop").addEventListener("change", (e) => setTrack({ loop: e.target.checked }));
$("btnOffsetCursor").onclick = () => setTrack({ offset: S.playhead });
$("btnResetTrim").onclick = () => setTrack({ trim_start: 0, trim_end: null });
$("btnCutBefore").onclick = () => {
  const t = curTrack(); if (!t) return;
  const local = S.playhead - t.offset, pl = playLen(t, mixLength(S.p));
  if (local <= 0 || local >= pl) return toast("Поставьте курсор (щелчок по шкале) внутри выбранной дорожки.");
  const seg = segLen(t);
  setTrack({ trim_start: t.trim_start + (t.loop ? local % seg : local), offset: S.playhead });
};
$("btnCutAfter").onclick = () => {
  const t = curTrack(); if (!t) return;
  const local = S.playhead - t.offset;
  if (local <= 0 || local > segLen(t)) return toast("Поставьте курсор внутри выбранной дорожки (в пределах одного повтора).");
  setTrack({ trim_end: t.trim_start + local, loop: false });
};
$("btnRemove").onclick = removeSelected;
function removeSelected() {
  if (S.sel == null) return;
  S.p.tracks.splice(S.sel, 1);
  S.sel = S.p.tracks.length ? Math.min(S.sel, S.p.tracks.length - 1) : null;
  S.autoFit = true;
  commit();
}

bindSeg("mxMode", (v) => setMix({ length_mode: v }));
bindNum("mxTail", (v) => setMix({ tail: v }));
bindTime("mxLen", (v) => setMix({ manual_length: Math.max(0.1, v || 0.1) }));
$("mxVol").addEventListener("input", (e) => setMix({ master_volume_db: +e.target.value }, false));
$("mxVol").addEventListener("change", () => commit());
$("mxVol").addEventListener("dblclick", () => setMix({ master_volume_db: 0 }));
bindNum("mxFadeIn", (v) => setMix({ master_fade_in: v }));
bindNum("mxFadeOut", (v) => setMix({ master_fade_out: v }));
$("mxDuck").addEventListener("change", (e) => setMix({ ducking: e.target.checked }));
bindSeg("mxDuckPreset", (v) => setMix({ duck_preset: v, ducking: true }));
$("mxNorm").addEventListener("change", (e) => setMix({ normalize: e.target.checked }));
$("mxLufs").addEventListener("change", (e) => setMix({ target_lufs: +e.target.value, normalize: true }));
$("mxLim").addEventListener("change", (e) => setMix({ limiter: e.target.checked }));

// ------------------------------------------------------------------ воспроизведение
const audio = $("audio");
let rafId = null;
function seek(t) {
  S.playhead = Math.max(0, Math.min(t, mixLength(S.p)));
  draw(); updateTime();
  if (S.playing) scheduleRestart(150);
}
function scheduleRestart(ms = 380) {
  if (!S.playing) return;
  clearTimeout(S.restartTimer);
  S.restartTimer = setTimeout(() => play(), ms);
}
async function play() {
  const total = mixLength(S.p);
  if (!activeTracks(S.p).length) return toast("Добавьте хотя бы одну дорожку.");
  if (S.playhead >= total - 0.05) S.playhead = 0;
  const start = S.playhead;
  try {
    const r = await post("/api/preview", { project: projectPayload(), start });
    audio.src = `/api/stream/${r.id}.wav?t=${encodeURIComponent(TOKEN)}`;
    S.playStart = start; S.playing = true; document.body.classList.add("playing");
    await audio.play();
    cancelAnimationFrame(rafId); tick();
  } catch (e) {
    if (e.name === "AbortError") return;
    stop(); toast(e.message, "err", 7000);
  }
}
function tick() {
  if (!S.playing) return;
  const total = mixLength(S.p);
  S.playhead = Math.min(total, S.playStart + (audio.currentTime || 0));
  draw(); updateTime();
  const x = X(S.playhead);
  if (x > CW - 40) scroller.scrollLeft += x - 80;
  if (S.playhead >= total - 0.01) { stop(); S.playhead = total; draw(); return; }
  rafId = requestAnimationFrame(tick);
}
function stop() {
  clearTimeout(S.restartTimer);
  S.playing = false; document.body.classList.remove("playing");
  cancelAnimationFrame(rafId);
  audio.pause(); audio.removeAttribute("src"); audio.load();
  post("/api/preview/stop").catch(() => {});
}
audio.addEventListener("ended", () => { if (S.playing) stop(); });
audio.addEventListener("error", () => { if (S.playing && audio.getAttribute("src")) { stop(); toast("Не удалось воспроизвести превью.", "err"); } });
$("btnPlay").onclick = () => (S.playing ? stop() : play());
$("btnHome").onclick = () => { seek(0); scroller.scrollLeft = 0; };

// ------------------------------------------------------------------ проект
$("btnAdd").onclick = $("btnAdd2").onclick = () => $("fileInput").click();
$("fileInput").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
$("btnUndo").onclick = undo; $("btnRedo").onclick = redo;
$("btnZoomIn").onclick = () => zoomAt(1.5, CW / 2);
$("btnZoomOut").onclick = () => zoomAt(1 / 1.5, CW / 2);
$("btnZoomFit").onclick = () => { S.autoFit = true; scroller.scrollLeft = 0; draw(); };
$("btnNew").onclick = () => {
  if (S.p.tracks.length && !confirm("Начать новый проект? Несохранённые изменения пропадут.")) return;
  stop(); S.p = defaultProject(); S.sel = null; S.playhead = 0; S.autoFit = true; S.projectName = "проект";
  commit(); resetHistory(); renderAll();
};
$("btnSave").onclick = saveProject;
const native = () => (window.pywebview && window.pywebview.api) || null;
async function saveProject() {
  const text = JSON.stringify({ version: 1, ...S.p }, null, 2);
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
  p.tracks = d.tracks.map((t) => ({
    name: "", role: "music", volume_db: 0, muted: false, offset: 0, trim_start: 0, trim_end: null,
    fade_in: 0, fade_out: 0, fade_curve: "qsin", loop: false, duration: 0, ...t,
  }));
  S.p = p; S.sel = p.tracks.length ? 0 : null; S.playhead = 0; S.autoFit = true; S.projectName = name || "проект";
  S.peaks = {}; S.missing = new Set();
  p.tracks.forEach((t) => loadPeaks(t.path));
  resetHistory(); commit();
}

// ------------------------------------------------------------------ перетаскивание файлов
let dragDepth = 0;
window.addEventListener("dragenter", (e) => { if ([...e.dataTransfer.types].includes("Files")) { dragDepth++; document.body.classList.add("dragging"); } });
window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove("dragging"); });
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
  const files = [...e.dataTransfer.files];
  const proj = files.find((f) => /\.amix$/i.test(f.name));
  if (proj) {
    proj.text().then((txt) => loadProjectData(JSON.parse(txt), proj.name.replace(/\.amix$/i, "")))
      .catch((err) => toast("Не удалось открыть проект: " + err.message, "err"));
    return;
  }
  addFiles(files);
});

// ------------------------------------------------------------------ клавиатура
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.type !== "range"
    && document.activeElement.type !== "checkbox";
  const mod = e.ctrlKey || e.metaKey;
  if (!$("exportModal").hidden) { if (e.key === "Escape") closeExport(); return; }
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
const EX = { fmt: null, rate: 48000, ch: 2, job: null, timer: null };
function prefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch (e) { return {}; } }
function savePrefs(p) { try { localStorage.setItem(PREF_KEY, JSON.stringify({ ...prefs(), ...p })); } catch (e) { /* */ } }

$("btnExport").onclick = openExport;
function openExport() {
  if (!S.info) return toast("Сервер ещё не готов.", "err");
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
  const base = (voice ? voice.name.replace(/\.[^.]+$/, "") + "_mix" : S.projectName);
  $("exName").value = base; $("exTitle").value = voice ? voice.name.replace(/\.[^.]+$/, "") : base;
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
function closeExport() {
  if (EX.job) return;
  $("exportModal").hidden = true;
}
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

// ------------------------------------------------------------------ старт
(async function init() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (saved && saved.p && Array.isArray(saved.p.tracks)) loadProjectData(saved.p, saved.name);
  } catch (e) { /* */ }
  resetHistory(); renderAll();
  try {
    S.info = await api("/api/info");
    if (!S.info.ffmpeg) toast(S.info.error + "\nСкачать: https://ffmpeg.org/download.html", "err", 0);
  } catch (e) {
    toast(TOKEN ? "Сервер AudioMix недоступен. Запустите программу заново." :
      "Откройте AudioMix по ссылке из окна запуска (в ней есть ключ доступа).", "err", 0);
  }
})();
