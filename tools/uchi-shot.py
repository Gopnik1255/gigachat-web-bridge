#!/usr/bin/env python3
"""Скриншоты заданий (учи.ру и т.п.) с отправкой всех разом в ГигаЧат.

Выбираешь область экрана сколько нужно раз, скриншоты копятся в окне.
Когда всё снято — жмёшь «Отправить в ГигаЧат», утилита шлёт картинки
в локальный мост (gigachat-web-bridge) и показывает ответ.
"""

import base64
import io
import os
import queue
import shutil
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import unquote, urlparse

import requests
import tkinter as tk
from tkinter import messagebox, ttk
from PIL import Image

BRIDGE_URL = os.environ.get("GIGACHAT_BRIDGE_URL", "http://127.0.0.1:8765").rstrip("/")
CACHE_DIR = Path.home() / ".cache" / "uchi-shot"
MAX_BATCH = 12
MAX_REQUEST_BYTES = 3_400_000  # запас под лимит моста 4 МБ
PROMPT = (
    "На скриншотах — задания (например, с учи.ру). Реши все задания. "
    "Нумеруй ответы по порядку скриншотов; пиши кратко и понятно, "
    "в тестовых заданиях указывай правильный вариант и короткое пояснение."
)


def api_key():
    env = os.environ.get("GIGACHAT_API_KEY")
    if env:
        return env.strip()
    paths = []
    if os.environ.get("GIGACHAT_API_KEY_FILE"):
        paths.append(Path(os.environ["GIGACHAT_API_KEY_FILE"]))
    paths += [
        Path.home() / ".local" / "share" / "gigachat-web-bridge" / "bridge.key",
        Path("/var/lib/gigachat-web-bridge/bridge.key"),
    ]
    for path in paths:
        try:
            text = path.read_text().strip()
        except OSError:
            continue
        if text:
            return text
    raise RuntimeError("Не найден ключ моста (bridge.key). Мост запущен?")


def spectacle_screenshot():
    """KDE Plasma (Wayland/X11): выделение области через Spectacle."""
    import subprocess

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S")
    dst = CACHE_DIR / f"task_{stamp}_{uuid.uuid4().hex[:4]}.png"
    try:
        subprocess.run(
            ["spectacle", "-r", "-b", "-n", "-o", str(dst)],
            timeout=300,
            check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    if dst.exists() and dst.stat().st_size > 0:
        return dst
    return None


def is_kde():
    desktop = os.environ.get("XDG_CURRENT_DESKTOP", "").upper()
    return "KDE" in desktop or os.environ.get("KDE_FULL_SESSION", "").lower() == "true"


def portal_screenshot():
    """Нативный выбор области экрана через xdg-desktop-portal.

    Возвращает путь к сохранённому PNG или None, если пользователь отменил.
    """
    import gi
    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib

    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    sender = bus.get_unique_name().lstrip(":").replace(".", "_")
    token = f"uchishot{os.getpid()}{int(time.time() * 1000)}"
    expected = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
    result = {}
    loop = GLib.MainLoop()

    def on_response(_conn, _sender, path, _iface, signal, params):
        if signal != "Response":
            return
        if path != expected and path != result.get("handle"):
            return
        response, results = params.unpack()
        result["response"] = response
        result["uri"] = results.get("uri")
        loop.quit()

    sub = bus.signal_subscribe(
        "org.freedesktop.portal.Desktop",
        "org.freedesktop.portal.Request",
        "Response",
        expected,
        None,
        Gio.DBusSignalFlags.NONE,
        on_response,
    )
    options = {
        "handle_token": GLib.Variant("s", token),
        "interactive": GLib.Variant("b", True),
    }
    try:
        handle = bus.call_sync(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.Screenshot",
            "Screenshot",
            GLib.Variant("(sa{sv})", ("", options)),
            GLib.VariantType("(o)"),
            Gio.DBusCallFlags.NONE,
            10_000,
            None,
        ).unpack()[0]
        result["handle"] = handle
        if handle != expected:
            bus.signal_subscribe(
                "org.freedesktop.portal.Desktop",
                "org.freedesktop.portal.Request",
                "Response",
                handle,
                None,
                Gio.DBusSignalFlags.NONE,
                on_response,
            )
        loop.run()
    finally:
        bus.signal_unsubscribe(sub)

    if result.get("response") != 0 or not result.get("uri"):
        return None
    src = Path(unquote(urlparse(result["uri"]).path))
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S")
    dst = CACHE_DIR / f"task_{stamp}_{uuid.uuid4().hex[:4]}.png"
    try:
        shutil.move(str(src), str(dst))
    except OSError:
        shutil.copyfile(src, dst)
    return dst


def encode_image(path):
    """Готовит скриншот к отправке, сжимая слишком тяжёлые PNG в JPEG."""
    raw = Path(path).read_bytes()
    if len(raw) <= 400_000:
        return raw, "image/png"
    image = Image.open(path).convert("RGB")
    image.thumbnail((2000, 2000))
    data = raw
    for quality in (88, 82, 76, 70, 64):
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=quality, optimize=True)
        data = buf.getvalue()
        if len(data) <= 500_000:
            return data, "image/jpeg"
    while len(data) > 500_000 and max(image.size) > 900:
        image = image.resize((max(1, int(image.size[0] * 0.8)), max(1, int(image.size[1] * 0.8))))
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=72, optimize=True)
        data = buf.getvalue()
    return data, "image/jpeg"


def build_batches(prepared):
    """Делит картинки на пачки: до 12 штук и до лимита размера запроса."""
    batches = []
    current = []
    size = 0
    for item in prepared:
        encoded_size = ((len(item[1]) + 2) // 3) * 4
        if current and (len(current) >= MAX_BATCH or size + encoded_size > MAX_REQUEST_BYTES):
            batches.append(current)
            current = []
            size = 0
        current.append(item)
        size += encoded_size
    if current:
        batches.append(current)
    return batches


def send_batch(images, note=""):
    """Отправляет пачку (data, mime) в мост и возвращает текст ответа."""
    content = [{"type": "text", "text": PROMPT + (f"\n\n{note}" if note else "")}]
    for data, mime in images:
        encoded = base64.b64encode(data).decode("ascii")
        content.append({
            "type": "image_url",
            "image_url": {"url": f"data:{mime};base64,{encoded}"},
        })
    payload = {
        "model": "gigachat-fast",
        "messages": [{"role": "user", "content": content}],
    }
    headers = {
        "Authorization": f"Bearer {api_key()}",
        "Content-Type": "application/json",
        "X-GigaChat-Session-Id": f"uchi-{uuid.uuid4()}",
    }
    response = requests.post(
        f"{BRIDGE_URL}/v1/chat/completions",
        headers=headers,
        json=payload,
        timeout=(10, 360),
    )
    try:
        data = response.json()
    except ValueError:
        raise RuntimeError(f"Мост вернул HTTP {response.status_code}: {response.text[:300]}")
    if response.status_code != 200:
        raise RuntimeError(data.get("error", {}).get("message") or f"HTTP {response.status_code}")
    return data["choices"][0]["message"]["content"].strip()


class UchiShot:
    def __init__(self, root):
        self.root = root
        self.shots = []
        self.events = queue.Queue()
        self.sending = False
        self.send_started = 0.0
        self.thumbs = []

        root.title("ГигаЧат · скриншоты заданий")
        root.geometry("1000x760")
        root.minsize(760, 560)

        toolbar = ttk.Frame(root, padding=(10, 8))
        toolbar.pack(fill="x")
        self.btn_shot = ttk.Button(toolbar, text="Снять область", command=self.take_shot)
        self.btn_send = ttk.Button(toolbar, text="Отправить в ГигаЧат", command=self.send)
        self.btn_undo = ttk.Button(toolbar, text="Удалить последний", command=self.remove_last)
        self.btn_clear = ttk.Button(toolbar, text="Очистить", command=self.clear)
        self.btn_shot.pack(side="left")
        self.btn_send.pack(side="left", padx=(8, 0))
        self.btn_undo.pack(side="left", padx=(8, 0))
        self.btn_clear.pack(side="left", padx=(8, 0))
        self.counter = ttk.Label(toolbar, text="Скриншотов: 0")
        self.counter.pack(side="right")

        thumbs = ttk.Frame(root, padding=(10, 0))
        thumbs.pack(fill="x")
        self.canvas = tk.Canvas(thumbs, height=145, highlightthickness=0)
        self.scroll = ttk.Scrollbar(thumbs, orient="horizontal", command=self.canvas.xview)
        self.canvas.configure(xscrollcommand=self.scroll.set)
        self.canvas.pack(side="top", fill="x")
        self.scroll.pack(side="bottom", fill="x")
        self.thumb_frame = ttk.Frame(self.canvas)
        self.thumb_window = self.canvas.create_window((0, 0), window=self.thumb_frame, anchor="nw")
        self.thumb_frame.bind(
            "<Configure>",
            lambda _e: self.canvas.configure(scrollregion=self.canvas.bbox("all")),
        )
        self.hint = ttk.Label(
            self.thumb_frame,
            text="Скриншотов пока нет. Нажми «Снять область» — выдели задание.",
        )
        self.hint.pack(padx=4, pady=40)

        answer_frame = ttk.Frame(root, padding=(10, 8))
        answer_frame.pack(fill="both", expand=True)
        self.answer = tk.Text(
            answer_frame,
            wrap="word",
            font=("Sans", 11),
            padx=10,
            pady=8,
            bg="#11131a",
            fg="#e8e8ee",
            insertbackground="#e8e8ee",
            state="disabled",
        )
        scroll_y = ttk.Scrollbar(answer_frame, orient="vertical", command=self.answer.yview)
        self.answer.configure(yscrollcommand=scroll_y.set)
        self.answer.pack(side="left", fill="both", expand=True)
        scroll_y.pack(side="right", fill="y")

        self.status = ttk.Label(root, text="Готов к работе", padding=(10, 4))
        self.status.pack(fill="x")

        root.after(200, self.poll_events)

    def set_buttons(self, enabled):
        state = "normal" if enabled else "disabled"
        for button in (self.btn_shot, self.btn_send, self.btn_undo, self.btn_clear):
            button.configure(state=state)

    def set_answer(self, text):
        self.answer.configure(state="normal")
        self.answer.delete("1.0", "end")
        self.answer.insert("1.0", text)
        self.answer.configure(state="disabled")

    def update_counter(self):
        self.counter.configure(text=f"Скриншотов: {len(self.shots)}")

    def add_shot(self, path):
        image = Image.open(path)
        width, height = image.size
        preview = image.copy()
        preview.thumbnail((180, 100))
        buf = io.BytesIO()
        preview.save(buf, format="PNG")
        photo = tk.PhotoImage(data=base64.b64encode(buf.getvalue()).decode("ascii"))
        self.thumbs.append(photo)

        frame = ttk.Frame(self.thumb_frame, padding=4)
        frame.pack(side="left", anchor="n")
        label = ttk.Label(frame, image=photo)
        label.pack()
        caption = ttk.Label(frame, text=f"№{len(self.shots) + 1} · {width}×{height}")
        caption.pack()
        self.shots.append({
            "path": path,
            "width": width,
            "height": height,
            "frame": frame,
            "caption": caption,
            "photo": photo,
        })
        self.hint.pack_forget()
        self.update_counter()
        self.root.update_idletasks()
        self.canvas.configure(scrollregion=self.canvas.bbox("all"))
        self.canvas.xview_moveto(1.0)
        self.status.configure(text=f"Добавлен скриншот №{len(self.shots)} ({width}×{height})")

    def renumber(self):
        for index, shot in enumerate(self.shots, 1):
            shot["caption"].configure(text=f"№{index} · {shot['width']}×{shot['height']}")

    def remove_last(self):
        if self.sending or not self.shots:
            return
        shot = self.shots.pop()
        shot["frame"].destroy()
        if shot["photo"] in self.thumbs:
            self.thumbs.remove(shot["photo"])
        try:
            Path(shot["path"]).unlink(missing_ok=True)
        except OSError:
            pass
        self.renumber()
        self.update_counter()
        if not self.shots:
            self.hint.pack(padx=4, pady=40)
        self.status.configure(text="Последний скриншот удалён")

    def clear(self):
        if self.sending:
            return
        for shot in self.shots:
            shot["frame"].destroy()
            try:
                Path(shot["path"]).unlink(missing_ok=True)
            except OSError:
                pass
        self.shots.clear()
        self.thumbs.clear()
        self.hint.pack(padx=4, pady=40)
        self.update_counter()
        self.status.configure(text="Скриншоты очищены")

    def take_shot(self):
        if self.sending:
            return
        self.root.withdraw()
        self.root.update()
        time.sleep(0.25)
        error = None
        path = None
        try:
            path = spectacle_screenshot() if is_kde() else portal_screenshot()
        except Exception as exc:  # noqa: BLE001
            error = str(exc)
        finally:
            self.root.deiconify()
            self.root.lift()
        if error:
            messagebox.showerror("Ошибка скриншота", error, parent=self.root)
            self.status.configure(text="Не удалось сделать скриншот")
            return
        if not path:
            self.status.configure(text="Скриншот отменён")
            return
        self.add_shot(path)

    def send(self):
        if self.sending:
            return
        if not self.shots:
            messagebox.showinfo("Нет скриншотов", "Сначала сними хотя бы одно задание.", parent=self.root)
            return
        paths = [shot["path"] for shot in self.shots]
        self.sending = True
        self.send_started = time.monotonic()
        self.set_buttons(False)
        self.set_answer("Отправляю скриншоты в ГигаЧат… Ответ появится здесь.")
        self.status.configure(text=f"Отправляю {len(paths)} скриншотов… 0 с")
        threading.Thread(target=self.worker, args=(paths,), daemon=True).start()

    def worker(self, paths):
        try:
            total = len(paths)
            prepared = [(path, *encode_image(path)) for path in paths]
            batches = build_batches(prepared)
            parts = []
            offset = 0
            for batch in batches:
                start = offset + 1
                end = offset + len(batch)
                offset = end
                note = "" if len(batches) == 1 else f"Это скриншоты {start}–{end} из {total}."
                answer = send_batch([(data, mime) for _, data, mime in batch], note)
                if len(batches) > 1:
                    parts.append(f"=== Скриншоты {start}–{end} ===\n{answer}")
                else:
                    parts.append(answer)
            self.events.put(("done", "\n\n".join(parts)))
        except Exception as exc:  # noqa: BLE001
            self.events.put(("error", str(exc)))

    def poll_events(self):
        try:
            while True:
                kind, data = self.events.get_nowait()
                self.sending = False
                self.set_buttons(True)
                if kind == "done":
                    self.set_answer(data)
                    self.status.configure(text=f"Готово · {len(self.shots)} скриншотов")
                else:
                    self.set_answer(f"Ошибка: {data}")
                    self.status.configure(text="Ошибка отправки")
        except queue.Empty:
            pass
        if self.sending:
            elapsed = int(time.monotonic() - self.send_started)
            self.status.configure(text=f"Отправляю {len(self.shots)} скриншотов в ГигаЧат… {elapsed} с")
        self.root.after(200, self.poll_events)


def main():
    root = tk.Tk()
    UchiShot(root)
    root.mainloop()


if __name__ == "__main__":
    main()
