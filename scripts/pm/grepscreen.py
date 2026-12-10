import base64
import re
import sys

from _bridge import ANSI, call, matching_sessions, parse_project

project, args = parse_project(sys.argv[1:])
seat, words = args[0], args[1:]
# The Runtime sends replay buffers only when asked; a plain listing has no bufferB64.
data = call("GET", "/pty/list_sessions?buffers=1", timeout=10)
live = data if isinstance(data, list) else (data or {}).get("sessions") or []
for s in matching_sessions(live, seat, project):
    raw = base64.b64decode(s.get("bufferB64") or "").decode("utf-8", "replace")
    text = ANSI.sub(" ", raw)
    text = re.sub(r"[⬝■]+", "", text)
    text = re.sub(r"\s{2,}", " ", text)
    for w in words:
        idx = [m.start() for m in re.finditer(re.escape(w), text)]
        print(f"{w!r}: {len(idx)} hits")
    print("--- tail (last 1500 chars, whitespace collapsed):")
    print(text[-1500:])
