"""Построение графа фильтров ffmpeg, экспорт и предпрослушивание."""

from __future__ import annotations

import functools
import json
import math
import os
import re
import subprocess
import threading
from dataclasses import dataclass
from typing import Callable, List, Optional, Tuple

from . import ffmpeg_tools
from .formats import Format
from .model import DUCK_PRESETS, ROLE_VOICE, Project, Track

INTERNAL_RATE = 48000


def _smp(sec: float) -> int:
    """Секунды -> число отсчётов на внутренней частоте."""
    return max(0, int(round(sec * INTERNAL_RATE)))


def _f(x: float) -> str:
    return f"{x:.6f}".rstrip("0").rstrip(".") or "0"


class RenderError(RuntimeError):
    pass


class Cancelled(RenderError):
    pass


class FFmpegFailed(RenderError):
    """ffmpeg завершился с ошибкой; stderr — полный текст его сообщений."""

    def __init__(self, msg: str, stderr: str = ""):
        super().__init__(msg)
        self.stderr = stderr


@dataclass
class Graph:
    inputs: List[List[str]]   # аргументы ffmpeg для каждого входа
    filter: str
    out_label: str
    length: float


@functools.lru_cache(maxsize=256)
def _channels_cached(path: str, mtime: float) -> int:
    try:
        return ffmpeg_tools.probe(path)["channels"]
    except Exception:  # noqa: BLE001
        return 0


def _channels(path: str) -> int:
    try:
        return _channels_cached(path, os.path.getmtime(path))
    except OSError:
        return 0


# Повтор по кругу через aloop держит всю цепочку в памяти; на длинной музыке
# (≈ час) ffmpeg не может вырастить буфер и падает с «Invalid argument».
# Поэтому aloop — только для коротких цепочек, длинные перечитываются с диска.
LOOP_BUFFER_MAX = 8 * 60 * INTERNAL_RATE


def _seq_chain(prefix: str, need, n_total: int, inputs: List[List[str]],
               chains: List[str]) -> str:
    """Цепочка фрагментов подряд длиной ровно n_total отсчётов. Возвращает метку."""
    labels: List[str] = []
    for j, (c, start, seg, xf) in enumerate(need):
        k = len(inputs)
        inputs.append(["-vn", "-i", c.path])
        n = _smp(seg)
        parts = []
        if _channels(c.path) == 1:
            # моно -> одинаково в оба канала (без штатного ослабления на 3 дБ)
            parts.append("pan=stereo|c0=c0|c1=c0")
        parts += [
            f"aformat=sample_fmts=fltp:sample_rates={INTERNAL_RATE}:channel_layouts=stereo",
            f"atrim=start_sample={_smp(c.trim_start)}:end_sample={_smp(c.trim_start) + n}",
            "asetpts=PTS-STARTPTS",
            # недостающее (длительность mp3 по заголовку бывает неточной) — тишиной
            f"apad=whole_len={n}", f"atrim=end_sample={n}",
        ]
        if abs(c.gain_db) > 1e-6:
            parts.append(f"volume={_f(c.gain_db)}dB")
        xf_out = need[j + 1][3] if j + 1 < len(need) else 0.0
        if xf > 0.005:
            parts.append(f"afade=t=in:ss=0:ns={_smp(xf)}:curve=qsin")
        if xf_out > 0.005:
            parts.append(f"afade=t=out:ss={n - _smp(xf_out)}:ns={_smp(xf_out)}:curve=qsin")
        if j > 0 and _smp(start) > 0:
            parts.append(f"adelay=delays={_smp(start)}S:all=1")
        lab = f"{prefix}c{j}"
        chains.append(f"[{k}:a]" + ",".join(parts) + f"[{lab}]")
        labels.append(f"[{lab}]")
    out = f"{prefix}q"
    if len(labels) == 1:
        chains.append(f"{labels[0]}apad=whole_len={n_total},atrim=end_sample={n_total}[{out}]")
    else:
        chains.append("".join(labels) + f"amix=inputs={len(labels)}:duration=longest:"
                      f"dropout_transition=0:normalize=0,apad=whole_len={n_total},"
                      f"atrim=end_sample={n_total}[{out}]")
    return out


def _track_chains(ti: int, t: Track, mix_end: float,
                  inputs: List[List[str]]) -> Optional[Tuple[List[str], str]]:
    """Фильтры одной дорожки: фрагменты подряд -> повтор -> громкость, фейды, сдвиг."""
    length = t.play_length(mix_end)
    if length <= 0.0005:
        return None
    lay = t.layout()
    if not lay:
        return None
    chains: List[str] = []
    seq = t.segment_length
    n_seq, n_len = _smp(seq), _smp(length)
    looping = t.loop and length > seq + 1e-3
    if not looping:
        need = [x for x in lay if x[1] < length - 1e-4] or lay[:1]
        cur = _seq_chain(f"t{ti}", need, min(n_seq, n_len), inputs, chains)
    else:
        x = t.loop_seam()
        nx = _smp(x) if x >= 0.02 else 0
        body = n_seq - nx            # повторяемая часть: [x, seq) + плавный стык с [0, x)
        reps = int(math.ceil((n_len - nx) / body))
        L = f"t{ti}l"
        head_need = [e for e in lay if _smp(e[1]) < nx] or lay[:1]

        def unit(tag: str, src: str, head: str) -> List[str]:
            """Одно повторение: [x, seq) цепочки src, конец которого перетекает в начало head."""
            return [
                f"[{src}]atrim=start_sample={nx},asetpts=PTS-STARTPTS,"
                f"afade=t=out:ss={body - nx}:ns={nx}:curve=qsin[{tag}m]",
                f"[{head}]afade=t=in:ss=0:ns={nx}:curve=qsin,"
                f"adelay=delays={body - nx}S:all=1[{tag}h]",
                f"[{tag}m][{tag}h]amix=inputs=2:duration=longest:dropout_transition=0:"
                f"normalize=0,atrim=end_sample={body}[{tag}]",
            ]

        if n_seq <= LOOP_BUFFER_MAX:
            cur = _seq_chain(f"t{ti}", lay, n_seq, inputs, chains)
            if nx:
                chains.append(f"[{cur}]asplit=3[{L}a][{L}b][{L}c]")
                chains.append(f"[{L}a]atrim=end_sample={nx}[{L}intro]")
                chains.append(f"[{L}c]atrim=end_sample={nx}[{L}hd]")
                chains += unit(f"{L}u", f"{L}b", f"{L}hd")
                chains.append(f"[{L}u]aloop=loop={reps}:size={body + INTERNAL_RATE},"
                              f"adelay=delays={nx}S:all=1[{L}r]")
                chains.append(f"[{L}intro][{L}r]amix=inputs=2:duration=longest:"
                              f"dropout_transition=0:normalize=0[{L}]")
            else:
                chains.append(f"[{cur}]aloop=loop={reps}:size={n_seq + INTERNAL_RATE}[{L}]")
        else:
            # длинная цепочка: каждое повторение читается с диска заново и идёт следом (concat)
            parts: List[str] = []
            if nx:
                intro = _seq_chain(f"t{ti}i", head_need, nx, inputs, chains)
                parts.append(intro)
            for r in range(reps):
                src = _seq_chain(f"t{ti}r{r}", lay, n_seq, inputs, chains)
                if nx:
                    hd = _seq_chain(f"t{ti}h{r}", head_need, nx, inputs, chains)
                    chains += unit(f"{L}u{r}", src, hd)
                    parts.append(f"{L}u{r}")
                else:
                    parts.append(src)
            chains.append("".join(f"[{q}]" for q in parts)
                          + f"concat=n={len(parts)}:v=0:a=1[{L}]")
        cur = L

    post = [f"atrim=end_sample={_smp(length)}", "asetpts=PTS-STARTPTS"]
    if abs(t.volume_db) > 1e-6:
        post.append(f"volume={_f(t.volume_db)}dB")
    fi, fo = t.effective_fades(mix_end)
    if fi > 0:
        post.append(f"afade=t=in:st=0:d={_f(fi)}:curve={t.fade_curve}")
    if fo > 0:
        post.append(f"afade=t=out:st={_f(length - fo)}:d={_f(fo)}:curve={t.fade_curve}")
    if t.offset > 0:
        post.append(f"adelay=delays={_smp(t.offset)}S:all=1")
    chains.append(f"[{cur}]" + ",".join(post) + f"[t{ti}]")
    return chains, f"t{ti}"


def _mix(labels: List[str], out: str, length: float) -> str:
    pad = f"apad=whole_len={_smp(length)},atrim=end_sample={_smp(length)}"
    if len(labels) == 1:
        return f"{labels[0]}{pad}[{out}]"
    return (f"{''.join(labels)}amix=inputs={len(labels)}:duration=longest:"
            f"dropout_transition=0:normalize=0,{pad}[{out}]")


def build_graph(project: Project, *, start: float = 0.0, master: bool = True,
                loudnorm: Optional[str] = None) -> Graph:
    """Строит filter_complex.

    loudnorm: готовая строка фильтра loudnorm (для 2-го прохода) или None,
    тогда при project.normalize используется однопроходный вариант.
    """
    length = project.mix_length()
    if length <= 0:
        raise RenderError("Нет звука для микширования: добавьте дорожки или включите их.")
    inputs: List[List[str]] = []
    chains: List[str] = []
    voices: List[str] = []
    musics: List[str] = []
    for ti, t in enumerate(project.tracks):
        if t.muted or t.segment_length <= 0:
            continue
        res = _track_chains(ti, t, length, inputs)
        if res is None:
            continue
        tchains, label = res
        chains += tchains
        (voices if t.role == ROLE_VOICE else musics).append(f"[{label}]")
    if not inputs:
        raise RenderError("Ни одна дорожка не попадает в микс (проверьте смещения и длину).")

    if project.ducking and voices and musics:
        _, thr, ratio = DUCK_PRESETS.get(project.duck_preset, DUCK_PRESETS["medium"])
        chains.append(_mix(voices, "vmix", length))
        chains.append("[vmix]asplit=2[vout][vsc]")
        chains.append(_mix(musics, "mmix", length))
        chains.append(f"[mmix][vsc]sidechaincompress=threshold={thr}:ratio={ratio}:"
                      f"attack=15:release=450:knee=4:makeup=1[mduck]")
        chains.append("[vout][mduck]amix=inputs=2:duration=longest:dropout_transition=0:"
                      f"normalize=0,atrim=end_sample={_smp(length)}[mix]")
    else:
        chains.append(_mix(voices + musics, "mix", length))

    post: List[str] = []
    if master:
        if abs(project.master_volume_db) > 1e-6:
            post.append(f"volume={_f(project.master_volume_db)}dB")
        mfi = min(project.master_fade_in, length)
        mfo = min(project.master_fade_out, length)
        if mfi > 0:
            post.append(f"afade=t=in:st=0:d={_f(mfi)}:curve=qsin")
        if mfo > 0:
            post.append(f"afade=t=out:st={_f(length - mfo)}:d={_f(mfo)}:curve=qsin")
        if loudnorm:
            post.append(loudnorm)
        elif project.normalize:
            post.append(f"loudnorm=I={_f(project.target_lufs)}:TP=-1.5:LRA=11")
        if loudnorm or project.normalize:
            post.append(f"aresample={INTERNAL_RATE}")
        if project.limiter:
            post.append("alimiter=limit=0.944:attack=5:release=50:level=0:latency=1")
    if start > 0:
        post += [f"atrim=start={_f(start)}", "asetpts=PTS-STARTPTS"]
    if post:
        chains.append("[mix]" + ",".join(post) + "[out]")
        out = "out"
    else:
        out = "mix"
    return Graph(inputs=inputs, filter=";\n".join(chains), out_label=out,
                 length=max(0.0, length - start))


def _input_args(g: Graph) -> List[str]:
    args: List[str] = []
    for inp in g.inputs:
        args += inp
    return args


def command(g: Graph, output_args: List[str]) -> List[str]:
    return ([ffmpeg_tools.tool("ffmpeg"), "-hide_banner", "-nostdin", "-y"]
            + _input_args(g)
            + ["-filter_complex", g.filter, "-map", f"[{g.out_label}]", "-vn"]
            + output_args)


ProgressCb = Callable[[float, str], None]  # (доля 0..1, текст этапа)


def _run_ffmpeg(cmd: List[str], total: float, progress: Optional[ProgressCb], stage: str,
                cancel: Optional[threading.Event], base: float = 0.0, span: float = 1.0
                ) -> str:
    cmd = cmd[:1] + ["-progress", "pipe:1", "-nostats"] + cmd[1:]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            **ffmpeg_tools.popen_kwargs())
    err_chunks: List[bytes] = []
    t_err = threading.Thread(target=lambda: err_chunks.append(proc.stderr.read()), daemon=True)
    t_err.start()
    assert proc.stdout is not None
    for raw in proc.stdout:
        if cancel is not None and cancel.is_set():
            proc.kill()
            proc.wait()
            t_err.join()
            proc.stdout.close()
            if proc.stderr is not None:
                proc.stderr.close()
            raise Cancelled("Отменено")
        line = raw.decode("utf-8", "replace").strip()
        if line.startswith("out_time_us=") and progress and total > 0:
            try:
                cur = int(line.split("=", 1)[1]) / 1e6
            except ValueError:
                continue
            progress(base + span * max(0.0, min(1.0, cur / total)), stage)
    proc.wait()
    t_err.join()
    proc.stdout.close()
    if proc.stderr is not None:
        proc.stderr.close()
    err = b"".join(err_chunks).decode("utf-8", "replace")
    if cancel is not None and cancel.is_set():
        raise Cancelled("Отменено")
    if proc.returncode != 0:
        raise _failed(proc.returncode, err)
    return err


def _failed(rc: int, err: str) -> FFmpegFailed:
    lines = err.strip().splitlines()
    # сообщения фильтров/кодеков (в квадратных скобках) — самое полезное для диагностики
    notes = [ln for ln in lines if ln.lstrip().startswith("[") and "@" in ln]
    tail = "\n".join((notes[-14:] or lines[-12:]))
    return FFmpegFailed(f"Ошибка ffmpeg (код {rc}):\n{tail}", err)


def _run_pipeline(mix_cmd: List[str], enc_cmd: List[str], total: float,
                  progress: Optional[ProgressCb], stage: str,
                  cancel: Optional[threading.Event], base: float = 0.0, span: float = 1.0
                  ) -> Tuple[int, str]:
    """Два ffmpeg одновременно: сведение -> (канал) -> кодирование. Каждый на своём ядре,
    без промежуточного файла. Возвращает (код выхода сведения, его сообщения);
    ошибка кодирования поднимается как FFmpegFailed."""
    kw = ffmpeg_tools.popen_kwargs()
    mix = subprocess.Popen(mix_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           stdin=subprocess.DEVNULL, **kw)
    enc_cmd = enc_cmd[:1] + ["-progress", "pipe:1", "-nostats"] + enc_cmd[1:]
    try:
        enc = subprocess.Popen(enc_cmd, stdin=mix.stdout, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, **kw)
    except Exception:
        mix.kill()
        mix.wait()
        raise
    assert mix.stdout is not None and enc.stdout is not None
    mix.stdout.close()   # теперь канал принадлежит кодировщику
    errs = {"mix": [], "enc": []}
    threads = [threading.Thread(target=lambda p=p, k=k: errs[k].append(p.stderr.read()), daemon=True)
               for p, k in ((mix, "mix"), (enc, "enc"))]
    for t in threads:
        t.start()

    def finish():
        for t in threads:
            t.join()
        for p in (mix, enc):
            for f in (p.stdout, p.stderr):
                if f is not None and not f.closed:
                    f.close()

    for raw in enc.stdout:
        if cancel is not None and cancel.is_set():
            for p in (mix, enc):
                p.kill()
            mix.wait()
            enc.wait()
            finish()
            raise Cancelled("Отменено")
        line = raw.decode("utf-8", "replace").strip()
        if line.startswith("out_time_us=") and progress and total > 0:
            try:
                cur = int(line.split("=", 1)[1]) / 1e6
            except ValueError:
                continue
            progress(base + span * max(0.0, min(1.0, cur / total)), stage)
    enc.wait()
    if enc.returncode != 0 and mix.poll() is None:
        mix.kill()
    mix.wait()
    finish()
    mix_err = b"".join(errs["mix"]).decode("utf-8", "replace")
    enc_err = b"".join(errs["enc"]).decode("utf-8", "replace")
    if cancel is not None and cancel.is_set():
        raise Cancelled("Отменено")
    if enc.returncode != 0:
        if mix.returncode not in (0, None) and mix.returncode != -9:
            raise _failed(mix.returncode, mix_err)   # кодировщик упал из-за сведения
        raise _failed(enc.returncode, enc_err)
    return mix.returncode, mix_err


def measure_loudness(project: Project, progress: Optional[ProgressCb] = None,
                     cancel: Optional[threading.Event] = None, span: float = 0.5) -> dict:
    """Первый проход loudnorm: измерение громкости."""
    g = build_graph(project)
    filt = g.filter.replace(
        f"loudnorm=I={_f(project.target_lufs)}:TP=-1.5:LRA=11",
        f"loudnorm=I={_f(project.target_lufs)}:TP=-1.5:LRA=11:print_format=json")
    g = Graph(g.inputs, filt, g.out_label, g.length)
    try:
        err = _run_ffmpeg(command(g, ["-f", "null", "-"]), g.length, progress,
                          "Анализ громкости…", cancel, 0.0, span)
    except FFmpegFailed as e:
        # некоторые сборки ffmpeg ругаются в самом конце потока, хотя всё уже измерено
        err = e.stderr
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", err, re.S)
    if not m:
        raise RenderError("Не удалось измерить громкость (loudnorm).")
    return json.loads(m.group(0))


def export(project: Project, out_path: str, fmt: Format, quality: int, *,
           sample_rate: int = 48000, channels: int = 2,
           metadata: Optional[dict] = None,
           progress: Optional[ProgressCb] = None,
           cancel: Optional[threading.Event] = None) -> None:
    """Экспорт: сведение и кодирование идут одновременно двумя процессами ffmpeg
    (на разных ядрах), звук передаётся между ними без потерь (32 бит float).

    Кодирование не зависит от сложного графа фильтров, а если ffmpeg сообщил об
    ошибке уже после того, как весь микс передан, результат всё равно сохраняется.
    """
    loud = None
    if project.normalize:
        m = measure_loudness(project, progress, cancel, 0.4)
        loud = (f"loudnorm=I={_f(project.target_lufs)}:TP=-1.5:LRA=11"
                f":measured_I={m['input_i']}:measured_TP={m['input_tp']}"
                f":measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}"
                f":offset={m['target_offset']}:linear=true")
        base = 0.4
    else:
        base = 0.0
    g = build_graph(project, loudnorm=loud)
    if sample_rate not in fmt.sample_rates:
        sample_rate = fmt.sample_rates[-1] if sample_rate > fmt.sample_rates[-1] else fmt.sample_rates[0]
    tmp = out_path + ".part." + fmt.ext
    mix_cmd = command(g, ["-c:a", "pcm_f32le", "-f", "nut", "pipe:1"])
    mix_cmd.insert(1, "-nostats")
    out_args = ["-ar", str(sample_rate), "-ac", str(channels)] + fmt.args(quality)
    for k, v in (metadata or {}).items():
        if v:
            out_args += ["-metadata", f"{k}={v}"]
    enc_cmd = [ffmpeg_tools.tool("ffmpeg"), "-hide_banner", "-nostdin", "-y",
               "-f", "nut", "-i", "pipe:0", "-map", "0:a", "-vn"] + out_args + [tmp]
    try:
        rc, mix_err = _run_pipeline(mix_cmd, enc_cmd, g.length, progress, "Сведение и кодирование…",
                                    cancel, base, 1.0 - base)
        if rc != 0:
            got = 0.0
            try:
                got = ffmpeg_tools.probe(tmp)["duration"]
            except Exception:  # noqa: BLE001
                pass
            if got < g.length - 0.05:
                raise _failed(rc, mix_err)
        os.replace(tmp, out_path)
    except FFmpegFailed as e:
        log = os.path.join(os.path.dirname(out_path) or ".", "AudioMix — журнал ошибки.txt")
        try:
            with open(log, "w", encoding="utf-8") as f:
                f.write(f"Файл: {out_path}\nДлина микса: {g.length:.3f} с\n\n"
                        f"Граф фильтров:\n{g.filter}\n\nСообщения ffmpeg:\n{e.stderr}\n")
            e.args = (f"{e}\n\nПодробный журнал: {log}",)
        except OSError:
            pass
        raise
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    if progress:
        progress(1.0, "Готово")


# --- предпрослушивание ---------------------------------------------------

class Player:
    """Воспроизведение микса с заданной позиции: ffmpeg -> ffplay (через pipe)."""

    def __init__(self) -> None:
        self.procs: List[subprocess.Popen] = []
        self.tmpfile: Optional[str] = None

    @property
    def playing(self) -> bool:
        return any(p.poll() is None for p in self.procs)

    def play(self, project: Project, start: float = 0.0) -> float:
        """Запускает воспроизведение, возвращает длительность звучания."""
        self.stop()
        g = build_graph(project, start=start)
        if ffmpeg_tools.has_tool("ffplay"):
            cmd = command(g, ["-ac", "2", "-ar", str(INTERNAL_RATE), "-c:a", "pcm_s16le",
                              "-f", "wav", "pipe:1"])
            ff = subprocess.Popen(
                cmd[:1] + ["-v", "error"] + cmd[1:],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **ffmpeg_tools.popen_kwargs())
            pl = subprocess.Popen(
                [ffmpeg_tools.tool("ffplay"), "-nodisp", "-autoexit", "-loglevel", "quiet",
                 "-i", "pipe:0"],
                stdin=ff.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                **ffmpeg_tools.popen_kwargs())
            assert ff.stdout is not None
            ff.stdout.close()  # чтобы ffmpeg получил SIGPIPE, если ffplay закрыт
            self.procs = [ff, pl]
            return g.length
        return self._play_fallback(g)

    def _play_fallback(self, g: Graph) -> float:
        import sys
        import tempfile
        fd, path = tempfile.mkstemp(suffix=".wav", prefix="audiomix_preview_")
        os.close(fd)
        self.tmpfile = path
        res = ffmpeg_tools.run(command(g, ["-ac", "2", "-c:a", "pcm_s16le", path]))
        if res.returncode != 0:
            raise RenderError(res.stderr.decode("utf-8", "replace")[-800:])
        if os.name == "nt":
            import winsound
            winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_ASYNC)
            return g.length
        player = "afplay" if sys.platform == "darwin" else None
        if player is None:
            import shutil
            player = shutil.which("paplay") or shutil.which("aplay")
        if not player:
            raise RenderError("Нет программы для воспроизведения (нужен ffplay).")
        self.procs = [subprocess.Popen([player, path], stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)]
        return g.length

    def stop(self) -> None:
        for p in self.procs:
            if p.poll() is None:
                try:
                    p.kill()
                except OSError:
                    pass
        for p in self.procs:
            try:
                p.wait(timeout=2)
            except Exception:
                pass
        self.procs = []
        if os.name == "nt" and self.tmpfile:
            try:
                import winsound
                winsound.PlaySound(None, 0)
            except Exception:
                pass
        if self.tmpfile:
            try:
                os.remove(self.tmpfile)
            except OSError:
                pass
            self.tmpfile = None

