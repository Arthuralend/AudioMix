"""Точка входа приложения AudioMix.app (собирается PyInstaller'ом на macOS)."""

import os
import sys


def selftest() -> int:
    """Проверка собранного приложения: встроенный ffmpeg и экспорт во все форматы."""
    import subprocess
    import tempfile

    from audiomix import ffmpeg_tools, formats, render
    from audiomix.model import ROLE_VOICE, Clip, Project, Track

    ff = ffmpeg_tools.tool("ffmpeg")
    print("ffmpeg:", ff)
    print("ffprobe:", ffmpeg_tools.tool("ffprobe"))
    fmts = formats.available_formats()
    print("форматы:", ", ".join(fmts))
    for need in ("mp3", "aac", "opus", "ogg", "flac", "alac", "wav"):
        if need not in fmts:
            print("НЕТ ФОРМАТА:", need)
            return 1
    tmp = tempfile.mkdtemp()
    src = os.path.join(tmp, "tone.wav")
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=3", src], check=True)
    dur = ffmpeg_tools.probe(src)["duration"]
    voice = Track.from_file(src, dur, role=ROLE_VOICE, fade_out=1)
    music = Track.from_file(src, dur, loop=True, volume_db=-12)
    music.clips.append(Clip(path=src, duration=dur))
    music.crossfade = 0.5
    p = Project(tracks=[voice, music], tail=4, normalize=True, ducking=True)
    for key, f in fmts.items():
        out = os.path.join(tmp, "out." + f.ext)
        render.export(p, out, f, f.default_quality)
        dur_out = ffmpeg_tools.probe(out)["duration"]
        print(f"{key}: {os.path.getsize(out)} байт, {dur_out:.2f} с")
        if abs(dur_out - 7.0) > 0.1:
            print("НЕВЕРНАЯ ДЛИНА")
            return 1
    if not matrix_test(ff, tmp, fmts):
        return 1
    if "--quick" not in sys.argv and not long_test(ff, tmp, fmts):
        return 1
    import audiomix.server as server
    assert os.path.isfile(os.path.join(server.WEB_DIR, "index.html")), "нет интерфейса"
    import webview  # noqa: F401  # отдельное окно должно быть в сборке
    print("SELFTEST OK")
    return 0


def matrix_test(ff, tmp, fmts) -> bool:
    """Много разных проектов: каждая настройка — отдельно, чтобы видеть, что именно ломается."""
    import subprocess

    from audiomix import ffmpeg_tools, render
    from audiomix.model import ROLE_VOICE, Clip, Project, Track

    def mk(name, expr, dur, ch):
        path = os.path.join(tmp, name)
        subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"aevalsrc={expr}:s=44100:d={dur}", "-ac", str(ch),
                        "-c:a", "libmp3lame", "-b:a", "128k", path], check=True)
        return Clip(path, name, ffmpeg_tools.probe(path)["duration"])

    speech = "0.4*sin(2*PI*220*t)*gt(sin(2*PI*0.7*t)\\,0)"
    v = mk("mv.mp3", speech, 60, 1)
    v2 = mk("mv2.mp3", speech, 20, 1)
    m_long = mk("ml.mp3", "0.3*sin(2*PI*330*t)", 95, 2)
    m_short = mk("ms.mp3", "0.3*sin(2*PI*392*t)", 17.3, 2)
    m_mono = mk("mm.mp3", "0.3*sin(2*PI*262*t)", 23.1, 1)

    def C(c, **kw):
        return Clip(c.path, c.name, c.duration, **kw)

    def voice(**kw):
        return Track(clips=kw.pop("clips", None) or [C(v)], role=ROLE_VOICE, **kw)

    def music(clips, **kw):
        base = dict(volume_db=-14, fade_in=1.5, fade_out=3, loop=True, crossfade=2.0)
        base.update(kw)
        return Track(clips=clips, **base)

    cases = {
        "музыка длиннее голоса, без повтора": [voice(), music([C(m_long)], loop=False)],
        "музыка длиннее голоса, повтор вкл.": [voice(), music([C(m_long)])],
        "короткая музыка по кругу": [voice(), music([C(m_short)])],
        "моно музыка по кругу": [voice(), music([C(m_mono)])],
        "повтор без стыка": [voice(), music([C(m_short)], loop_crossfade=0)],
        "музыка кончается раньше, без повтора": [voice(), music([C(m_short)], loop=False)],
        "три файла музыки с переходом": [voice(), music([C(m_short), C(m_mono), C(m_short)])],
        "обрезка и сдвиг голоса": [voice(offset=3, fade_in=0.5, clips=[C(v, trim_start=2.5, trim_end=50)]),
                                   music([C(m_long, trim_start=4)], loop=False)],
        "голос из двух файлов с паузой": [voice(clips=[C(v), C(v2, gap=1.5)]), music([C(m_short)])],
        "только голос": [voice()],
        "только музыка": [music([C(m_long)], loop=False)],
    }
    variants = {
        "": {},
        "общие фейды": dict(master_fade_in=2, master_fade_out=4, master_volume_db=-2),
        "без приглушения и лимитера": dict(ducking=False, limiter=False),
        "нормализация": dict(normalize=True),
        "по самой длинной": dict(length_mode="longest"),
    }
    ok = True
    n = 0
    for cname, tracks in cases.items():
        for vname, extra in variants.items():
            if vname and cname not in ("музыка длиннее голоса, без повтора", "короткая музыка по кругу",
                                       "обрезка и сдвиг голоса"):
                continue
            kw = dict(tail=2, ducking=True)
            kw.update(extra)
            p = Project(tracks=tracks, **kw)
            name = cname + (f" + {vname}" if vname else "")
            for key, q, rate, ch in (("mp3", 4, 44100, 1), ("wav", 0, 48000, 2)):
                n += 1
                out = os.path.join(tmp, f"m{n}.{fmts[key].ext}")
                try:
                    render.export(p, out, fmts[key], q, sample_rate=rate, channels=ch)
                    got = ffmpeg_tools.probe(out)["duration"]
                    bad = abs(got - p.mix_length()) > 0.1
                    print(f"{'НЕВЕРНАЯ ДЛИНА' if bad else 'ok'}: {name} [{key}] {got:.2f}/{p.mix_length():.2f}")
                    ok = ok and not bad
                except Exception as e:  # noqa: BLE001
                    ok = False
                    print(f"ОШИБКА: {name} [{key}]\n{e}")
                    print("ГРАФ:\n" + render.build_graph(p).filter)
    return ok


def long_test(ff, tmp, fmts) -> bool:
    """Долгий микс (как у пользователей): голос ~52 мин моно mp3 44,1 кГц из двух файлов,
    музыка из двух mp3 по кругу, приглушение; экспорт mp3 моно 44,1 кГц и AAC с нормализацией."""
    import subprocess
    import time

    from audiomix import ffmpeg_tools, render
    from audiomix.model import ROLE_VOICE, Clip, Project, Track

    def mk(name, expr, dur, ch, rate):
        path = os.path.join(tmp, name)
        subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"aevalsrc={expr}:s={rate}:d={dur}", "-ac", str(ch),
                        "-c:a", "libmp3lame", "-b:a", "128k", path], check=True)
        return path, ffmpeg_tools.probe(path)["duration"]

    speech = "0.4*sin(2*PI*220*t)*gt(sin(2*PI*0.7*t)\\,0)"
    v1, d1 = mk("voice1.mp3", speech, 1900, 1, 44100)
    v2, d2 = mk("voice2.mp3", speech, 1246, 1, 44100)
    m1, e1 = mk("music1.mp3", "0.3*sin(2*PI*330*t)", 151.3, 2, 44100)
    m2, e2 = mk("music2.mp3", "0.3*sin(2*PI*392*t)", 97.7, 2, 44100)
    voice = Track(clips=[Clip(v1, "v1", d1), Clip(v2, "v2", d2)], role=ROLE_VOICE, fade_out=1)
    music = Track(clips=[Clip(m1, "m1", e1), Clip(m2, "m2", e2)], volume_db=-14, fade_in=1.5,
                  fade_out=3, loop=True, crossfade=2.0)
    m3, e3 = mk("music_long.mp3", "0.3*sin(2*PI*330*t)", 48 * 60, 2, 48000)
    big = Track(clips=[Clip(m3, "m3", e3)], volume_db=-14, fade_in=1.5, fade_out=3, loop=True)
    ok = True
    for key, q, rate, ch, norm, bg in (("mp3", 4, 44100, 1, False, music),
                                       ("aac", 1, 48000, 2, True, music),
                                       ("mp3", 4, 44100, 1, False, big)):
        p = Project(tracks=[voice, bg], tail=2, ducking=True, normalize=norm)
        want = p.mix_length()
        out = os.path.join(tmp, "long." + fmts[key].ext)
        t0 = time.time()
        try:
            render.export(p, out, fmts[key], q, sample_rate=rate, channels=ch)
        except Exception as e:  # noqa: BLE001
            print(f"ДОЛГИЙ МИКС {key}: ОШИБКА\n{e}")
            ok = False
            continue
        got = ffmpeg_tools.probe(out)["duration"]
        print(f"долгий микс {key}{' (музыка 48 мин по кругу)' if bg is big else ''}: {got:.2f} с (нужно {want:.2f}), {time.time() - t0:.0f} с")
        if abs(got - want) > 0.2:
            print("НЕВЕРНАЯ ДЛИНА")
            ok = False
    return ok


def main() -> int:
    if "--selftest" in sys.argv:
        return selftest()
    from audiomix.server import serve
    return serve(window=True, open_browser=True)


if __name__ == "__main__":
    sys.exit(main())
