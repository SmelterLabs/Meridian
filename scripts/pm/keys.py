"""Send raw keys to a seat's tile. Usage: keys.py [--project <folder>] w3 "<escaped string>"  e.g. "\\x1b" or "4" or "\\r"."""
import sys

from _bridge import call, parse_project, sessions
from activity import one_session

project, args = parse_project(sys.argv[1:])
seat, data = args[0], args[1].encode().decode("unicode_escape")
live = sessions(timeout=15)
sid = one_session(live, seat, project)
call("POST", "/pty/write", {"id": sid, "data": data, "viewer": "pm-automation"})
print("sent", repr(data), "to", seat)
