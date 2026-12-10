"""Copy a PTY capture and strip home paths, emails, and token-like blobs.

Escape sequences are kept. The replacement home path is the same shape so
cursor math in the diagnosis still matches the bytes.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

HOME_MARK = b"C:\\Users\\redacted"
PATTERNS = [
    re.compile(rb"(?i)[A-Z]:\\Users\\[^\\\x00-\x1f]+"),
    re.compile(rb"(?i)[A-Z]:/Users/[^/\x00-\x1f]+"),
    re.compile(rb"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}"),
    re.compile(rb"(?i)(?:sk-|xai-)[A-Za-z0-9_\-]{8,}"),
    re.compile(rb"[A-Za-z0-9+/]{40,}={0,2}"),
]


def redact(data: bytes) -> bytes:
    def home(match: re.Match[bytes]) -> bytes:
        raw = match.group(0)
        return HOME_MARK if b"/" not in raw else b"C:/Users/redacted"

    data = PATTERNS[0].sub(home, data)
    data = PATTERNS[1].sub(lambda _m: b"C:/Users/redacted", data)
    for pattern in PATTERNS[2:]:
        data = pattern.sub(b"<redacted>", data)
    return data


def main() -> int:
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(redact(src.read_bytes()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
