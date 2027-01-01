#!/usr/bin/env python3
"""Run the wrapper in a real terminal and check the rendered screen for ads and warnings."""

import argparse
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import tempfile
import termios
import time
import unicodedata

ROWS = 42
COLS = 130

CSI_RE = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
OSC_RE = re.compile(rb"\x1b\][^\x07]*(?:\x07|\x1b\\)")
AD_RE = re.compile(r"(?i)\b(?:ad|ads|sponsored)\b")
PRELOAD_WARNING = "code was injected into this process before it began"


def clean_screen(data: bytes) -> str:
    data = OSC_RE.sub(b"", data)
    data = CSI_RE.sub(b"", data)
    data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    text = data.decode("utf-8", "replace")
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)


def char_width(ch: str) -> int:
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


class Screen:
    """Small ANSI screen model for the escape sequences the TUI uses."""

    def __init__(self, rows: int = ROWS, cols: int = COLS):
        self.rows = rows
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.row = 0
        self.col = 0
        self.saved = (0, 0)

    def clear(self):
        self.grid = [[" "] * self.cols for _ in range(self.rows)]
        self.row = 0
        self.col = 0

    def render(self) -> str:
        return "\n".join("".join(line).rstrip() for line in self.grid).strip("\n")

    @staticmethod
    def _nums(params: str):
        clean = params.lstrip("?>=<!")
        values = []
        for part in clean.split(";"):
            part = part.split(":")[0]
            values.append(int(part) if part.isdigit() else 0)
        return values

    @staticmethod
    def _num(values, index, default):
        if index < len(values) and values[index] > 0:
            return values[index]
        return default

    def feed(self, data: bytes):
        text = data.decode("utf-8", "replace")
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if ch == "\x1b":
                nxt = text[i + 1] if i + 1 < n else ""
                if nxt == "[":
                    j = i + 2
                    while j < n and not ("@" <= text[j] <= "~"):
                        j += 1
                    if j >= n:
                        break
                    params = text[i + 2 : j]
                    final = text[j]
                    i = j + 1
                    self._csi(params, final)
                    continue
                if nxt == "]":
                    j = i + 2
                    while j < n:
                        if text[j] == "\x07":
                            j += 1
                            break
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            j += 2
                            break
                        j += 1
                    i = j
                    continue
                if nxt in ("P", "_", "^"):
                    j = i + 2
                    while j + 1 < n and not (text[j] == "\x1b" and text[j + 1] == "\\"):
                        j += 1
                    i = j + 2
                    continue
                if nxt == "7":
                    self.saved = (self.row, self.col)
                    i += 2
                    continue
                if nxt == "8":
                    self.row, self.col = self.saved
                    i += 2
                    continue
                i += 2
                continue
            if ch == "\r":
                self.col = 0
            elif ch == "\n":
                self.row = min(self.rows - 1, self.row + 1)
            elif ch == "\b":
                self.col = max(0, self.col - 1)
            elif ch == "\t":
                self.col = min(self.cols - 1, (self.col // 8 + 1) * 8)
            elif ord(ch) >= 0x20 and ord(ch) != 0x7F:
                width = char_width(ch)
                if width and self.row < self.rows and self.col < self.cols:
                    self.grid[self.row][self.col] = ch
                    if width == 2 and self.col + 1 < self.cols:
                        self.grid[self.row][self.col + 1] = ""
                    self.col = min(self.cols, self.col + width)
            i += 1

    def _csi(self, params: str, final: str):
        values = self._nums(params)
        if final in ("H", "f"):
            self.row = max(0, min(self.rows - 1, self._num(values, 0, 1) - 1))
            self.col = max(0, min(self.cols - 1, self._num(values, 1, 1) - 1))
        elif final == "G":
            self.col = max(0, min(self.cols - 1, self._num(values, 0, 1) - 1))
        elif final == "d":
            self.row = max(0, min(self.rows - 1, self._num(values, 0, 1) - 1))
        elif final == "A":
            self.row = max(0, self.row - self._num(values, 0, 1))
        elif final == "B":
            self.row = min(self.rows - 1, self.row + self._num(values, 0, 1))
        elif final == "C":
            self.col = min(self.cols - 1, self.col + self._num(values, 0, 1))
        elif final == "D":
            self.col = max(0, self.col - self._num(values, 0, 1))
        elif final == "J":
            mode = values[0] if values else 0
            if mode in (2, 3):
                self.clear()
            elif mode == 0:
                for col in range(self.col, self.cols):
                    self.grid[self.row][col] = " "
                for row in range(self.row + 1, self.rows):
                    self.grid[row] = [" "] * self.cols
        elif final == "K":
            mode = values[0] if values else 0
            if mode == 0:
                for col in range(self.col, self.cols):
                    self.grid[self.row][col] = " "
            elif mode == 2:
                self.grid[self.row] = [" "] * self.cols
        elif final == "s" and not params.startswith(("?", "<", ">", "=")):
            self.saved = (self.row, self.col)
        elif final == "u" and not params.startswith(("?", "<", ">", "=")):
            self.row, self.col = self.saved
        elif final in ("h", "l"):
            clean = params.lstrip("?>=<!")
            modes = set(clean.split(";"))
            if modes & {"47", "1047", "1048", "1049"}:
                self.clear()


def read_some(master, capture, timeout):
    ready, _, _ = select.select([master], [], [], timeout)
    if not ready:
        return False
    try:
        chunk = os.read(master, 65536)
    except OSError:
        return False
    if not chunk:
        return False
    capture.extend(chunk)
    return True


def try_wait(pid):
    try:
        return os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return pid, 0


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wrapper", default=os.path.join(root, "bin", "freebuff-noads.js"))
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--seconds", type=float, default=8.0)
    parser.add_argument("--out-dir", default=None)
    args = parser.parse_args()

    wrapper = os.path.abspath(args.wrapper)
    if not os.path.isfile(wrapper):
        print(f"wrapper not found: {wrapper}", file=sys.stderr)
        return 2

    out_dir = args.out_dir or tempfile.mkdtemp(prefix="freebuff-noads-smoke-")
    os.makedirs(out_dir, exist_ok=True)
    trace_path = os.path.join(out_dir, "trace.jsonl")
    raw_path = os.path.join(out_dir, "screen.raw")
    text_path = os.path.join(out_dir, "screen.txt")
    ui_path = os.path.join(out_dir, "screen-ui.txt")
    report_path = os.path.join(out_dir, "report.json")

    env = os.environ.copy()
    env["FREEBUFF_NOADS_TRACE"] = trace_path
    env.setdefault("TERM", "xterm-256color")
    node = os.environ.get("NODE") or "node"

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.chdir(args.cwd)
            os.execvpe(node, [node, wrapper], env)
        except Exception as exc:  # pragma: no cover - child process path
            try:
                os.write(2, f"exec failed: {exc}\n".encode())
            finally:
                os._exit(127)

    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    except Exception:
        pass

    capture = bytearray()
    pre_exit_raw = None
    reaped = False
    status = None

    try:
        deadline = time.monotonic() + args.seconds
        while time.monotonic() < deadline:
            read_some(master, capture, 0.1)
            waited, child_status = try_wait(pid)
            if waited == pid:
                reaped = True
                status = child_status
                break

        if not reaped:
            pre_exit_raw = bytes(capture)
            for _ in range(2):
                try:
                    os.write(master, b"\x03")
                except OSError:
                    pass
                time.sleep(0.25)
            end = time.monotonic() + 5.0
            while time.monotonic() < end:
                read_some(master, capture, 0.1)
                waited, child_status = try_wait(pid)
                if waited == pid:
                    reaped = True
                    status = child_status
                    break

        if not reaped:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            end = time.monotonic() + 2.0
            while time.monotonic() < end:
                read_some(master, capture, 0.1)
                waited, child_status = try_wait(pid)
                if waited == pid:
                    reaped = True
                    status = child_status
                    break

        if not reaped:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                _, status = os.waitpid(pid, 0)
            except ChildProcessError:
                pass
            reaped = True

        for _ in range(5):
            if not read_some(master, capture, 0.05):
                break
    finally:
        try:
            os.close(master)
        except OSError:
            pass

    raw = bytes(capture)
    if pre_exit_raw is None:
        pre_exit_raw = raw

    ui_screen = Screen(ROWS, COLS)
    ui_screen.feed(pre_exit_raw)
    ui_text = ui_screen.render()
    text = clean_screen(raw)

    with open(raw_path, "wb") as handle:
        handle.write(raw)
    with open(text_path, "w", encoding="utf-8") as handle:
        handle.write(text)
    with open(ui_path, "w", encoding="utf-8") as handle:
        handle.write(ui_text)

    trace = []
    if os.path.exists(trace_path):
        with open(trace_path, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    trace.append(json.loads(line))
                except json.JSONDecodeError:
                    trace.append({"raw": line})

    combined = f"{ui_text}\n{text}".lower()
    preload_warning = PRELOAD_WARNING in combined
    ad_label_seen = bool(AD_RE.search(ui_text)) or bool(AD_RE.search(text))
    has_words = bool(re.search(r"[A-Za-z]{3,}", ui_text))
    normal_ui_seen = has_words and ("freebuff" in ui_text.lower() or len(ui_text.strip()) > 200)

    report = {
        "wrapper": wrapper,
        "cwd": args.cwd,
        "seconds": args.seconds,
        "captureBytes": len(raw),
        "textChars": len(text),
        "uiChars": len(ui_text),
        "exitStatus": status,
        "tracePath": trace_path,
        "traceCount": len(trace),
        "trace": trace,
        "preloadWarning": preload_warning,
        "adLabelSeen": ad_label_seen,
        "normalUiSeen": normal_ui_seen,
        "rawPath": raw_path,
        "textPath": text_path,
        "uiPath": ui_path,
        "reportPath": report_path,
    }
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    print(json.dumps(report, indent=2))

    ok = (
        (not preload_warning)
        and (not ad_label_seen)
        and len(trace) > 0
        and normal_ui_seen
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
