"""Модель проекта: дорожки, параметры микса, расчёт таймингов, сохранение в JSON."""

from __future__ import annotations

import json
import math
import os
from dataclasses import asdict, dataclass, field
from typing import List, Optional

ROLE_VOICE = "voice"
ROLE_MUSIC = "music"

LENGTH_LONGEST = "longest"   # по самой длинной дорожке
LENGTH_VOICE = "voice"       # по концу голоса + «хвост»
LENGTH_MANUAL = "manual"     # задано вручную

# Кривые затухания ffmpeg afade: (ключ ffmpeg, подпись)
FADE_CURVES = [
    ("tri", "Линейная"),
    ("qsin", "Плавная (синус)"),
    ("hsin", "S-образная"),
    ("log", "Логарифмическая"),
    ("exp", "Экспоненциальная"),
]

# Сила автоприглушения музыки под голосом: threshold (линейный), ratio
DUCK_PRESETS = {
    "light": ("Слабое", 0.06, 3.0),
    "medium": ("Среднее", 0.03, 6.0),
    "strong": ("Сильное", 0.015, 12.0),
}

PROJECT_VERSION = 1


@dataclass
class Clip:
    """Один звуковой файл (или его кусок) внутри дорожки."""
    path: str
    name: str = ""
    duration: float = 0.0        # длительность исходного файла (определяется ffprobe)
    trim_start: float = 0.0      # с какого места файла брать звук, с
    trim_end: Optional[float] = None  # до какого места файла (None = до конца)
    gain_db: float = 0.0         # подстройка громкости этого фрагмента
    gap: float = 0.0             # пауза перед фрагментом, с (для первого не используется)

    def __post_init__(self) -> None:
        if not self.name:
            self.name = os.path.basename(self.path)

    @property
    def source_end(self) -> float:
        end = self.duration if self.trim_end is None else min(self.trim_end, self.duration or self.trim_end)
        return max(end, self.trim_start)

    @property
    def segment_length(self) -> float:
        return max(0.0, self.source_end - self.trim_start)


@dataclass
class Track:
    """Дорожка: один или несколько фрагментов подряд, общие громкость, фейды и повтор."""
    clips: List[Clip] = field(default_factory=list)
    name: str = ""
    role: str = ROLE_MUSIC
    volume_db: float = 0.0
    muted: bool = False
    offset: float = 0.0          # где дорожка начинается в миксе, с
    fade_in: float = 0.0
    fade_out: float = 0.0
    fade_curve: str = "qsin"
    loop: bool = False           # повторять всю цепочку до конца микса
    loop_crossfade: float = 1.0  # плавный стык повторов, с
    crossfade: float = 0.0       # плавный переход между фрагментами, с

    def __post_init__(self) -> None:
        self.clips = [c if isinstance(c, Clip) else Clip(**c) for c in self.clips]
        if not self.name and self.clips:
            self.name = self.clips[0].name

    @classmethod
    def from_file(cls, path: str, duration: float, role: str = ROLE_MUSIC, **kw) -> "Track":
        clip_kw = {k: kw.pop(k) for k in ("trim_start", "trim_end", "gain_db") if k in kw}
        return cls(clips=[Clip(path=path, duration=duration, **clip_kw)], role=role, **kw)

    # --- раскладка фрагментов ---------------------------------------------
    def playable_clips(self) -> List[Clip]:
        return [c for c in self.clips if c.segment_length > 0]

    def layout(self):
        """[(фрагмент, начало в цепочке, длина, кроссфейд с предыдущим)]."""
        out = []
        t = 0.0
        prev = None
        for c in self.playable_clips():
            seg = c.segment_length
            xf = 0.0
            if prev is None:
                start = 0.0
            elif c.gap > 0:
                start = t + c.gap
            else:
                xf = min(self.crossfade, prev / 2, seg / 2) if self.crossfade > 0 else 0.0
                start = t - xf
            out.append((c, start, seg, xf))
            t = start + seg
            prev = seg
        return out

    @property
    def segment_length(self) -> float:
        """Длина всей цепочки фрагментов (без учёта повтора)."""
        lay = self.layout()
        return lay[-1][1] + lay[-1][2] if lay else 0.0

    def loop_seam(self) -> float:
        seq = self.segment_length
        return max(0.0, min(self.loop_crossfade, seq / 4)) if self.loop_crossfade > 0 else 0.0

    def seq_pos(self, local: float) -> float:
        """Позиция внутри цепочки для момента local дорожки (с учётом повторов)."""
        seq = self.segment_length
        if not self.loop or local < seq or seq <= 0:
            return local
        x = self.loop_seam()
        return x + (local - x) % (seq - x)

    # --- расчёты -------------------------------------------------------
    def natural_end(self) -> float:
        """Где дорожка кончилась бы в миксе без повтора."""
        return self.offset + self.segment_length

    def play_length(self, mix_end: float) -> float:
        """Сколько секунд дорожка реально звучит в миксе длиной mix_end."""
        avail = mix_end - self.offset
        if self.loop and self.segment_length > 0:
            return max(0.0, avail)
        return max(0.0, min(self.segment_length, avail))

    def effective_fades(self, mix_end: float):
        """Фейды, ограниченные реальной длиной звучания (fade_in, fade_out)."""
        length = self.play_length(mix_end)
        fi = max(0.0, min(self.fade_in, length))
        fo = max(0.0, min(self.fade_out, length))
        if fi + fo > length and length > 0:
            k = length / (fi + fo)
            fi, fo = fi * k, fo * k
        return fi, fo

    def gain_at(self, t: float, mix_end: float) -> float:
        """Линейный коэффициент громкости в момент t микса (для отрисовки огибающей)."""
        length = self.play_length(mix_end)
        local = t - self.offset
        if self.muted or local < 0 or local > length:
            return 0.0
        g = 10 ** (self.volume_db / 20.0)
        fi, fo = self.effective_fades(mix_end)
        if fi > 0 and local < fi:
            g *= fade_shape(local / fi, self.fade_curve)
        if fo > 0 and local > length - fo:
            g *= fade_shape((length - local) / fo, self.fade_curve)
        return g


def track_from_dict(td: dict, base_dir: Optional[str] = None) -> Track:
    """Дорожка из JSON; понимает и старый формат (один файл прямо в дорожке)."""
    td = dict(td)
    clips = td.pop("clips", None)
    if clips is None:
        clips = [{k: td.get(k) for k in ("path", "name", "duration", "trim_start", "trim_end")
                  if td.get(k) is not None}]
    out = []
    clip_fields = Clip.__dataclass_fields__
    for cd in clips:
        cd = dict(cd)
        rel = cd.pop("relpath", None)
        if base_dir and rel and not os.path.exists(cd.get("path", "")):
            cand = os.path.normpath(os.path.join(base_dir, rel))
            if os.path.exists(cand):
                cd["path"] = cand
        if cd.get("path"):
            out.append(Clip(**{k: v for k, v in cd.items() if k in clip_fields}))
    track_fields = Track.__dataclass_fields__
    return Track(clips=out, **{k: v for k, v in td.items() if k in track_fields and k != "clips"})


def fade_shape(x: float, curve: str) -> float:
    """Приближение кривых ffmpeg afade (x от 0 до 1)."""
    x = max(0.0, min(1.0, x))
    if curve == "qsin":
        return math.sin(x * math.pi / 2)
    if curve == "hsin":
        return (1 - math.cos(math.pi * x)) / 2
    if curve == "log":
        return max(0.0, min(1.0, 1 + 0.2 * math.log10(x))) if x > 0 else 0.0
    if curve == "exp":
        return math.exp(-11.512925464970227 * (1 - x))
    return x


@dataclass
class Project:
    tracks: List[Track] = field(default_factory=list)
    length_mode: str = LENGTH_VOICE
    tail: float = 2.0                 # хвост после голоса, с
    manual_length: float = 60.0
    master_volume_db: float = 0.0
    master_fade_in: float = 0.0
    master_fade_out: float = 0.0
    ducking: bool = False
    duck_preset: str = "medium"
    normalize: bool = False
    target_lufs: float = -16.0
    limiter: bool = True

    # --- длительность ----------------------------------------------------
    def active_tracks(self) -> List[Track]:
        return [t for t in self.tracks if not t.muted and t.segment_length > 0]

    def mix_length(self) -> float:
        active = self.active_tracks()
        if self.length_mode == LENGTH_MANUAL:
            return max(0.0, self.manual_length)
        if self.length_mode == LENGTH_VOICE:
            voices = [t for t in active if t.role == ROLE_VOICE]
            if voices:
                return max(t.natural_end() for t in voices) + max(0.0, self.tail)
        if not active:
            return 0.0
        non_loop = [t for t in active if not t.loop]
        pool = non_loop or active
        return max(t.natural_end() for t in pool)

    # --- JSON ------------------------------------------------------------
    def to_dict(self, base_dir: Optional[str] = None) -> dict:
        d = asdict(self)
        if base_dir:
            for t in d["tracks"]:
                for c in t["clips"]:
                    try:
                        c["relpath"] = os.path.relpath(c["path"], base_dir)
                    except ValueError:  # другой диск в Windows
                        pass
        d["version"] = PROJECT_VERSION
        return d

    @classmethod
    def from_dict(cls, d: dict, base_dir: Optional[str] = None) -> "Project":
        d = dict(d)
        d.pop("version", None)
        tracks = [track_from_dict(td, base_dir) for td in d.pop("tracks", [])]
        proj_fields = cls.__dataclass_fields__
        return cls(tracks=tracks, **{k: v for k, v in d.items() if k in proj_fields})

    def save(self, path: str) -> None:
        base = os.path.dirname(os.path.abspath(path))
        with open(path, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(base), f, ensure_ascii=False, indent=2)

    @classmethod
    def load(cls, path: str) -> "Project":
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        return cls.from_dict(d, os.path.dirname(os.path.abspath(path)))


def guess_role(path: str, existing: List[Track]) -> str:
    name = os.path.basename(path).lower()
    for key in ("voice", "vocal", "speech", "narrat", "голос", "диктор", "речь", "озвуч"):
        if key in name:
            return ROLE_VOICE
    for key in ("music", "bgm", "back", "музык", "фон", "minus", "минус"):
        if key in name:
            return ROLE_MUSIC
    if not any(t.role == ROLE_VOICE for t in existing):
        return ROLE_VOICE
    return ROLE_MUSIC


def new_track(path: str, duration: float, existing: List[Track]) -> Track:
    role = guess_role(path, existing)
    t = Track.from_file(os.path.abspath(path), duration, role=role)
    if role == ROLE_MUSIC:
        # фоновая музыка: тише голоса, плавно появляется и затухает,
        # повторяется по кругу до конца голоса, песни переходят друг в друга плавно
        t.volume_db = -14.0
        t.fade_in = 1.5
        t.fade_out = 3.0
        t.loop = True
        t.crossfade = 2.0
    return t


def parse_time(text: str) -> float:
    """'83.5', '1:23.5', '0:01:23,5' -> секунды."""
    s = text.strip().replace(",", ".")
    if not s:
        raise ValueError("пустое значение")
    neg = s.startswith("-")
    if neg:
        s = s[1:]
    parts = s.split(":")
    if len(parts) > 3:
        raise ValueError(text)
    total = 0.0
    for p in parts:
        total = total * 60 + float(p or 0)
    return -total if neg else total


def format_time(sec: Optional[float], precise: bool = True) -> str:
    if sec is None:
        return ""
    neg = sec < 0
    sec = abs(sec)
    m, s = divmod(sec, 60)
    h, m = divmod(int(m), 60)
    if precise:
        txt = f"{h}:{m:02d}:{s:05.2f}" if h else f"{m}:{s:05.2f}"
    else:
        txt = f"{h}:{m:02d}:{int(s):02d}" if h else f"{m}:{int(s):02d}"
    return ("-" if neg else "") + txt
