"""Тесты движка: проверяют реальный звук, полученный через ffmpeg.

Запуск:  python -m unittest discover -s tests -v
"""

import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
import wave
from array import array

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from audiomix import ffmpeg_tools, formats, render  # noqa: E402
from audiomix.model import (LENGTH_LONGEST, LENGTH_MANUAL, ROLE_MUSIC, ROLE_VOICE,  # noqa: E402
                            Clip, Project, Track, format_time, parse_time)

HAVE_FFMPEG = ffmpeg_tools.has_tool("ffmpeg") and ffmpeg_tools.has_tool("ffprobe")


def gen(path, expr, dur, channels=1):
    if channels == 2:
        expr = f"{expr}|{expr}"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"aevalsrc={expr}:d={dur}:s=48000", path], check=True)


def read_wav(path):
    with wave.open(path) as w:
        assert w.getsampwidth() == 2
        ch, rate = w.getnchannels(), w.getframerate()
        data = array("h")
        data.frombytes(w.readframes(w.getnframes()))
    mono = [data[i] / 32768 for i in range(0, len(data), ch)]
    return mono, rate


def rms(samples, rate, t0, t1):
    seg = samples[int(t0 * rate):int(t1 * rate)]
    return math.sqrt(sum(x * x for x in seg) / max(1, len(seg)))


def db(x):
    return 20 * math.log10(max(x, 1e-9))


@unittest.skipUnless(HAVE_FFMPEG, "нужен ffmpeg")
class EngineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="audiomix_test_")
        cls.voice = os.path.join(cls.tmp, "voice.wav")
        cls.music = os.path.join(cls.tmp, "music.wav")
        gen(cls.voice, "0.5*sin(2*PI*1000*t)", 4)            # «голос»: 4 с, тон 1 кГц
        gen(cls.music, "0.5*sin(2*PI*200*t)", 3, channels=2)  # «музыка»: 3 с
        cls.wav = formats.available_formats()["wav"]

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def track(self, path, role, **kw):
        return Track.from_file(path, ffmpeg_tools.probe(path)["duration"], role=role, **kw)

    def clip(self, path, **kw):
        return Clip(path=path, duration=ffmpeg_tools.probe(path)["duration"], **kw)

    def render(self, p, name="out.wav"):
        out = os.path.join(self.tmp, name)
        render.export(p, out, self.wav, 0, sample_rate=48000, channels=2)
        return read_wav(out)

    def test_volume_db(self):
        p = Project(tracks=[self.track(self.voice, ROLE_VOICE, volume_db=-6)], tail=0,
                    limiter=False)
        s, r = self.render(p)
        level = db(rms(s, r, 1, 3))
        expected = db(0.5 / math.sqrt(2)) - 6
        self.assertAlmostEqual(level, expected, delta=0.3)

    def test_voice_length_tail_and_offset(self):
        p = Project(tracks=[self.track(self.voice, ROLE_VOICE, offset=1.5),
                            self.track(self.music, ROLE_MUSIC, loop=True)],
                    tail=2.0, limiter=False)
        self.assertAlmostEqual(p.mix_length(), 7.5)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 7.5, delta=0.01)
        # до старта голоса — только музыка (200 Гц), голос не звучит
        self.assertLess(abs(db(rms(s, r, 0.5, 1.4)) - db(0.5 / math.sqrt(2))), 1.0)

    def test_fade_in_out_and_cut_by_mix_end(self):
        # музыка 3 с, но микс задан 2 с: fade out должен стоять у конца микса
        m = self.track(self.music, ROLE_MUSIC, fade_in=0.5, fade_out=0.5, fade_curve="tri")
        p = Project(tracks=[m], length_mode=LENGTH_MANUAL, manual_length=2.0, limiter=False)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 2.0, delta=0.01)
        full = rms(s, r, 0.8, 1.2)
        self.assertLess(rms(s, r, 0.0, 0.05), full * 0.15)     # начало — почти тишина
        self.assertLess(rms(s, r, 1.95, 2.0), full * 0.15)     # конец — затухло
        self.assertGreater(rms(s, r, 0.8, 1.2), 0.3)

    def test_trim(self):
        v = self.track(self.voice, ROLE_VOICE, trim_start=1.0, trim_end=2.5)
        p = Project(tracks=[v], length_mode=LENGTH_LONGEST, limiter=False)
        self.assertAlmostEqual(p.mix_length(), 1.5)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 1.5, delta=0.01)

    def test_loop_fills_mix(self):
        m = self.track(self.music, ROLE_MUSIC, loop=True)
        p = Project(tracks=[m], length_mode=LENGTH_MANUAL, manual_length=8.0, limiter=False)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 8.0, delta=0.01)
        self.assertGreater(rms(s, r, 6.5, 7.5), 0.3)  # после 3 с музыка продолжается

    def test_ducking_lowers_music(self):
        def music_level(ducking):
            v = self.track(self.voice, ROLE_VOICE, offset=2.0)
            m = self.track(self.music, ROLE_MUSIC, loop=True)
            p = Project(tracks=[v, m], tail=0, ducking=ducking, duck_preset="strong",
                        limiter=False)
            out = os.path.join(self.tmp, f"duck{int(ducking)}.wav")
            render.export(p, out, self.wav, 0)
            # измеряем только музыку (200 Гц), убрав голос фильтром
            res = subprocess.run(["ffmpeg", "-hide_banner", "-i", out, "-af",
                                  "lowpass=f=400,lowpass=f=400,atrim=start=3:end=5,volumedetect",
                                  "-f", "null", "-"], capture_output=True, text=True)
            line = [x for x in res.stderr.splitlines() if "mean_volume" in x][0]
            return float(line.split(":")[1].split()[0])

        self.assertLess(music_level(True), music_level(False) - 6)

    def test_clips_in_sequence(self):
        # голос: два файла подряд с паузой 1 с между ними
        t = Track(clips=[self.clip(self.voice), self.clip(self.voice, gap=1.0)], role=ROLE_VOICE)
        p = Project(tracks=[t], tail=0, limiter=False)
        self.assertAlmostEqual(p.mix_length(), 9.0)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 9.0, delta=0.02)
        self.assertLess(rms(s, r, 4.2, 4.8), 0.01)     # пауза
        self.assertGreater(rms(s, r, 6.0, 7.0), 0.3)   # второй файл звучит

    def test_clips_crossfade(self):
        t = Track(clips=[self.clip(self.music), self.clip(self.music)], crossfade=1.0,
                  role=ROLE_MUSIC)
        self.assertAlmostEqual(t.segment_length, 5.0)
        p = Project(tracks=[t], length_mode=LENGTH_LONGEST, limiter=False)
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 5.0, delta=0.02)

    def test_music_loops_until_voice_ends_without_gaps(self):
        v = self.track(self.voice, ROLE_VOICE)
        v2 = Track(clips=[self.clip(self.voice), self.clip(self.voice)], role=ROLE_VOICE)
        m = self.track(self.music, ROLE_MUSIC, loop=True, loop_crossfade=0.5)
        p = Project(tracks=[v2, m], tail=1.0, limiter=False)
        self.assertAlmostEqual(p.mix_length(), 9.0)
        # только музыка: голос выключен, длину микса задаём такой же
        v2.muted = True
        p.length_mode, p.manual_length = LENGTH_MANUAL, 9.0
        s, r = self.render(p)
        self.assertAlmostEqual(len(s) / r, 9.0, delta=0.02)
        win = [rms(s, r, k / 20, (k + 1) / 20) for k in range(0, 180)]
        self.assertGreater(min(win), 0.25, "провал громкости на стыке повторов")
        del v

    def test_long_loop_reads_from_disk_same_result(self):
        """Длинная музыка повторяется перечитыванием файла — звук тот же, что и через aloop."""
        m = Track(clips=[self.clip(self.music), self.clip(self.music, trim_start=0.5)],
                  role=ROLE_MUSIC, loop=True, loop_crossfade=0.4, crossfade=0.6, volume_db=-3)
        for seam in (0.4, 0.0):
            m.loop_crossfade = seam
            p = Project(tracks=[m], length_mode=LENGTH_MANUAL, manual_length=13.0, limiter=False)
            a, r = self.render(p, "loop_mem.wav")
            old = render.LOOP_BUFFER_MAX
            render.LOOP_BUFFER_MAX = 0
            try:
                g = render.build_graph(p)
                self.assertIn("concat", g.filter)
                self.assertNotIn("aloop", g.filter)
                b, _ = self.render(p, "loop_disk.wav")
            finally:
                render.LOOP_BUFFER_MAX = old
            self.assertEqual(len(a), len(b))
            self.assertLess(max(abs(x - y) for x, y in zip(a, b)), 1e-3, f"шов {seam}")
            self.assertAlmostEqual(len(b) / r, 13.0, delta=0.02)

    def test_all_formats_encode(self):
        p = Project(tracks=[self.track(self.voice, ROLE_VOICE)], tail=0.5)
        for key, f in formats.available_formats().items():
            for q in range(len(f.qualities)):
                out = os.path.join(self.tmp, f"fmt_{key}_{q}.{f.ext}")
                render.export(p, out, f, q, sample_rate=f.sample_rates[0],
                              metadata={"title": "Тест", "artist": "AudioMix"})
                info = ffmpeg_tools.probe(out)
                self.assertAlmostEqual(info["duration"], 4.5, delta=0.1, msg=out)

    def test_normalize_two_pass(self):
        v = self.track(self.voice, ROLE_VOICE, volume_db=-20)
        p = Project(tracks=[v], tail=0, normalize=True, target_lufs=-16)
        out = os.path.join(self.tmp, "norm.wav")
        render.export(p, out, self.wav, 0)
        res = subprocess.run(["ffmpeg", "-v", "info", "-i", out, "-af", "ebur128", "-f", "null",
                              "-"], capture_output=True, text=True)
        tail = res.stderr[res.stderr.rfind("Summary"):]
        lufs = float(tail.split("I:")[1].split("LUFS")[0])
        self.assertAlmostEqual(lufs, -16, delta=1.0)

    def test_cancel(self):
        p = Project(tracks=[self.track(self.music, ROLE_MUSIC, loop=True)],
                    length_mode=LENGTH_MANUAL, manual_length=3600)
        ev = threading.Event()
        ev.set()
        with self.assertRaises(render.Cancelled):
            render.export(p, os.path.join(self.tmp, "c.flac"), formats.available_formats()["flac"],
                          0, cancel=ev)

    # некоторые сборки ffmpeg сообщают об ошибке в самом конце, когда микс уже записан
    def test_error_after_complete_mix_is_tolerated(self):
        real = render._run_pipeline

        def flaky(*a, **kw):   # сведение «упало» в самом конце, но всё уже передано
            real(*a, **kw)
            return 234, "Error while filtering: Invalid argument"

        p = Project(tracks=[self.track(self.voice, ROLE_VOICE)], tail=1)
        render._run_pipeline = flaky
        try:
            s, r = self.render(p)
        finally:
            render._run_pipeline = real
        self.assertAlmostEqual(len(s) / r, 5.0, delta=0.02)

    def test_real_error_is_reported(self):
        real = render._run_pipeline

        def broken(mix_cmd, *a, **kw):   # сведение оборвалось на 1-й секунде
            real(mix_cmd[:-1] + ["-t", "1", mix_cmd[-1]], *a, **kw)
            return 234, "Error while filtering: Invalid argument"

        p = Project(tracks=[self.track(self.voice, ROLE_VOICE)], tail=1)
        out = os.path.join(self.tmp, "broken.wav")
        render._run_pipeline = broken
        try:
            with self.assertRaises(render.FFmpegFailed):
                render.export(p, out, self.wav, 0)
        finally:
            render._run_pipeline = real
        self.assertFalse(os.path.exists(out))
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "AudioMix — журнал ошибки.txt")))

    def test_encoder_error_is_reported(self):
        p = Project(tracks=[self.track(self.voice, ROLE_VOICE)], tail=1)
        bad = formats.Format("bad", "bad", "wav", "no_such_encoder", [formats.Quality("x", [])])
        with self.assertRaises(render.FFmpegFailed):
            render.export(p, os.path.join(self.tmp, "bad.wav"), bad, 0)


class ModelTest(unittest.TestCase):
    def test_time_parse_format(self):
        self.assertEqual(parse_time("1:23.5"), 83.5)
        self.assertEqual(parse_time("83,5"), 83.5)
        self.assertEqual(parse_time("1:00:00"), 3600)
        self.assertEqual(format_time(83.5), "1:23.50")
        with self.assertRaises(ValueError):
            parse_time("abc")

    def test_project_roundtrip(self):
        p = Project(tracks=[Track.from_file("/x/голос.wav", 10, role=ROLE_VOICE,
                                            trim_end=8.0)], ducking=True)
        q = Project.from_dict(json.loads(json.dumps(p.to_dict())))
        self.assertEqual(q.tracks[0].clips[0].trim_end, 8.0)
        self.assertTrue(q.ducking)
        self.assertAlmostEqual(q.mix_length(), 10.0)


@unittest.skipUnless(HAVE_FFMPEG, "нужен ффмпег")
class ServerTest(unittest.TestCase):
    def test_api(self):
        from audiomix import server
        tmp = tempfile.mkdtemp(prefix="audiomix_srv_")
        os.environ["AUDIOMIX_HOME"] = tmp
        try:
            srv, st = server.make_server(0, "tok")
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            with self.assertRaises(urllib.error.HTTPError):
                urllib.request.urlopen(base + "/api/info")  # без токена — 403
            info = json.load(urllib.request.urlopen(base + "/api/info?t=tok"))
            self.assertTrue(info["ffmpeg"])
            src = os.path.join(tmp, "v.wav")
            gen(src, "0.3*sin(2*PI*500*t)", 2)
            with open(src, "rb") as f:
                req = urllib.request.Request(base + "/api/upload", f.read(), {
                    "X-Token": "tok", "X-File-Name": "%D0%B3%D0%BE%D0%BB%D0%BE%D1%81.wav"})
            up = json.load(urllib.request.urlopen(req))
            self.assertTrue(up["name"].endswith(".wav"))
            # путь вне рабочей папки отклоняется
            bad = {"project": {"tracks": [{"path": src, "duration": 2}]}, "format": "mp3"}
            req = urllib.request.Request(base + "/api/export", json.dumps(bad).encode(),
                                         {"X-Token": "tok"})
            with self.assertRaises(urllib.error.HTTPError):
                urllib.request.urlopen(req)

            # пакетная обработка: две записи голоса + музыка по кругу
            def upload(path, name):
                with open(path, "rb") as f:
                    r = urllib.request.Request(base + "/api/upload", f.read(),
                                               {"X-Token": "tok", "X-File-Name": name})
                return json.load(urllib.request.urlopen(r))

            def post(path, body):
                r = urllib.request.Request(base + path, json.dumps(body).encode(), {"X-Token": "tok"})
                return json.load(urllib.request.urlopen(r))

            src2 = os.path.join(tmp, "v2.wav")
            gen(src2, "0.3*sin(2*PI*700*t)", 3)
            mus = os.path.join(tmp, "m.wav")
            gen(mus, "0.3*sin(2*PI*300*t)", 1.2, channels=2)
            v2 = upload(src2, "voice2.wav")
            m = upload(mus, "music.wav")
            tmpl = {"tracks": [], "tail": 1, "ducking": True}
            with self.assertRaises(urllib.error.HTTPError):   # нет музыки
                post("/api/batch", {"project": tmpl, "voices": [up], "format": "mp3"})
            r = post("/api/batch", {"project": tmpl, "voices": [up, v2], "music": [m],
                                    "format": "mp3", "quality": 4, "rate": 44100, "channels": 1})
            for _ in range(200):
                st = json.load(urllib.request.urlopen(f"{base}/api/batch/{r['id']}?t=tok"))
                if st["done"]:
                    break
                threading.Event().wait(0.1)
            self.assertEqual([i["state"] for i in st["items"]], ["ok", "ok"], st)
            durs = [ffmpeg_tools.probe(i["path"])["duration"] for i in st["items"]]
            self.assertAlmostEqual(durs[0], 3.0, delta=0.1)
            self.assertAlmostEqual(durs[1], 4.0, delta=0.1)
            self.assertTrue(st["items"][1]["path"].endswith("voice2_mix.mp3"))
            srv.shutdown()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
