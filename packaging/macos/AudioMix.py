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
    if "--quick" not in sys.argv and not long_test(ff, tmp, fmts):
        return 1
    import audiomix.server as server
    assert os.path.isfile(os.path.join(server.WEB_DIR, "index.html")), "нет интерфейса"
    import webview  # noqa: F401  # отдельное окно должно быть в сборке
    print("SELFTEST OK")
    return 0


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
    p = Project(tracks=[voice, music], tail=2, ducking=True)
    want = p.mix_length()
    ok = True
    for key, q, rate, ch, norm in (("mp3", 4, 44100, 1, False), ("aac", 1, 48000, 2, True)):
        p.normalize = norm
        out = os.path.join(tmp, "long." + fmts[key].ext)
        t0 = time.time()
        try:
            render.export(p, out, fmts[key], q, sample_rate=rate, channels=ch)
        except Exception as e:  # noqa: BLE001
            print(f"ДОЛГИЙ МИКС {key}: ОШИБКА\n{e}")
            ok = False
            continue
        got = ffmpeg_tools.probe(out)["duration"]
        print(f"долгий микс {key}: {got:.2f} с (нужно {want:.2f}), {time.time() - t0:.0f} с")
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
