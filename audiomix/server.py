"""Локальный веб-сервер AudioMix: интерфейс в браузере, обработка — ffmpeg.

Сервер слушает только 127.0.0.1, все запросы к API требуют случайный токен,
который создаётся при запуске.
"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, List, Optional
from urllib.parse import parse_qs, quote, unquote, urlparse

from . import __version__, batch, ffmpeg_tools, formats, render
from .model import Clip, Project

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")


def workspace() -> str:
    base = os.environ.get("AUDIOMIX_HOME") or os.path.join(os.path.expanduser("~"), "AudioMix")
    for sub in ("media", "exports"):
        os.makedirs(os.path.join(base, sub), exist_ok=True)
    return base


def _safe_name(name: str) -> str:
    name = os.path.basename(name.replace("\\", "/"))
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .") or "audio"
    return name[:120]


class Job:
    def __init__(self, path: str, name: str):
        self.path = path
        self.name = name
        self.progress = 0.0
        self.stage = "Подготовка…"
        self.done = False
        self.error: Optional[str] = None
        self.cancel = threading.Event()
        self.started = time.monotonic()
        self.finished: Optional[float] = None


class State:
    def __init__(self, token: str):
        self.token = token
        self.base = workspace()
        self.media = os.path.join(self.base, "media")
        self.exports = os.path.join(self.base, "exports")
        self.jobs: Dict[str, Job] = {}
        self.batches: Dict[str, batch.Batch] = {}
        self.previews: Dict[str, tuple] = {}
        self.preview_proc: Optional[subprocess.Popen] = None
        self.lock = threading.Lock()
        self.peaks_cache: Dict[str, list] = {}

    def check_media(self, path: str) -> bool:
        real = os.path.realpath(path)
        root = os.path.realpath(self.media)
        return real.startswith(root + os.sep) and os.path.isfile(real)

    def project_from(self, data: dict) -> Project:
        p = Project.from_dict(data)
        for t in p.tracks:
            for c in t.clips:
                if not self.check_media(c.path):
                    raise render.RenderError(
                        f"Файл «{c.name}» не найден в рабочей папке AudioMix. "
                        f"Удалите его из дорожки и добавьте заново.")
        return p


class Handler(BaseHTTPRequestHandler):
    server_version = "AudioMix/" + __version__
    st: State  # задаётся в make_server

    def log_message(self, fmt, *args):  # тихий режим
        if os.environ.get("AUDIOMIX_DEBUG"):
            super().log_message(fmt, *args)

    # ---- утилиты ----
    def _query(self) -> dict:
        return {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}

    def _authorized(self) -> bool:
        tok = self.headers.get("X-Token") or self._query().get("t", "")
        return secrets.compare_digest(tok, self.st.token)

    def _json(self, obj, status=200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, msg: str, status=400) -> None:
        self._json({"error": msg}, status)

    def _body_json(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if n > 20 * 1024 * 1024:
            raise ValueError("слишком большой запрос")
        return json.loads(self.rfile.read(n).decode("utf-8") or "{}")

    # ---- маршрутизация ----
    def do_GET(self):  # noqa: N802
        path = urlparse(self.path).path
        if path == "/" or path == "/index.html":
            return self._static("index.html")
        if path.startswith("/static/"):
            return self._static(path[len("/static/"):])
        if not path.startswith("/api/"):
            return self._error("not found", 404)
        if not self._authorized():
            return self._error("forbidden", 403)
        try:
            if path == "/api/info":
                return self._info()
            if path == "/api/peaks":
                return self._peaks()
            if path.startswith("/api/stream/"):
                name = path.rsplit("/", 1)[1]
                return self._stream(name.split(".")[0], raw=name.endswith(".pcm"))
            if path.startswith("/api/batch/"):
                return self._batch_status(path.rsplit("/", 1)[-1])
            if path.startswith("/api/job/"):
                return self._job_status(path.rsplit("/", 1)[1])
            if path.startswith("/api/download/"):
                return self._download(path.rsplit("/", 1)[1])
        except (BrokenPipeError, ConnectionResetError):
            return None
        except Exception as e:  # noqa: BLE001
            return self._error(str(e), 500)
        return self._error("not found", 404)

    def do_POST(self):  # noqa: N802
        path = urlparse(self.path).path
        if not self._authorized():
            return self._error("forbidden", 403)
        try:
            if path == "/api/upload":
                return self._upload()
            if path == "/api/preview":
                return self._preview()
            if path == "/api/preview/stop":
                self._kill_preview()
                return self._json({"ok": True})
            if path == "/api/export":
                return self._export()
            if path == "/api/batch":
                return self._batch()
            if path.startswith("/api/batch/") and path.endswith("/cancel"):
                b = self.st.batches.get(path.split("/")[3])
                if b:
                    b.cancel.set()
                return self._json({"ok": True})
            if path.startswith("/api/job/") and path.endswith("/cancel"):
                job = self.st.jobs.get(path.split("/")[3])
                if job:
                    job.cancel.set()
                return self._json({"ok": True})
            if path == "/api/open-folder":
                return self._open_folder()
        except render.RenderError as e:
            return self._error(str(e))
        except (ValueError, KeyError, TypeError) as e:
            return self._error(f"Неверный запрос: {e}")
        except ffmpeg_tools.FFmpegNotFound as e:
            return self._error(str(e), 500)
        except (BrokenPipeError, ConnectionResetError):
            return None
        return self._error("not found", 404)

    # ---- статика ----
    def _static(self, rel: str) -> None:
        full = os.path.realpath(os.path.join(WEB_DIR, rel))
        if not full.startswith(os.path.realpath(WEB_DIR) + os.sep) or not os.path.isfile(full):
            return self._error("not found", 404)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    # ---- API ----
    def _info(self) -> None:
        ok, err = True, ""
        try:
            ffmpeg_tools.tool("ffmpeg")
            ffmpeg_tools.tool("ffprobe")
            fmts = formats.available_formats()
        except ffmpeg_tools.FFmpegNotFound as e:
            ok, err, fmts = False, str(e), {}
        self._json({
            "version": __version__,
            "ffmpeg": ok,
            "error": err,
            "workspace": self.st.base,
            "exports": self.st.exports,
            "formats": [{
                "key": f.key, "label": f.label, "ext": f.ext, "lossless": f.lossless,
                "default": f.default_quality, "rates": list(f.sample_rates),
                "qualities": [q.label for q in f.qualities],
            } for f in fmts.values()],
        })

    def _upload(self) -> None:
        name = _safe_name(unquote(self.headers.get("X-File-Name") or "audio"))
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return self._error("пустой файл")
        tmp = os.path.join(self.st.media, f".upload-{uuid.uuid4().hex}")
        h = hashlib.sha1()
        left = n
        with open(tmp, "wb") as f:
            while left > 0:
                chunk = self.rfile.read(min(1 << 20, left))
                if not chunk:
                    break
                h.update(chunk)
                f.write(chunk)
                left -= len(chunk)
        if left:
            os.remove(tmp)
            return self._error("загрузка прервана")
        final = os.path.join(self.st.media, f"{h.hexdigest()[:12]}_{name}")
        if os.path.exists(final):
            os.remove(tmp)
        else:
            os.replace(tmp, final)
        try:
            info = ffmpeg_tools.probe(final)
        except RuntimeError as e:
            os.remove(final)
            return self._error(str(e))
        self._json({"path": final, "name": name, "duration": info["duration"],
                    "channels": info["channels"], "sample_rate": info["sample_rate"],
                    "codec": info["codec"]})

    def _peaks(self) -> None:
        path = self._query().get("path", "")
        if not self.st.check_media(path):
            return self._error("нет файла", 404)
        data = self.st.peaks_cache.get(path)
        if data is None:
            pk = ffmpeg_tools.peaks(path)
            data = [int(min(1.0, v) * 255) for v in pk]
            self.st.peaks_cache[path] = data
        self._json({"per_sec": ffmpeg_tools.PEAKS_PER_SEC, "peaks": data})

    def _kill_preview(self) -> None:
        with self.st.lock:
            p = self.st.preview_proc
            self.st.preview_proc = None
        if p and p.poll() is None:
            p.kill()

    def _preview(self) -> None:
        body = self._body_json()
        project = self.st.project_from(body["project"])
        start = max(0.0, float(body.get("start", 0)))
        g = render.build_graph(project, start=start)
        pid = uuid.uuid4().hex[:12]
        with self.st.lock:
            self.st.previews = {pid: (g, time.monotonic())}  # храним только последний
        self._json({"id": pid, "length": g.length})

    def _stream(self, pid: str, raw: bool = False) -> None:
        """Звук превью: .pcm — сырые s16le 48 кГц стерео для Web Audio, иначе WAV."""
        with self.st.lock:
            item = self.st.previews.get(pid)
        if not item:
            return self._error("нет превью", 404)
        g = item[0]
        self._kill_preview()
        cmd = render.command(g, ["-ac", "2", "-ar", str(render.INTERNAL_RATE),
                                 "-c:a", "pcm_s16le", "-f", "s16le" if raw else "wav",
                                 "pipe:1"])
        cmd = cmd[:1] + ["-v", "error"] + cmd[1:]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                **ffmpeg_tools.popen_kwargs())
        with self.st.lock:
            self.st.preview_proc = proc
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream" if raw else "audio/wav")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read(16384)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait()

    def _export(self) -> None:
        body = self._body_json()
        project = self.st.project_from(body["project"])
        fmts = formats.available_formats()
        fmt = fmts[body["format"]]
        quality = int(body.get("quality", fmt.default_quality))
        rate = int(body.get("rate", 48000))
        channels = 1 if int(body.get("channels", 2)) == 1 else 2
        meta = {k: str(v) for k, v in (body.get("metadata") or {}).items() if v}
        name = _safe_name(body.get("filename") or "mix")
        name = os.path.splitext(name)[0] + "." + fmt.ext
        out = os.path.join(self.st.exports, name)
        if os.path.exists(out):
            stem = os.path.splitext(name)[0]
            out = os.path.join(self.st.exports, f"{stem}_{time.strftime('%Y%m%d-%H%M%S')}.{fmt.ext}")
        job = Job(out, os.path.basename(out))
        jid = uuid.uuid4().hex[:12]
        self.st.jobs[jid] = job

        def progress(frac, stage):
            job.progress, job.stage = frac, stage

        def run():
            try:
                render.export(project, out, fmt, quality, sample_rate=rate, channels=channels,
                              metadata=meta, progress=progress, cancel=job.cancel)
            except render.Cancelled:
                job.error = "Отменено"
            except Exception as e:  # noqa: BLE001
                job.error = str(e)
            finally:
                job.done = True
                job.finished = time.monotonic()

        threading.Thread(target=run, daemon=True).start()
        self._json({"id": jid})

    def _clips_from(self, items) -> List[Clip]:
        out = []
        for d in items or []:
            path = str(d.get("path", ""))
            name = str(d.get("name") or os.path.basename(path))
            if not self.st.check_media(path):
                raise render.RenderError(f"Файл «{name}» не найден в рабочей папке AudioMix. "
                                         f"Добавьте его заново.")
            out.append(Clip(path=path, name=name, duration=float(d.get("duration") or 0)))
        return out

    def _batch(self) -> None:
        body = self._body_json()
        template = self.st.project_from(body["project"])
        voices = self._clips_from(body.get("voices"))
        music = self._clips_from(body.get("music")) or None
        if not voices:
            return self._error("Добавьте записи голоса для пакетной обработки.")
        for v in voices:   # заранее проверяем, что из каждой записи получится проект
            batch.make_project(template, v, music)
        fmts = formats.available_formats()
        fmt = fmts[body["format"]]
        quality = int(body.get("quality", fmt.default_quality))
        rate = int(body.get("rate", 48000))
        if rate not in fmt.sample_rates:
            rate = fmt.sample_rates[-1]
        channels = 1 if int(body.get("channels", 2)) == 1 else 2
        meta = {k: str(v) for k, v in (body.get("metadata") or {}).items() if v}
        folder = os.path.join(self.st.exports, "Пакет " + time.strftime("%Y-%m-%d %H-%M-%S"))
        b = batch.Batch(items=[batch.Item(name=v.name) for v in voices], folder=folder,
                        workers=batch.default_workers(len(voices)))
        bid = uuid.uuid4().hex[:12]
        self.st.batches[bid] = b
        threading.Thread(target=batch.run, daemon=True,
                         args=(b, template, voices, music, fmt, quality),
                         kwargs=dict(sample_rate=rate, channels=channels, metadata=meta)).start()
        self._json({"id": bid, "folder": folder})

    def _batch_status(self, bid: str) -> None:
        b = self.st.batches.get(bid)
        if not b:
            return self._error("нет задачи", 404)
        self._json({
            "progress": b.progress, "folder": b.folder, "running": b.running,
            "workers": b.workers,
            "done": all(i.state in ("ok", "error", "skip") for i in b.items),
            "items": [{"name": i.name, "state": i.state, "error": i.error, "path": i.path,
                       "progress": i.progress} for i in b.items],
        })

    def _job_status(self, jid: str) -> None:
        job = self.st.jobs.get(jid)
        if not job:
            return self._error("нет задачи", 404)
        res = {"progress": job.progress, "stage": job.stage, "done": job.done,
               "error": job.error, "name": job.name, "path": job.path}
        if job.done and not job.error and os.path.exists(job.path):
            res["size"] = os.path.getsize(job.path)
            res["seconds"] = round((job.finished or time.monotonic()) - job.started, 1)
        self._json(res)

    def _download(self, jid: str) -> None:
        job = self.st.jobs.get(jid)
        if not job or not job.done or job.error or not os.path.exists(job.path):
            return self._error("файл не готов", 404)
        size = os.path.getsize(job.path)
        ctype = mimetypes.guess_type(job.path)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        ascii_name = re.sub(r"[^A-Za-z0-9._-]", "_", job.name)
        if not re.search(r"[A-Za-z0-9]", os.path.splitext(ascii_name)[0]):
            ascii_name = "audiomix" + os.path.splitext(job.name)[1]
        self.send_header("Content-Disposition",
                         f"attachment; filename=\"{ascii_name}\"; "
                         f"filename*=UTF-8''{quote(job.name)}")
        self.end_headers()
        with open(job.path, "rb") as f:
            shutil.copyfileobj(f, self.wfile)

    def _open_folder(self) -> None:
        body = self._body_json()
        path = body.get("path") or self.st.exports
        real = os.path.realpath(path)
        if not real.startswith(os.path.realpath(self.st.base)):
            return self._error("недоступно", 403)
        target = real if os.path.isdir(real) else os.path.dirname(real)
        try:
            if os.name == "nt":
                if os.path.isfile(real):
                    subprocess.Popen(["explorer", "/select,", real])
                else:
                    os.startfile(target)  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(["open", "-R", real] if os.path.isfile(real) else ["open", target])
            else:
                subprocess.Popen(["xdg-open", target], stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
        except OSError as e:
            return self._error(str(e), 500)
        self._json({"ok": True})


DEFAULT_PORT = 17321  # постоянный порт: браузер помнит проект между запусками


def make_server(port: int = 0, token: Optional[str] = None):
    st = State(token or secrets.token_urlsafe(18))
    handler = type("BoundHandler", (Handler,), {"st": st})
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    srv.daemon_threads = True
    return srv, st


def _make_server_prefer(port: int):
    if port:
        return make_server(port)
    try:
        return make_server(DEFAULT_PORT)
    except OSError:  # порт занят (например, уже открыта другая копия)
        return make_server(0)


def _say(text: str) -> None:
    try:
        if sys.stdout is not None:
            print(text, flush=True)
    except (OSError, ValueError):
        pass


class NativeApi:
    """Функции, доступные странице в отдельном окне (pywebview): родные диалоги сохранения."""

    def __init__(self, st: State):
        self._st = st
        self._window = None

    def _dialog(self, kind: str, filename: str = "", types=()):
        import webview  # type: ignore
        fd = getattr(webview, "FileDialog", None)
        const = getattr(fd, kind.upper()) if fd else getattr(webview, kind.upper() + "_DIALOG")
        kw = {"directory": os.path.expanduser("~")}
        if filename:
            kw["save_filename"] = filename
        if types:
            kw["file_types"] = tuple(types)
        res = self._window.create_file_dialog(const, **kw)
        if not res:
            return None
        return res if isinstance(res, str) else res[0]

    def save_project(self, name, text):
        path = self._dialog("save", _safe_name(str(name)) + ".amix")
        if not path:
            return None
        if not path.lower().endswith(".amix"):
            path += ".amix"
        with open(path, "w", encoding="utf-8") as f:
            f.write(str(text))
        return path

    def save_copy(self, src):
        real = os.path.realpath(str(src))
        if not real.startswith(os.path.realpath(self._st.exports) + os.sep) or not os.path.isfile(real):
            raise ValueError("файл недоступен")
        path = self._dialog("save", os.path.basename(real))
        if not path:
            return None
        ext = os.path.splitext(real)[1]
        if not path.lower().endswith(ext.lower()):
            path += ext
        shutil.copyfile(real, path)
        return path


def serve(port: int = 0, open_browser: bool = True, window: bool = True) -> int:
    srv, st = _make_server_prefer(port)
    url = f"http://127.0.0.1:{srv.server_address[1]}/?t={st.token}"
    _say(f"AudioMix {__version__}")
    _say(f"Интерфейс: {url}")
    _say(f"Рабочая папка: {st.base}")
    if window:
        try:
            import webview  # type: ignore  # pywebview — необязательно, отдельное окно
        except ImportError:
            webview = None
        if webview is not None:
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            api = NativeApi(st)
            api._window = webview.create_window(
                "AudioMix", url, width=1380, height=880, min_size=(1000, 680), js_api=api,
                background_color="#F2F5FC")
            try:
                webview.start(private_mode=False)  # сохранять состояние между запусками
            except TypeError:  # старый pywebview
                webview.start()
            srv.shutdown()
            return 0
    _say("Закройте это окно (или нажмите Ctrl+C), чтобы выйти.")
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0
