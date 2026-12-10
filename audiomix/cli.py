"""Командная строка: сведение без графического интерфейса.

Примеры:
  python -m audiomix mix --voice голос.wav --music фон.mp3 -o итог.mp3
  python -m audiomix mix --voice голос.wav --music фон.mp3 --music-volume -18 \\
      --fade-in 2 --fade-out 4 --duck --format aac --quality 0 -o итог.m4a
  python -m audiomix render проект.amix -o итог.opus
"""

from __future__ import annotations

import argparse
import os
import sys

from . import ffmpeg_tools, formats, render
from .model import (DUCK_PRESETS, LENGTH_LONGEST, LENGTH_MANUAL, LENGTH_VOICE, ROLE_MUSIC,
                    ROLE_VOICE, Project, Track, parse_time)


def _progress(frac: float, stage: str) -> None:
    sys.stderr.write(f"\r{stage} {frac * 100:5.1f}%")
    sys.stderr.flush()


def _add_export_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("-o", "--output", required=True, help="выходной файл")
    p.add_argument("--format", help="mp3, aac, he_aac, opus, ogg, flac, alac, wav "
                                    "(по умолчанию — по расширению файла)")
    p.add_argument("--quality", type=int, help="номер варианта качества (см. list-formats)")
    p.add_argument("--rate", type=int, default=48000, help="частота дискретизации")
    p.add_argument("--mono", action="store_true", help="сохранить в моно")
    p.add_argument("--title")
    p.add_argument("--artist")


def _export(project: Project, a: argparse.Namespace) -> int:
    fmts = formats.available_formats()
    key = a.format
    if not key:
        ext = os.path.splitext(a.output)[1].lower().lstrip(".")
        key = formats.EXT_TO_KEY.get(ext)
        if not key:
            print(f"Не знаю формат для расширения .{ext}; укажите --format", file=sys.stderr)
            return 2
    if key not in fmts:
        print(f"Формат {key} недоступен в вашем ffmpeg. Доступны: {', '.join(fmts)}",
              file=sys.stderr)
        return 2
    fmt = fmts[key]
    q = fmt.default_quality if a.quality is None else a.quality
    render.export(project, a.output, fmt, q, sample_rate=a.rate, channels=1 if a.mono else 2,
                  metadata={"title": a.title, "artist": a.artist}, progress=_progress)
    sys.stderr.write("\n")
    print(f"Сохранено: {a.output}  ({fmt.label}, {fmt.qualities[q].label})")
    return 0


def _track(path: str, role: str) -> Track:
    info = ffmpeg_tools.probe(path)
    return Track.from_file(os.path.abspath(path), info["duration"], role=role)


def cmd_mix(a: argparse.Namespace) -> int:
    p = Project(tail=a.tail, ducking=a.duck, duck_preset=a.duck_strength,
                normalize=a.lufs is not None, target_lufs=a.lufs if a.lufs is not None else -16,
                master_fade_out=a.master_fade_out)
    for v in a.voice:
        t = _track(v, ROLE_VOICE)
        t.volume_db = a.voice_volume
        t.offset = a.voice_offset
        p.tracks.append(t)
    if a.music:
        # все файлы музыки — одна дорожка, звучат один за другим
        t = Track(clips=[_track(m, ROLE_MUSIC).clips[0] for m in a.music], role=ROLE_MUSIC)
        t.clips[0].trim_start = a.music_start
        t.volume_db = a.music_volume
        t.fade_in, t.fade_out = a.fade_in, a.fade_out
        t.loop = not a.no_loop
        t.crossfade = a.crossfade
        t.fade_curve = a.curve
        p.tracks.append(t)
    if len(a.voice) > 1:
        # несколько файлов голоса — тоже одна дорожка, подряд с паузой
        voice = p.tracks[0]
        for vt in p.tracks[1:len(a.voice)]:
            c = vt.clips[0]
            c.gap = a.voice_gap
            voice.clips.append(c)
        del p.tracks[1:len(a.voice)]
    if a.length is not None:
        p.length_mode, p.manual_length = LENGTH_MANUAL, a.length
    elif a.voice:
        p.length_mode = LENGTH_VOICE
    else:
        p.length_mode = LENGTH_LONGEST
    return _export(p, a)


def cmd_render(a: argparse.Namespace) -> int:
    return _export(Project.load(a.project), a)


def cmd_list(_a: argparse.Namespace) -> int:
    for key, f in formats.available_formats().items():
        print(f"{key:7s} {f.label}  [.{f.ext}]")
        for i, q in enumerate(f.qualities):
            mark = "*" if i == f.default_quality else " "
            print(f"   {mark}{i}: {q.label}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="audiomix", description="Сведение голоса и фоновой музыки")
    sub = ap.add_subparsers(dest="cmd")

    m = sub.add_parser("mix", help="быстро свести голос и музыку")
    m.add_argument("--voice", action="append", default=[],
                   help="файл голоса (можно несколько — прозвучат подряд)")
    m.add_argument("--music", action="append", default=[],
                   help="файл музыки (можно несколько — прозвучат подряд по кругу)")
    m.add_argument("--voice-volume", type=float, default=0.0, help="громкость голоса, дБ")
    m.add_argument("--music-volume", type=float, default=-14.0, help="громкость музыки, дБ")
    m.add_argument("--voice-offset", type=parse_time, default=0.0,
                   help="задержка начала голоса (музыкальное вступление), с или м:сс")
    m.add_argument("--music-start", type=parse_time, default=0.0,
                   help="с какого места музыкального файла начинать")
    m.add_argument("--fade-in", type=float, default=1.5, help="нарастание музыки, с")
    m.add_argument("--fade-out", type=float, default=3.0, help="затухание музыки, с")
    m.add_argument("--curve", default="qsin", help="кривая: tri, qsin, hsin, log, exp")
    m.add_argument("--no-loop", action="store_true",
                   help="не повторять музыку (по умолчанию она повторяется до конца голоса)")
    m.add_argument("--crossfade", type=float, default=2.0,
                   help="плавный переход между файлами музыки, с")
    m.add_argument("--voice-gap", type=float, default=0.0,
                   help="пауза между файлами голоса, с")
    m.add_argument("--tail", type=float, default=2.0, help="сколько секунд музыки после голоса")
    m.add_argument("--length", type=parse_time, help="задать длину итогового файла вручную")
    m.add_argument("--duck", action="store_true", help="автоприглушение музыки под голосом")
    m.add_argument("--duck-strength", default="medium", choices=list(DUCK_PRESETS))
    m.add_argument("--lufs", type=float, help="нормализовать громкость, например -16")
    m.add_argument("--master-fade-out", type=float, default=0.0)
    _add_export_args(m)
    m.set_defaults(func=cmd_mix)

    r = sub.add_parser("render", help="экспорт сохранённого проекта (.amix)")
    r.add_argument("project")
    _add_export_args(r)
    r.set_defaults(func=cmd_render)

    lf = sub.add_parser("list-formats", help="доступные форматы и качество")
    lf.set_defaults(func=cmd_list)

    a = ap.parse_args(argv)
    if not a.cmd:
        ap.print_help()
        return 1
    try:
        return a.func(a)
    except (render.RenderError, ffmpeg_tools.FFmpegNotFound, RuntimeError, OSError) as e:
        sys.stderr.write(f"\nОшибка: {e}\n")
        return 1
