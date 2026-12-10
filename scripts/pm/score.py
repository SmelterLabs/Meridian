#!/usr/bin/env python3
"""PM model performance record validation, append, supersession resolution, and aggregates.

Schema: meridian-model-performance/v1
Canonical dataset: docs/model-performance.jsonl

Usage:
    python scripts/pm/score.py validate <jsonl>
    python scripts/pm/score.py append <jsonl> --record <json-file> [--project <folder>]
    python scripts/pm/score.py resolve <jsonl>
    python scripts/pm/score.py summary <jsonl> [--json]
"""
import argparse
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import re
import sys

UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
ISO_UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$")

RECORD_TYPES = {"assessment", "correction"}
ROLES = {"implementer", "reviewer", "pm"}
CATEGORIES = {"bugfix", "feature", "refactor", "tests", "docs", "investigation", "integration"}
DIFFICULTIES = {"small", "medium", "large"}
CONFIDENCES = {"observed", "launch-only", "requested-only", "unknown", "mixed"}
OUTCOMES = {"clean", "accepted", "re-kicked", "parked", "salvaged", "good-judgment", "failed", "spec-error"}
ATTRIBUTIONS = {"model", "pm-spec", "pm-review", "provider", "infrastructure", "mixed", "none", "unknown"}
EVIDENCE_KINDS = {"test", "diff", "behavior", "commit", "review", "provider", "other"}
DIMENSIONS = ("correctness", "validation", "maintainability", "scope", "reporting")
DIMENSION_WEIGHTS = {
    "correctness": 0.4,
    "validation": 0.2,
    "maintainability": 0.2,
    "scope": 0.1,
    "reporting": 0.1,
}


@contextmanager
def file_lock(fd, exclusive=True):
    """Platform-safe file locking (msvcrt on Windows, fcntl on POSIX)."""
    try:
        import msvcrt
        fd.seek(0)
        mode = msvcrt.LK_LOCK if exclusive else msvcrt.LK_RLCK
        msvcrt.locking(fd.fileno(), mode, 1)
        try:
            yield
        finally:
            try:
                fd.seek(0)
                msvcrt.locking(fd.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
    except ImportError:
        import fcntl
        mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        fcntl.flock(fd.fileno(), mode)
        try:
            yield
        finally:
            try:
                fcntl.flock(fd.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass


def is_iso_timestamp(val):
    if not isinstance(val, str) or not ISO_UTC_RE.match(val):
        return False
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
        return dt.tzinfo is not None
    except (ValueError, TypeError):
        return False


def validate_record_dict(r, line_num=None):
    """Validate a parsed JSON dict against meridian-model-performance/v1.
    Returns a list of error strings (empty if valid).
    """
    prefix = f"Line {line_num}: " if line_num is not None else ""
    errors = []

    if not isinstance(r, dict):
        return [f"{prefix}Record must be a JSON object"]

    # schemaVersion
    if r.get("schemaVersion") != 1 or isinstance(r.get("schemaVersion"), bool):
        errors.append(f"{prefix}schemaVersion must be integer 1")

    # recordId
    rec_id = r.get("recordId")
    if not isinstance(rec_id, str) or not UUID_RE.match(rec_id):
        errors.append(f"{prefix}recordId must be a valid UUID string")

    # recordType
    rec_type = r.get("recordType")
    if not isinstance(rec_type, str) or rec_type not in RECORD_TYPES:
        errors.append(f"{prefix}recordType must be 'assessment' or 'correction'")

    # recordedAt
    if not is_iso_timestamp(r.get("recordedAt")):
        errors.append(f"{prefix}recordedAt must be a valid ISO-8601 timestamp string with explicit timezone")

    # supersedes
    supersedes = r.get("supersedes")
    if rec_type == "assessment":
        if supersedes is not None:
            errors.append(f"{prefix}supersedes must be null for assessment records")
    elif rec_type == "correction":
        if not isinstance(supersedes, str) or not UUID_RE.match(supersedes):
            errors.append(f"{prefix}supersedes must be a valid UUID string for correction records")

    # projectKey, plan, sliceId
    for k in ("projectKey", "plan", "sliceId"):
        v = r.get(k)
        if not isinstance(v, str) or not v.strip():
            errors.append(f"{prefix}{k} must be a non-empty string")

    # attempt
    attempt = r.get("attempt")
    if not isinstance(attempt, int) or isinstance(attempt, bool) or attempt < 1:
        errors.append(f"{prefix}attempt must be a positive integer (>= 1)")

    # role, category, difficulty
    role = r.get("role")
    if not isinstance(role, str) or role not in ROLES:
        errors.append(f"{prefix}role must be one of {sorted(ROLES)}")
    cat = r.get("category")
    if not isinstance(cat, str) or cat not in CATEGORIES:
        errors.append(f"{prefix}category must be one of {sorted(CATEGORIES)}")
    diff = r.get("difficulty")
    if not isinstance(diff, str) or diff not in DIFFICULTIES:
        errors.append(f"{prefix}difficulty must be one of {sorted(DIFFICULTIES)}")

    # seatId, sessionId, taskId
    for k in ("seatId", "sessionId", "taskId"):
        v = r.get(k)
        if v is not None and not isinstance(v, str):
            errors.append(f"{prefix}{k} must be string or null")

    # harness, requestedModel, launchedModel, observedModel
    for k in ("harness", "requestedModel", "launchedModel", "observedModel"):
        v = r.get(k)
        if v is not None and not isinstance(v, str):
            errors.append(f"{prefix}{k} must be string or null")

    # modelEvidence
    me = r.get("modelEvidence")
    if not isinstance(me, list):
        errors.append(f"{prefix}modelEvidence must be a list")
    else:
        for i, item in enumerate(me):
            if not isinstance(item, dict) or not isinstance(item.get("kind"), str) or not isinstance(item.get("ref"), str):
                errors.append(f"{prefix}modelEvidence[{i}] must be an object with string 'kind' and 'ref'")

    # modelConfidence
    mc = r.get("modelConfidence")
    if not isinstance(mc, str) or mc not in CONFIDENCES:
        errors.append(f"{prefix}modelConfidence must be one of {sorted(CONFIDENCES)}")

    # baseSha, mergeSha
    for k in ("baseSha", "mergeSha"):
        v = r.get(k)
        if v is not None and not isinstance(v, str):
            errors.append(f"{prefix}{k} must be string or null")

    # candidateShas
    cs = r.get("candidateShas")
    if not isinstance(cs, list) or not all(isinstance(s, str) for s in cs):
        errors.append(f"{prefix}candidateShas must be a list of strings")

    # startedAt, submittedAt, reviewedAt, acceptedAt
    for k in ("startedAt", "submittedAt", "reviewedAt", "acceptedAt"):
        v = r.get(k)
        if v is not None and not is_iso_timestamp(v):
            errors.append(f"{prefix}{k} must be a valid ISO-8601 timestamp string with explicit timezone or null")

    # outcome
    outc = r.get("outcome")
    if not isinstance(outc, str) or outc not in OUTCOMES:
        errors.append(f"{prefix}outcome must be one of {sorted(OUTCOMES)}")

    # accepted, firstPass
    for k in ("accepted", "firstPass"):
        v = r.get(k)
        if v is not None and not isinstance(v, bool):
            errors.append(f"{prefix}{k} must be boolean or null")

    # sendBacks
    sb = r.get("sendBacks")
    if not isinstance(sb, int) or isinstance(sb, bool) or sb < 0:
        errors.append(f"{prefix}sendBacks must be a non-negative integer (>= 0)")

    # pmTakeover
    if not isinstance(r.get("pmTakeover"), bool):
        errors.append(f"{prefix}pmTakeover must be a boolean")

    # failureAttribution
    fa = r.get("failureAttribution")
    if not isinstance(fa, str) or fa not in ATTRIBUTIONS:
        errors.append(f"{prefix}failureAttribution must be one of {sorted(ATTRIBUTIONS)}")

    # rubricVersion
    if r.get("rubricVersion") != 1 or isinstance(r.get("rubricVersion"), bool):
        errors.append(f"{prefix}rubricVersion must be integer 1")

    # scores
    scores = r.get("scores")
    if not isinstance(scores, dict):
        errors.append(f"{prefix}scores must be an object with keys {DIMENSIONS}")
    else:
        for dim in DIMENSIONS:
            if dim not in scores:
                errors.append(f"{prefix}scores.{dim} is missing (must be integer 1-5 or null)")
            else:
                val = scores[dim]
                if val is not None:
                    if not isinstance(val, int) or isinstance(val, bool) or val < 1 or val > 5:
                        errors.append(f"{prefix}scores.{dim} must be integer 1-5 or null")

    # scoreRationale
    sr = r.get("scoreRationale")
    if not isinstance(sr, dict):
        errors.append(f"{prefix}scoreRationale must be an object with keys {DIMENSIONS}")
    else:
        for dim in DIMENSIONS:
            if dim not in sr:
                errors.append(f"{prefix}scoreRationale.{dim} is missing (must be string or null)")
            else:
                val = sr[dim]
                if val is not None and not isinstance(val, str):
                    errors.append(f"{prefix}scoreRationale.{dim} must be string or null")

    # reviewer
    rev = r.get("reviewer")
    if not isinstance(rev, dict):
        errors.append(f"{prefix}reviewer must be an object with agent, harness, model")
    else:
        for k in ("agent", "harness", "model"):
            v = rev.get(k)
            if v is not None and not isinstance(v, str):
                errors.append(f"{prefix}reviewer.{k} must be string or null")

    # evidence
    ev = r.get("evidence")
    if not isinstance(ev, list):
        errors.append(f"{prefix}evidence must be a list")
    else:
        for i, item in enumerate(ev):
            if not isinstance(item, dict):
                errors.append(f"{prefix}evidence[{i}] must be an object")
                continue
            item_kind = item.get("kind")
            if not isinstance(item_kind, str) or item_kind not in EVIDENCE_KINDS:
                errors.append(f"{prefix}evidence[{i}].kind must be one of {sorted(EVIDENCE_KINDS)}")
            if not isinstance(item.get("ref"), str) or not isinstance(item.get("summary"), str):
                errors.append(f"{prefix}evidence[{i}] must have string 'ref' and 'summary'")

    # summary
    if not isinstance(r.get("summary"), str):
        errors.append(f"{prefix}summary must be a string")

    # limitations
    lim = r.get("limitations")
    if not isinstance(lim, list) or not all(isinstance(s, str) for s in lim):
        errors.append(f"{prefix}limitations must be a list of strings")

    # usageRefs, contributionRefs
    for k in ("usageRefs", "contributionRefs"):
        if not isinstance(r.get(k), list):
            errors.append(f"{prefix}{k} must be a list")

    return errors


def read_and_validate_file(file_path):
    """Reads a JSONL file, validates each row, and checks duplicate IDs.
    Returns: (records, errors, torn_tail)
      records: list of (record_dict, line_num)
      errors: list of error strings
      torn_tail: boolean indicating if EOF was hit mid-record
    """
    records = []
    errors = []
    seen_ids = {}
    torn_tail = False

    path = Path(file_path)
    if not path.exists():
        return [], [f"File not found: {file_path}"], False

    with open(path, "r", encoding="utf-8") as f:
        lines = f.readlines()

    last_non_empty_line_num = -1
    for idx in range(len(lines) - 1, -1, -1):
        if lines[idx].strip():
            last_non_empty_line_num = idx + 1
            break

    for line_num, raw_line in enumerate(lines, 1):
        line = raw_line.strip()
        if not line:
            continue

        try:
            r = json.loads(line)
        except json.JSONDecodeError as err:
            is_last = (line_num == last_non_empty_line_num)
            err_msg = f"Line {line_num}: Torn tail / incomplete JSON record: {err}" if is_last else f"Line {line_num}: Invalid JSON syntax: {err}"
            errors.append(err_msg)
            if is_last:
                torn_tail = True
            continue

        row_errors = validate_record_dict(r, line_num=line_num)
        if row_errors:
            errors.extend(row_errors)
        else:
            rec_id = r["recordId"]
            if rec_id in seen_ids:
                errors.append(f"Line {line_num}: Duplicate recordId '{rec_id}' (first seen at line {seen_ids[rec_id]})")
            else:
                seen_ids[rec_id] = line_num
                records.append((r, line_num))

    return records, errors, torn_tail


def resolve_supersessions(records):
    """Resolves supersession chains.
    records: list of record dicts.
    Returns: (active_records, conflicts, errors)
      active_records: list of active resolved record dicts
      conflicts: list of conflict description dicts
      errors: list of error strings (e.g. cycles, missing targets)
    """
    by_id = {r["recordId"]: r for r in records}
    superseded_by = {}  # target_id -> list of correction recordIds
    errors = []
    conflicts = []

    for r in records:
        target = r.get("supersedes")
        if target:
            if target not in by_id:
                errors.append(f"Correction {r['recordId']} supersedes unknown record {target}")
            superseded_by.setdefault(target, []).append(r["recordId"])

    # Check for concurrent conflicts (multiple corrections superseding the same target)
    for target, superseding_ids in superseded_by.items():
        if len(superseding_ids) > 1:
            conflicts.append({
                "targetId": target,
                "supersedingIds": superseding_ids,
                "message": f"Conflicting concurrent corrections {superseding_ids} supersede record {target}",
            })

    # Detect cycles by walking supersedes pointers
    for r in records:
        visited = set()
        curr = r["recordId"]
        chain = [curr]
        while curr in by_id and by_id[curr].get("supersedes"):
            visited.add(curr)
            curr = by_id[curr]["supersedes"]
            chain.append(curr)
            if curr in visited:
                errors.append(f"Cycle detected in supersession chain: {' -> '.join(chain)}")
                break

    if errors:
        return [], conflicts, errors

    # Active records: records that are not in superseded_by
    active = [r for r in records if r["recordId"] not in superseded_by]
    return active, conflicts, []


def cmd_validate(args):
    """Validate JSONL file syntax, schema, torn tail, duplicate IDs, cycles and concurrent conflicts."""
    records_with_lines, errors, _ = read_and_validate_file(args.jsonl)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1

    records = [r for r, _ in records_with_lines]
    active, conflicts, resolve_errors = resolve_supersessions(records)

    if conflicts:
        for c in conflicts:
            print(f"Validation failure: {c['message']}", file=sys.stderr)
    if resolve_errors:
        for err in resolve_errors:
            print(f"Validation failure: {err}", file=sys.stderr)

    if conflicts or resolve_errors:
        return 1

    print(f"Valid: {len(records)} records in {args.jsonl}")
    return 0


def cmd_append(args):
    """Append a validated record to JSONL with atomic locking and torn-tail preservation."""
    rec_path = Path(args.record)
    if not rec_path.exists():
        print(f"Record file not found: {args.record}", file=sys.stderr)
        return 1

    try:
        with open(rec_path, "r", encoding="utf-8") as f:
            new_rec = json.load(f)
    except Exception as err:
        print(f"Failed to read record file {args.record}: {err}", file=sys.stderr)
        return 1

    rec_errors = validate_record_dict(new_rec)
    if rec_errors:
        for err in rec_errors:
            print(f"Invalid record: {err}", file=sys.stderr)
        return 1

    target_path = Path(os.path.abspath(args.jsonl))

    # Path safety: resolve target's nearest existing ancestor with realpath and ensure it sits within project root BEFORE mkdir
    project_root = getattr(args, "project", None)
    if not project_root:
        try:
            resolved_parent = target_path.parent
            if resolved_parent.name == "docs":
                project_root = resolved_parent.parent
            else:
                project_root = Path.cwd()
        except Exception:
            project_root = Path.cwd()

    try:
        real_root = os.path.realpath(project_root)

        # Find nearest existing ancestor
        curr = target_path
        while not curr.exists() and curr != curr.parent:
            curr = curr.parent

        real_ancestor = os.path.realpath(curr)
        rel_ancestor = os.path.relpath(real_ancestor, real_root)
        if rel_ancestor.startswith("..") or os.path.isabs(rel_ancestor):
            print(f"Path escape rejected: target '{args.jsonl}' ancestor resolves to '{real_ancestor}', outside project root '{real_root}'", file=sys.stderr)
            return 1

        # Check simulated path for missing nested dirs
        remaining = target_path.relative_to(curr)
        simulated_target = os.path.join(real_ancestor, *remaining.parts) if remaining.parts else real_ancestor
        rel_target = os.path.relpath(simulated_target, real_root)
        if rel_target.startswith("..") or os.path.isabs(rel_target):
            print(f"Path escape rejected: target '{args.jsonl}' resolves to '{simulated_target}', outside project root '{real_root}'", file=sys.stderr)
            return 1
    except Exception as err:
        print(f"Path safety error: {err}", file=sys.stderr)
        return 1

    # Containment verified: now safe to make directories
    target_path.parent.mkdir(parents=True, exist_ok=True)

    # Append atomicity: take the lock BEFORE checking existence/opening target_path
    lock_file_path = target_path.with_suffix(target_path.suffix + ".lock")
    with open(lock_file_path, "a+", encoding="utf-8") as lock_file:
        with file_lock(lock_file, exclusive=True):
            # Never open with truncation; use a+
            with open(target_path, "a+", encoding="utf-8") as f:
                f.seek(0)
                existing_content = f.read()

                # Check existing file for torn tail or errors
                if existing_content.strip():
                    lines = existing_content.splitlines()
                    seen_ids = set()
                    for idx, line in enumerate(lines, 1):
                        line_str = line.strip()
                        if not line_str:
                            continue
                        try:
                            row = json.loads(line_str)
                        except json.JSONDecodeError as err:
                            print(f"Line {idx}: Torn tail / malformed existing record in {args.jsonl}: {err}", file=sys.stderr)
                            print("Refusing to append to corrupted file; preserving existing bytes.", file=sys.stderr)
                            return 1

                        row_errs = validate_record_dict(row, line_num=idx)
                        if row_errs:
                            for e in row_errs:
                                print(e, file=sys.stderr)
                            print("Refusing to append: existing file has schema errors.", file=sys.stderr)
                            return 1

                        rid = row.get("recordId")
                        if rid in seen_ids:
                            print(f"Line {idx}: Duplicate recordId '{rid}' in existing file.", file=sys.stderr)
                            return 1
                        seen_ids.add(rid)

                    if new_rec["recordId"] in seen_ids:
                        print(f"Refusing to append: recordId '{new_rec['recordId']}' already exists in {args.jsonl}.", file=sys.stderr)
                        return 1

                # Seek to end and append
                f.seek(0, os.SEEK_END)
                prefix = ""
                if existing_content and not existing_content.endswith("\n"):
                    prefix = "\n"

                serialized = json.dumps(new_rec, ensure_ascii=False)
                f.write(f"{prefix}{serialized}\n")
                f.flush()
                try:
                    os.fsync(f.fileno())
                except OSError:
                    pass

    print(f"Appended record {new_rec['recordId']} to {args.jsonl}")
    return 0


def cmd_resolve(args):
    """Resolve supersedes chains, reject duplicate IDs and cycles, surface conflicts."""
    records_with_lines, errors, _ = read_and_validate_file(args.jsonl)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1

    records = [r for r, _ in records_with_lines]
    active, conflicts, resolve_errors = resolve_supersessions(records)

    if conflicts:
        for c in conflicts:
            print(f"Conflict: {c['message']}", file=sys.stderr)

    if resolve_errors:
        for err in resolve_errors:
            print(err, file=sys.stderr)
        return 1

    for r in active:
        print(json.dumps(r, ensure_ascii=False))
    return 0


def calculate_aggregates(active_records):
    """Compute aggregates grouped by (observed_model, harness, role).
    Records without observedModel are grouped under 'unattributed'.
    Returns list of group summary dictionaries.
    """
    groups = {}
    for r in active_records:
        obs = r.get("observedModel")
        model = obs if (obs and isinstance(obs, str) and obs.strip()) else "unattributed"
        harness = r.get("harness") or "unknown"
        role = r.get("role") or "unknown"
        key = (model, harness, role)
        groups.setdefault(key, []).append(r)

    results = []
    for (model, harness, role), rows in sorted(groups.items()):
        attempts = len(rows)
        accepted = sum(1 for r in rows if r.get("accepted") is True)

        # Exclude nulls from first-pass rate denominator
        known_first_pass = [r for r in rows if r.get("firstPass") is not None]
        first_pass_known = len(known_first_pass)
        first_pass = sum(1 for r in known_first_pass if r.get("firstPass") is True)
        first_pass_rate = round(first_pass / first_pass_known, 4) if first_pass_known > 0 else None

        send_backs = sum(r.get("sendBacks", 0) for r in rows)
        takeovers = sum(1 for r in rows if r.get("pmTakeover") is True)

        # Dimension means only when ALL 5 dimensions are present (non-null)
        rated = [
            r for r in rows
            if r.get("scores") and all(r["scores"].get(dim) is not None for dim in DIMENSIONS)
        ]

        if rated:
            n = len(rated)
            dim_means = {
                dim: round(sum(r["scores"][dim] for r in rated) / n, 2)
                for dim in DIMENSIONS
            }
            weighted_overall = round(
                sum(
                    sum(r["scores"][dim] * DIMENSION_WEIGHTS[dim] for dim in DIMENSIONS)
                    for r in rated
                ) / n,
                2
            )
            dim_means["overall"] = weighted_overall
        else:
            dim_means = None

        # smallSample is based on fully rated records (< 5), not attempts
        small_sample = len(rated) < 5

        results.append({
            "model": model,
            "harness": harness,
            "role": role,
            "attempts": attempts,
            "accepted": accepted,
            "firstPass": first_pass,
            "firstPassKnown": first_pass_known,
            "firstPassRate": first_pass_rate,
            "sendBacks": send_backs,
            "takeovers": takeovers,
            "ratedAttempts": len(rated),
            "smallSample": small_sample,
            "dimensionMeans": dim_means,
        })

    return results


def cmd_summary(args):
    """Summarize performance by observed model, harness, and role."""
    records_with_lines, errors, _ = read_and_validate_file(args.jsonl)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1

    records = [r for r, _ in records_with_lines]
    active, conflicts, resolve_errors = resolve_supersessions(records)

    if conflicts:
        for c in conflicts:
            print(f"Warning: {c['message']}", file=sys.stderr)

    if resolve_errors:
        for err in resolve_errors:
            print(err, file=sys.stderr)
        return 1

    summaries = calculate_aggregates(active)

    if getattr(args, "json", False):
        print(json.dumps(summaries, indent=2))
        return 0

    print(f"Model Performance Summary ({len(active)} active resolved records)")
    print("=" * 80)
    for s in summaries:
        flag = " [SMALL SAMPLE <5 rated]" if s["smallSample"] else ""
        print(f"Group: {s['model']} / {s['harness']} / {s['role']}{flag}")
        fp_str = f"{s['firstPassRate'] * 100:.1f}% ({s['firstPass']}/{s['firstPassKnown']})" if s["firstPassRate"] is not None else "N/A"
        print(f"  Attempts: {s['attempts']} | Accepted: {s['accepted']} | First-Pass: {s['firstPass']} ({fp_str})")
        print(f"  Send-Backs: {s['sendBacks']} | PM Takeovers: {s['takeovers']}")
        if s["dimensionMeans"]:
            dm = s["dimensionMeans"]
            print(f"  Dimension Means (rated n={s['ratedAttempts']}):")
            print(f"    Correctness: {dm['correctness']} | Validation: {dm['validation']} | Maintainability: {dm['maintainability']}")
            print(f"    Scope: {dm['scope']} | Reporting: {dm['reporting']} | Overall: {dm['overall']}")
        else:
            print("  Dimension Means: null (no complete dimension records)")
        print("-" * 80)

    return 0


def main():
    parser = argparse.ArgumentParser(description="PM Model Performance Record Helper")
    subparsers = parser.add_subparsers(dest="command", required=True)

    # validate
    val_p = subparsers.add_parser("validate", help="Validate a JSONL records file")
    val_p.add_argument("jsonl", help="Path to JSONL file")

    # append
    app_p = subparsers.add_parser("append", help="Append a record to a JSONL file")
    app_p.add_argument("jsonl", help="Path to JSONL file")
    app_p.add_argument("--record", required=True, help="Path to JSON file containing new record")
    app_p.add_argument("--project", default=None, help="Project root directory for path safety verification")

    # resolve
    res_p = subparsers.add_parser("resolve", help="Resolve supersession chains and output active JSONL")
    res_p.add_argument("jsonl", help="Path to JSONL file")

    # summary
    sum_p = subparsers.add_parser("summary", help="Aggregate metrics per model/harness/role")
    sum_p.add_argument("jsonl", help="Path to JSONL file")
    sum_p.add_argument("--json", action="store_true", help="Output summary as JSON")

    args = parser.parse_args()

    if args.command == "validate":
        sys.exit(cmd_validate(args))
    elif args.command == "append":
        sys.exit(cmd_append(args))
    elif args.command == "resolve":
        sys.exit(cmd_resolve(args))
    elif args.command == "summary":
        sys.exit(cmd_summary(args))


if __name__ == "__main__":
    main()
