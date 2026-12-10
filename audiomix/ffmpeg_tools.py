"""Поиск ffmpeg/ffprobe, определение длительности, кодеков и построение волны."""

from __future__ import annotations

import functools
import json
import os
import shutil
import subprocess
import sys
from array import array
from typing import List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))


class FFmpegNotFound(RuntimeError):
    pass


def _app_dirs() -> List[str]:
    dirs = []
    if getattr(sys, "frozen", False):  # собрано PyInstaller'ом
        dirs.append(os.path.dirname(sys.executable))
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            dirs.append(meipass)
    dirs.append(os.path.dirname(HERE))
    return dirs


def _find_tool(name: str) -> Optional[str]:
    env = os.environ.get("AUDIOMIX_" + name.upper())
    if env and os.path.isfile(env):
        return env
    exe = name + (".exe" if os.name == "nt" else "")
    for d in _app_dirs():
        for sub in ("", "ffmpeg", os.path.join("ffmpeg", "bin"), "bin"):
            cand = os.path.join(d, sub, exe)
            if os.path.isfile(cand):
                return cand
    return shutil.which(name)


@functools.lru_cache(maxsize=None)
def tool(name: str) -> str:
    path = _find_tool(name)
    if not path:
        raise FFmpegNotFound(
            f"Не найден {name}. Установите FFmpeg и добавьте его в PATH, "
            f"или положите {name} в папку ffmpeg рядом с программой."
        )
    return path


def has_tool(name: str) -> bool:
    try:
        tool(name)
        return True
    except FFmpegNotFound:
        return False


def popen_kwargs() -> dict:
    """Скрыть консольные окна в Windows."""
    if os.name == "nt":
        return {"creationflags": 0x08000000}  # CREATE_NO_WINDOW
    return {}


def run(args: List[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, **popen_kwargs(), **kw)


@functools.lru_cache(maxsize=None)
def encoders() -> frozenset:
    res = run([tool("ffmpeg"), "-hide_banner", "-encoders"])
    names = set()
    for line in res.stdout.decode("utf-8", "replace").splitlines():
        parts = line.split()
        if len(parts) >= 2 and len(parts[0]) == 6 and parts[0][0] == "A":
            names.add(parts[1])
    return frozenset(names)


def probe(path: str) -> dict:
    """Возвращает {'duration': float, 'sample_rate': int, 'channels': int, 'codec': str}."""
    res = run([
        tool("ffprobe"), "-v", "error", "-select_streams", "a:0",
        "-show_entries", "stream=codec_name,sample_rate,channels,duration:format=duration",
        "-of", "json", path,
    ])
    if res.returncode != 0:
        msg = res.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"Не удалось прочитать файл {os.path.basename(path)}: {msg}")
    data = json.loads(res.stdout.decode("utf-8", "replace") or "{}")
    streams = data.get("streams") or []
    if not streams:
        raise RuntimeError(f"В файле {os.path.basename(path)} нет звуковой дорожки")
    st = streams[0]
    dur = st.get("duration") or (data.get("format") or {}).get("duration")
    try:
        duration = float(dur)
    except (TypeError, ValueError):
        duration = 0.0
    if duration <= 0:
        duration = _measure_duration(path)
    return {
        "duration": duration,
        "sample_rate": int(st.get("sample_rate") or 0),
        "channels": int(st.get("channels") or 0),
        "codec": st.get("codec_name") or "",
    }


def _measure_duration(path: str) -> float:
    """Точная длительность декодированием (для файлов без длительности в заголовке)."""
    res = run([tool("ffmpeg"), "-hide_banner", "-nostdin", "-i", path, "-vn",
               "-f", "null", "-progress", "pipe:1", "-nostats", "-"])
    last = 0.0
    for line in res.stdout.decode("utf-8", "replace").splitlines():
        if line.startswith("out_time_us="):
            try:
                last = int(line.split("=", 1)[1]) / 1e6
            except ValueError:
                pass
    return last


PEAKS_PER_SEC = 50


def peaks(path: str, per_sec: int = PEAKS_PER_SEC) -> array:
    """Пиковые значения (0..1) с шагом 1/per_sec секунды для отрисовки волны."""
    rate = per_sec * 40
    res = run([tool("ffmpeg"), "-hide_banner", "-nostdin", "-v", "error", "-i", path,
               "-vn", "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"])
    raw = res.stdout
    raw = raw[: len(raw) - len(raw) % 4]
    try:
        import numpy as np  # необязательно, но быстрее
        data = np.abs(np.frombuffer(raw, dtype="<f4"))
        n = len(data) // 40
        if n == 0:
            return array("f")
        out = data[: n * 40].reshape(n, 40).max(axis=1).clip(0, 1)
        return array("f", out.astype("f4").tobytes())
    except ImportError:
        samples = array("f")
        samples.frombytes(raw)
        if sys.byteorder != "little":
            samples.byteswap()
        out = array("f")
        for i in range(0, len(samples) - 39, 40):
            chunk = samples[i:i + 40]
            out.append(min(1.0, max(max(chunk), -min(chunk))))
        return out
