"""Pull viewport-relevant escape sequences out of a captured PTY log.

Prints JSON. Does not print the captured screen text.
"""

from __future__ import annotations

import json
import re
import sys

DECSTBM = re.compile(rb"\x1b\[([0-9;]*)r")
CUP = re.compile(rb"\x1b\[(\d*)(?:;(\d*))?H")
VPA = re.compile(rb"\x1b\[(\d+)d")
ALT = re.compile(rb"\x1b\[\?(1049|1047|47|1048)[hl]")
MODE = re.compile(rb"\x1b\[\?([0-9;]+)[hl]")


def summarize(data: bytes) -> dict:
    regions = []
    for match in DECSTBM.finditer(data):
        body = match.group(1).decode("ascii")
        # SGR and other CSI never end in 'r' with only digits. A '?' would
        # have failed the character class. Empty body resets the region.
        if ";" in body:
            top, bottom = body.split(";", 1)
        elif body == "":
            top, bottom = "", ""
        else:
            top, bottom = body, ""
        regions.append({"top": int(top) if top else None, "bottom": int(bottom) if bottom else None})
    cups = []
    max_row = 0
    max_col = 0
    for match in CUP.finditer(data):
        row = int(match.group(1) or b"1")
        col = int(match.group(2) or b"1")
        cups.append([row, col])
        max_row = max(max_row, row)
        max_col = max(max_col, col)
    for match in VPA.finditer(data):
        max_row = max(max_row, int(match.group(1)))
    alts = [match.group(0).decode("ascii").replace("\x1b", "ESC") for match in ALT.finditer(data)]
    private = sorted({match.group(1).decode("ascii") for match in MODE.finditer(data)})
    return {
        "bytes": len(data),
        "decstbm": regions,
        "decstbm_last": regions[-1] if regions else None,
        "decstbm_distinct": [dict(item) for item in {tuple(sorted(region.items())) for region in regions}],
        "cup_count": len(cups),
        "max_cup_row": max_row,
        "max_cup_col": max_col,
        "alt_screen": alts,
        "private_modes": private[:40],
    }


def main() -> int:
    path = sys.argv[1]
    with open(path, "rb") as handle:
        data = handle.read()
    sys.stdout.write(json.dumps(summarize(data), indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
