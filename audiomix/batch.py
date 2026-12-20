"""Пакетная обработка: много записей голоса + одна фоновая музыка -> много готовых файлов.

Настройки берутся из шаблона (текущего проекта): громкость, фейды и сдвиг голоса,
громкость/фейды/повтор музыки, приглушение, нормализация, лимитер и т. д.
"""

from __future__ import annotations

import copy
import os
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Callable, List, Optional

from . import render
from .formats import Format
from .model import (LENGTH_MANUAL, LENGTH_VOICE, ROLE_MUSIC, ROLE_VOICE, Clip, Project,
                    Track)


class BatchError(render.RenderError):
    pass


def default_music_track() -> Track:
    return Track(role=ROLE_MUSIC, volume_db=-14.0, fade_in=1.5, fade_out=3.0,
                 loop=True, crossfade=2.0)


def make_project(template: Project, voice: Clip, music: Optional[List[Clip]] = None) -> Project:
    """Проект для одной записи голоса по образцу template.

    music: файлы фоновой музыки (звучат один за другим, по кругу) или None —
    тогда остаётся музыка шаблона как есть.
    """
    p = copy.deepcopy(template)
    voices = [t for t in p.tracks if t.role == ROLE_VOICE and not t.muted]
    vt = copy.deepcopy(voices[0]) if voices else Track(role=ROLE_VOICE)
    vt.clips = [Clip(path=voice.path, name=voice.name, duration=voice.duration)]
    vt.name = voice.name
    vt.muted = False
    others = [t for t in p.tracks if t.role != ROLE_VOICE]
    if music:
        tmpl = next((t for t in others if not t.muted), None)
        mt = copy.deepcopy(tmpl) if tmpl else default_music_track()
        mt.clips = [Clip(path=c.path, name=c.name, duration=c.duration) for c in music]
        mt.name = music[0].name
        mt.muted = False
        others = [mt]
    if not any(not t.muted and t.segment_length > 0 for t in others):
        raise BatchError("Нет фоновой музыки: добавьте её в окне пакетной обработки "
                         "или в проект.")
    p.tracks = [vt] + others
    if p.length_mode == LENGTH_MANUAL:
        p.length_mode = LENGTH_VOICE
    return p


def output_name(voice_name: str, ext: str, folder: str, suffix: str = "_mix") -> str:
    stem = os.path.splitext(os.path.basename(voice_name))[0] or "audio"
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", stem).strip(" .") or "audio"
    path = os.path.join(folder, f"{stem}{suffix}.{ext}")
    k = 2
    while os.path.exists(path):
        path = os.path.join(folder, f"{stem}{suffix}_{k}.{ext}")
        k += 1
    return path


@dataclass
class Item:
    name: str
    state: str = "wait"          # wait | run | ok | error | skip
    error: str = ""
    path: str = ""
    progress: float = 0.0


def default_workers(n_items: int) -> int:
    """Сколько записей сводить одновременно: каждая занимает ~2 ядра (сведение + кодирование)."""
    cores = os.cpu_count() or 2
    return max(1, min(n_items, cores // 2 or 1, 8))


@dataclass
class Batch:
    items: List[Item] = field(default_factory=list)
    folder: str = ""
    cancel: threading.Event = field(default_factory=threading.Event)
    workers: int = 1

    @property
    def running(self) -> List[int]:
        return [i for i, it in enumerate(self.items) if it.state == "run"]

    @property
    def progress(self) -> float:
        if not self.items:
            return 1.0
        done = sum(1 for i in self.items if i.state in ("ok", "error", "skip"))
        cur = sum(i.progress for i in self.items if i.state == "run")
        return (done + cur) / len(self.items)


def run(batch: Batch, template: Project, voices: List[Clip], music: Optional[List[Clip]],
        fmt: Format, quality: int, *, sample_rate: int = 48000, channels: int = 2,
        metadata: Optional[dict] = None,
        on_change: Optional[Callable[[], None]] = None) -> None:
    """Сводит и сохраняет все записи (по batch.workers одновременно).
    Ошибка в одной записи не останавливает остальные."""
    os.makedirs(batch.folder, exist_ok=True)
    names_lock = threading.Lock()

    def one(i: int, v: Clip) -> None:
        item = batch.items[i]
        if batch.cancel.is_set():
            item.state = "skip"
            return
        item.state = "run"
        try:
            p = make_project(template, v, music)
            with names_lock:   # имя занимаем сразу, чтобы параллельные записи не совпали
                out = output_name(v.name, fmt.ext, batch.folder)
                open(out, "wb").close()
            meta = dict(metadata or {})
            meta.setdefault("title", os.path.splitext(v.name)[0])

            def progress(frac, _stage):
                item.progress = frac
                if on_change:
                    on_change()

            try:
                render.export(p, out, fmt, quality, sample_rate=sample_rate, channels=channels,
                              metadata=meta, progress=progress, cancel=batch.cancel)
            except BaseException:
                if os.path.exists(out) and os.path.getsize(out) == 0:
                    os.remove(out)
                raise
            item.path = out
            item.state = "ok"
        except render.Cancelled:
            item.state = "skip"
        except Exception as e:  # noqa: BLE001
            item.state = "error"
            item.error = str(e)
        item.progress = 1.0
        if on_change:
            on_change()

    with ThreadPoolExecutor(max_workers=max(1, batch.workers)) as pool:
        for f in [pool.submit(one, i, v) for i, v in enumerate(voices)]:
            f.result()
