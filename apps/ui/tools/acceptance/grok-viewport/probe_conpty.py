"""Plain Windows ConPTY host for the Grok viewport diagnosis.

Creates a pseudoconsole with CreatePseudoConsole (the same API Windows
Terminal uses), launches a child, records every output byte, answers the
terminal queries a TUI host must answer, and can resize mid-run.

This does not attach to a running Meridian runtime or any live tile.

  probe_conpty.py --report-size [--watch SECONDS]
      Child mode. Prints the console buffer the child actually sees.

  probe_conpty.py --run --rows N --cols N [--resize ROWS,COLS] --out PATH
      Host mode. --cmd is a JSON list. Default command is the size reporter.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys
import threading
import time
from ctypes import wintypes

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

EXTENDED_STARTUPINFO_PRESENT = 0x00080000
CREATE_UNICODE_ENVIRONMENT = 0x00000400
PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
HANDLE_FLAG_INHERIT = 0x00000001
STILL_ACTIVE = 259


class COORD(ctypes.Structure):
    _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]


class SMALL_RECT(ctypes.Structure):
    _fields_ = [
        ("Left", ctypes.c_short),
        ("Top", ctypes.c_short),
        ("Right", ctypes.c_short),
        ("Bottom", ctypes.c_short),
    ]


class CONSOLE_SCREEN_BUFFER_INFO(ctypes.Structure):
    _fields_ = [
        ("dwSize", COORD),
        ("dwCursorPosition", COORD),
        ("wAttributes", wintypes.WORD),
        ("srWindow", SMALL_RECT),
        ("dwMaximumWindowSize", COORD),
    ]


class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [
        ("nLength", wintypes.DWORD),
        ("lpSecurityDescriptor", wintypes.LPVOID),
        ("bInheritHandle", wintypes.BOOL),
    ]


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


def _fn(name, restype, argtypes):
    fn = getattr(kernel32, name)
    fn.restype = restype
    fn.argtypes = argtypes
    return fn


CreatePipe = _fn(
    "CreatePipe",
    wintypes.BOOL,
    [ctypes.POINTER(wintypes.HANDLE), ctypes.POINTER(wintypes.HANDLE), ctypes.POINTER(SECURITY_ATTRIBUTES), wintypes.DWORD],
)
CreatePseudoConsole = _fn(
    "CreatePseudoConsole",
    ctypes.HRESULT,
    [COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)],
)
ResizePseudoConsole = _fn("ResizePseudoConsole", ctypes.HRESULT, [wintypes.HANDLE, COORD])
ClosePseudoConsole = _fn("ClosePseudoConsole", None, [wintypes.HANDLE])
CloseHandle = _fn("CloseHandle", wintypes.BOOL, [wintypes.HANDLE])
SetHandleInformation = _fn("SetHandleInformation", wintypes.BOOL, [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD])
InitializeProcThreadAttributeList = _fn(
    "InitializeProcThreadAttributeList",
    wintypes.BOOL,
    [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)],
)
UpdateProcThreadAttribute = _fn(
    "UpdateProcThreadAttribute",
    wintypes.BOOL,
    [
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.c_size_t,
        ctypes.c_void_p,
        ctypes.c_size_t,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_size_t),
    ],
)
DeleteProcThreadAttributeList = _fn("DeleteProcThreadAttributeList", None, [ctypes.c_void_p])
CreateProcessW = _fn(
    "CreateProcessW",
    wintypes.BOOL,
    [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.BOOL,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.LPCWSTR,
        ctypes.POINTER(STARTUPINFOEXW),
        ctypes.POINTER(PROCESS_INFORMATION),
    ],
)
ReadFile = _fn(
    "ReadFile",
    wintypes.BOOL,
    [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p],
)
WriteFile = _fn(
    "WriteFile",
    wintypes.BOOL,
    [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p],
)
PeekNamedPipe = _fn(
    "PeekNamedPipe",
    wintypes.BOOL,
    [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD)],
)
GetExitCodeProcess = _fn("GetExitCodeProcess", wintypes.BOOL, [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)])
TerminateProcess = _fn("TerminateProcess", wintypes.BOOL, [wintypes.HANDLE, wintypes.UINT])
GetConsoleScreenBufferInfo = _fn(
    "GetConsoleScreenBufferInfo",
    wintypes.BOOL,
    [wintypes.HANDLE, ctypes.POINTER(CONSOLE_SCREEN_BUFFER_INFO)],
)
GetStdHandle = _fn("GetStdHandle", wintypes.HANDLE, [wintypes.DWORD])
CreateFileW = _fn(
    "CreateFileW",
    wintypes.HANDLE,
    [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE],
)
GetProcessHeap = _fn("GetProcessHeap", wintypes.HANDLE, [])
HeapAlloc = _fn("HeapAlloc", ctypes.c_void_p, [wintypes.HANDLE, wintypes.DWORD, ctypes.c_size_t])
HeapFree = _fn("HeapFree", wintypes.BOOL, [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p])


def _console_out():
    """The pseudoconsole screen, not an inherited stdout pipe."""
    # GENERIC_READ|GENERIC_WRITE, share read/write, OPEN_EXISTING.
    con = CreateFileW("CONOUT$", 0xC0000000, 0x3, None, 3, 0, None)
    invalid = ctypes.c_void_p(-1).value
    if con is None or int(con) == int(invalid or -1):
        return GetStdHandle(wintypes.DWORD(-11 & 0xFFFFFFFF)), "std"
    return con, "CONOUT$"


def report_size(watch: float) -> int:
    handle, handle_kind = _console_out()
    deadline = time.monotonic() + watch
    samples = []
    while True:
        info = CONSOLE_SCREEN_BUFFER_INFO()
        ok = bool(GetConsoleScreenBufferInfo(handle, ctypes.byref(info)))
        window = info.srWindow
        sample = {
            "ok": ok,
            "err": ctypes.get_last_error() if not ok else 0,
            "handle_kind": handle_kind,
            "stdout_handle": int(handle or 0),
            "isatty": sys.stdout.isatty(),
            "buffer": [info.dwSize.X, info.dwSize.Y],
            "cursor": [info.dwCursorPosition.X, info.dwCursorPosition.Y],
            "window": [window.Left, window.Top, window.Right, window.Bottom],
            "window_size": [window.Right - window.Left + 1, window.Bottom - window.Top + 1],
            "max_window": [info.dwMaximumWindowSize.X, info.dwMaximumWindowSize.Y],
            "LINES": os.environ.get("LINES"),
            "COLUMNS": os.environ.get("COLUMNS"),
            "TERM": os.environ.get("TERM"),
            "t": round(time.monotonic(), 3),
        }
        samples.append(sample)
        if watch <= 0 or time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    payload = json.dumps(samples if watch > 0 else samples[0])
    sys.stdout.write(payload + "\n")
    sys.stdout.flush()
    side = os.environ.get("PROBE_SIDE_FILE")
    if side:
        with open(side, "w", encoding="utf-8") as handle_out:
            handle_out.write(payload)
    return 0


def _pipe_pair():
    sa = SECURITY_ATTRIBUTES()
    sa.nLength = ctypes.sizeof(SECURITY_ATTRIBUTES)
    sa.bInheritHandle = True
    read = wintypes.HANDLE()
    write = wintypes.HANDLE()
    if not CreatePipe(ctypes.byref(read), ctypes.byref(write), ctypes.byref(sa), 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return read, write


def _write(handle, data: bytes) -> None:
    if not data:
        return
    buf = ctypes.create_string_buffer(data)
    written = wintypes.DWORD()
    WriteFile(handle, buf, len(data), ctypes.byref(written), None)


def _env_block(env: dict[str, str]) -> ctypes.Array:
    items = [f"{key}={value}" for key, value in env.items()]
    raw = ("\0".join(items) + "\0\0").encode("utf-16-le")
    buf = ctypes.create_string_buffer(raw)
    return buf


def _answer_queries(pending: bytearray, rows: int, cols: int) -> tuple[bytes, list[str]]:
    """Reply to host queries. Cursor report is 1;1. Size report uses the live grid."""
    replies = []
    notes = []
    text = bytes(pending)
    # Keep a short tail so a query split across reads still matches next time.
    consumed_until = 0
    i = 0
    while i < len(text):
        if text[i] != 0x1B or i + 1 >= len(text) or text[i + 1] != ord("["):
            i += 1
            continue
        end = text.find(b"\x1b", i + 2)
        # A query is short. If we have not seen a terminator and the tail is
        # still short, wait for more bytes.
        chunk = text[i:] if end < 0 else text[i:end]
        if end < 0 and len(chunk) < 24:
            break
        terminator_at = None
        for j in range(2, len(chunk)):
            if 0x40 <= chunk[j] <= 0x7E:
                terminator_at = j
                break
        if terminator_at is None:
            break
        seq = chunk[: terminator_at + 1]
        final = chr(seq[-1])
        body = seq[2:-1]
        reply = b""
        if final == "n" and body == b"6":
            reply = b"\x1b[1;1R"
            notes.append("dsr")
        elif final == "c" and body in (b"", b"0"):
            reply = b"\x1b[?64;1;2;6;9;15;22c"
            notes.append("da1")
        elif final == "c" and body in (b">", b">0"):
            reply = b"\x1b[>0;0;0c"
            notes.append("da2")
        elif final == "t" and body == b"18":
            reply = f"\x1b[8;{rows};{cols}t".encode("ascii")
            notes.append(f"size18:{rows}x{cols}")
        elif final == "t" and body == b"14":
            reply = f"\x1b[4;{rows * 16};{cols * 8}t".encode("ascii")
            notes.append("size14")
        elif final == "t" and body == b"16":
            reply = b"\x1b[6;16;8t"
            notes.append("cell16")
        if reply:
            replies.append(reply)
        consumed_until = i + terminator_at + 1
        i = consumed_until
    del pending[:consumed_until]
    return b"".join(replies), notes


def run_host(cmd: list[str], rows: int, cols: int, resize: tuple[int, int] | None, seconds: float, resize_at: float, cwd: str, env: dict[str, str], out_path: str, inject: bytes = b"", inject_at: float = 2.0) -> dict:
    in_read, in_write = _pipe_pair()
    out_read, out_write = _pipe_pair()
    hpcon = wintypes.HANDLE()
    hr = CreatePseudoConsole(COORD(cols, rows), in_read, out_write, 0, ctypes.byref(hpcon))
    if hr != 0:
        raise OSError(f"CreatePseudoConsole failed: HRESULT 0x{hr & 0xFFFFFFFF:08X}")
    CloseHandle(in_read)
    CloseHandle(out_write)
    SetHandleInformation(in_write, HANDLE_FLAG_INHERIT, 0)
    SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0)

    attr_size = ctypes.c_size_t(0)
    InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(attr_size))
    heap = GetProcessHeap()
    attr = HeapAlloc(heap, 0, attr_size.value)
    if not attr or not InitializeProcThreadAttributeList(attr, 1, 0, ctypes.byref(attr_size)):
        raise ctypes.WinError(ctypes.get_last_error())
    # lpValue is the HPCON itself (a pointer-sized handle), not a pointer to it.
    if not UpdateProcThreadAttribute(
        attr,
        0,
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
        ctypes.c_void_p(int(hpcon.value or 0)),
        ctypes.sizeof(ctypes.c_void_p),
        None,
        None,
    ):
        raise ctypes.WinError(ctypes.get_last_error())

    si = STARTUPINFOEXW()
    si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
    # Null std handles so the child is not stuck on the parent's redirected
    # stdout. The pseudoconsole attribute supplies the console.
    si.StartupInfo.dwFlags = 0x00000100  # STARTF_USESTDHANDLES
    si.StartupInfo.hStdInput = None
    si.StartupInfo.hStdOutput = None
    si.StartupInfo.hStdError = None
    si.lpAttributeList = attr
    pi = PROCESS_INFORMATION()
    cmdline = ctypes.create_unicode_buffer(subprocess_list2cmdline(cmd))
    env_buf = _env_block(env)
    created = CreateProcessW(
        None,
        cmdline,
        None,
        None,
        False,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
        ctypes.cast(env_buf, ctypes.c_void_p),
        cwd,
        ctypes.byref(si),
        ctypes.byref(pi),
    )
    if not created:
        err = ctypes.WinError(ctypes.get_last_error())
        DeleteProcThreadAttributeList(attr)
        ClosePseudoConsole(hpcon)
        raise err

    captured = bytearray()
    queries: list[str] = []
    lock = threading.Lock()
    stop = threading.Event()
    live = {"rows": rows, "cols": cols}

    def reader() -> None:
        carry = bytearray()
        buf = ctypes.create_string_buffer(65536)
        nread = wintypes.DWORD()
        while not stop.is_set():
            avail = wintypes.DWORD()
            if not PeekNamedPipe(out_read, None, 0, None, ctypes.byref(avail), None):
                break
            if avail.value == 0:
                time.sleep(0.02)
                continue
            if not ReadFile(out_read, buf, min(avail.value, 65536), ctypes.byref(nread), None):
                break
            if nread.value == 0:
                break
            chunk = buf.raw[: nread.value]
            with lock:
                captured.extend(chunk)
                rows_now, cols_now = live["rows"], live["cols"]
            carry.extend(chunk)
            reply, notes = _answer_queries(carry, rows_now, cols_now)
            if notes:
                with lock:
                    queries.extend(notes)
            if reply:
                _write(in_write, reply)

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    resize_done = False
    resize_at_byte = None
    inject_done = False
    inject_at_byte = None
    started = time.monotonic()
    while time.monotonic() - started < seconds:
        if inject and not inject_done and time.monotonic() - started >= inject_at:
            _write(in_write, inject)
            with lock:
                inject_at_byte = len(captured)
            inject_done = True
        if resize and not resize_done and time.monotonic() - started >= resize_at:
            new_rows, new_cols = resize
            ResizePseudoConsole(hpcon, COORD(new_cols, new_rows))
            with lock:
                live["rows"] = new_rows
                live["cols"] = new_cols
                resize_at_byte = len(captured)
            resize_done = True
        code = wintypes.DWORD()
        GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
        if code.value != STILL_ACTIVE:
            break
        time.sleep(0.05)
    # Ask an interactive child to leave, then terminate if it stays.
    _write(in_write, b"\x03")
    time.sleep(0.4)
    code = wintypes.DWORD()
    GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
    if code.value == STILL_ACTIVE:
        TerminateProcess(pi.hProcess, 1)
        GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
    stop.set()
    thread.join(timeout=1)
    CloseHandle(pi.hThread)
    CloseHandle(pi.hProcess)
    DeleteProcThreadAttributeList(attr)
    ClosePseudoConsole(hpcon)
    CloseHandle(in_write)
    CloseHandle(out_read)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "wb") as handle:
        handle.write(captured)
    return {
        "pid": int(pi.dwProcessId),
        "exit": int(code.value),
        "bytes": len(captured),
        "queries": queries,
        "out": out_path,
        "resized": resize_done,
        "resize_at_byte": resize_at_byte,
        "inject_at_byte": inject_at_byte,
    }


def subprocess_list2cmdline(parts: list[str]) -> str:
    quoted = []
    for part in parts:
        if part == "" or any(ch in part for ch in " \t\""):
            quoted.append('"' + part.replace('"', '\\"') + '"')
        else:
            quoted.append(part)
    return " ".join(quoted)


def main() -> int:
    if "--report-size" in sys.argv:
        watch = 0.0
        if "--watch" in sys.argv:
            watch = float(sys.argv[sys.argv.index("--watch") + 1])
        return report_size(watch)

    parser = argparse.ArgumentParser()
    parser.add_argument("--run", action="store_true")
    parser.add_argument("--rows", type=int, required=True)
    parser.add_argument("--cols", type=int, required=True)
    parser.add_argument("--resize", default="")
    parser.add_argument("--resize-at", type=float, default=1.0)
    parser.add_argument("--seconds", type=float, default=2.5)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--cmd", required=True, help="JSON list of argv")
    parser.add_argument("--env-lines", default="")
    parser.add_argument("--env-columns", default="")
    parser.add_argument("--inject", default="", help="Raw text written to the pty once, for a host key such as the trust prompt")
    parser.add_argument("--inject-at", type=float, default=2.0)
    args = parser.parse_args()
    resize = None
    if args.resize:
        rows_s, cols_s = args.resize.split(",")
        resize = (int(rows_s), int(cols_s))
    env = {key: value for key, value in os.environ.items() if key.upper() not in {"LINES", "COLUMNS"}}
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    if args.env_lines:
        env["LINES"] = args.env_lines
    if args.env_columns:
        env["COLUMNS"] = args.env_columns
    cmd = json.loads(args.cmd)
    meta = run_host(
        cmd,
        args.rows,
        args.cols,
        resize,
        args.seconds,
        args.resize_at,
        args.cwd,
        env,
        args.out,
        inject=args.inject.encode("utf-8"),
        inject_at=args.inject_at,
    )
    sys.stdout.write(json.dumps(meta) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
