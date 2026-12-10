from _bridge import sessions

items = sessions(timeout=5)
print("total sessions:", len(items))
for s in items:
    if not isinstance(s, dict):
        continue
    folder = s.get("folder") or s.get("cwd") or ""
    if "atlas" in folder.lower():
        keep = {k: s.get(k) for k in ("id", "folder", "harness", "model", "alive", "status", "seat_role", "seatRole", "profile_id", "account_id", "started_at", "startedAt") if k in s}
        print(" ", keep)
