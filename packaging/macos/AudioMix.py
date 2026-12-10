"""Точка входа приложения AudioMix.app (собирается PyInstaller'ом на macOS)."""

import os
import sys


def selftest() -> int:
    """Проверка собранного приложения: встроенный ffmpeg и экспорт во все форматы."""
    import subprocess
    import tempfile

    from audiomix import ffmpeg_tools, formats, render
    from audiomix.model import ROLE_VOICE, Project, Track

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
    p = Project(tracks=[Track(path=src, role=ROLE_VOICE,
                              duration=ffmpeg_tools.probe(src)["duration"], fade_out=1)],
                tail=0.5, normalize=True)
    for key, f in fmts.items():
        out = os.path.join(tmp, "out." + f.ext)
        render.export(p, out, f, f.default_quality)
        print(f"{key}: {os.path.getsize(out)} байт, {ffmpeg_tools.probe(out)['duration']:.2f} с")
    import audiomix.server as server
    assert os.path.isfile(os.path.join(server.WEB_DIR, "index.html")), "нет интерфейса"
    import webview  # noqa: F401  # отдельное окно должно быть в сборке
    print("SELFTEST OK")
    return 0


def main() -> int:
    if "--selftest" in sys.argv:
        return selftest()
    from audiomix.server import serve
    return serve(window=True, open_browser=True)


if __name__ == "__main__":
    sys.exit(main())
