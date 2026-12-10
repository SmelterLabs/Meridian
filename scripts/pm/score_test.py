"""Unit tests for scripts/pm/score.py."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from score import (
    calculate_aggregates,
    cmd_append,
    cmd_validate,
    read_and_validate_file,
    resolve_supersessions,
    validate_record_dict,
)
import score


class TestScoreValidation(unittest.TestCase):
    def setUp(self):
        self.fixtures_dir = Path(__file__).resolve().parent.parent.parent / "apps" / "bridge" / "src" / "insights" / "fixtures"
        explicit_path = os.environ.get("MERIDIAN_MODEL_PERFORMANCE_JSONL")
        if explicit_path:
            self.real_dataset = Path(explicit_path)
        else:
            self.real_dataset = Path(__file__).resolve().parent.parent.parent / "docs" / "model-performance.jsonl"

    def test_real_dataset_is_valid(self):
        if not self.real_dataset.exists():
            self.skipTest("no score record here: git ignores it, so only the main checkout has one")
        records, errors, torn_tail = read_and_validate_file(self.real_dataset)
        self.assertFalse(torn_tail)
        self.assertEqual(errors, [])
        self.assertGreater(len(records), 0)

        class Args:
            jsonl = str(self.real_dataset)

        self.assertEqual(cmd_validate(Args()), 0)

    def test_valid_fixture(self):
        records, errors, torn_tail = read_and_validate_file(self.fixtures_dir / "valid.jsonl")
        self.assertFalse(torn_tail)
        self.assertEqual(errors, [])
        self.assertEqual(len(records), 3)

    def test_validate_fails_on_cycle(self):
        class Args:
            jsonl = str(self.fixtures_dir / "cycle.jsonl")

        self.assertEqual(cmd_validate(Args()), 1)

    def test_validate_fails_on_concurrent_conflict(self):
        class Args:
            jsonl = str(self.fixtures_dir / "concurrent-conflict.jsonl")

        self.assertEqual(cmd_validate(Args()), 1)

    def test_duplicate_id_fixture(self):
        records, errors, _ = read_and_validate_file(self.fixtures_dir / "duplicate-id.jsonl")
        self.assertTrue(any("Duplicate recordId" in e for e in errors))

    def test_torn_tail_fixture(self):
        records, errors, torn_tail = read_and_validate_file(self.fixtures_dir / "torn-tail.jsonl")
        self.assertTrue(torn_tail)
        self.assertTrue(any("Torn tail" in e or "Invalid JSON" in e for e in errors))

    def test_invalid_timestamps_fixture(self):
        records, errors, _ = read_and_validate_file(self.fixtures_dir / "invalid-timestamps.jsonl")
        self.assertEqual(len(records), 0)
        self.assertEqual(len(errors), 2)
        self.assertTrue(all("recordedAt must be a valid ISO-8601 timestamp" in e for e in errors))

    def test_assessment_must_not_have_supersedes(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())
        rec["supersedes"] = "00000000-0000-0000-0000-000000000099"
        errs = validate_record_dict(rec)
        self.assertTrue(any("supersedes must be null for assessment" in e for e in errs))

    def test_correction_must_have_valid_supersedes_uuid(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            lines = f.readlines()
        rec = json.loads(lines[2])
        self.assertEqual(rec["recordType"], "correction")
        rec["supersedes"] = None
        errs = validate_record_dict(rec)
        self.assertTrue(any("supersedes must be a valid UUID string for correction" in e for e in errs))

    def test_invalid_scores(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())
        rec["scores"]["correctness"] = 6
        errs = validate_record_dict(rec)
        self.assertTrue(any("scores.correctness must be integer 1-5" in e for e in errs))

    def test_missing_score_dimension(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())
        del rec["scores"]["reporting"]
        errs = validate_record_dict(rec)
        self.assertTrue(any("scores.reporting is missing" in e for e in errs))

    def test_missing_score_rationale_dimension(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())
        del rec["scoreRationale"]["scope"]
        errs = validate_record_dict(rec)
        self.assertTrue(any("scoreRationale.scope is missing" in e for e in errs))

    def test_malformed_enum_types_do_not_throw(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())
        rec["recordType"] = []
        rec["category"] = {}
        rec["role"] = 123
        rec["difficulty"] = ["small"]
        rec["outcome"] = None
        rec["modelConfidence"] = []
        rec["failureAttribution"] = False
        errs = validate_record_dict(rec)
        self.assertGreater(len(errs), 0)

    def test_strict_iso_timestamps(self):
        with open(self.fixtures_dir / "valid.jsonl", "r", encoding="utf-8") as f:
            rec = json.loads(f.readline())

        # Date only
        rec["recordedAt"] = "10/03/2026"
        self.assertTrue(any("recordedAt must be a valid ISO-8601" in e for e in validate_record_dict(rec)))

        # Timezone-less
        rec["recordedAt"] = "2026-10-03T12:00:00"
        self.assertTrue(any("recordedAt must be a valid ISO-8601" in e for e in validate_record_dict(rec)))

        # Valid with UTC Z
        rec["recordedAt"] = "2026-10-03T12:00:00Z"
        self.assertEqual(validate_record_dict(rec), [])

        # Valid with explicit offset
        rec["recordedAt"] = "2026-10-03T12:00:00+00:00"
        self.assertEqual(validate_record_dict(rec), [])


class TestScoreResolution(unittest.TestCase):
    def setUp(self):
        self.fixtures_dir = Path(__file__).resolve().parent.parent.parent / "apps" / "bridge" / "src" / "insights" / "fixtures"

    def test_chain_supersession(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "chain-supersession.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        active, conflicts, res_errors = resolve_supersessions(records)
        self.assertEqual(res_errors, [])
        self.assertEqual(len(active), 1)
        self.assertEqual(active[0]["recordId"], "00000000-0000-0000-0000-000000000003")

    def test_cycle_detection(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "cycle.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        active, conflicts, res_errors = resolve_supersessions(records)
        self.assertTrue(any("Cycle detected" in e for e in res_errors))

    def test_concurrent_conflict_surfaced(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "concurrent-conflict.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        active, conflicts, res_errors = resolve_supersessions(records)
        self.assertEqual(res_errors, [])
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["targetId"], "00000000-0000-0000-0000-000000000001")
        self.assertEqual(len(conflicts[0]["supersedingIds"]), 2)
        self.assertEqual(len(active), 2)


class TestScoreAppend(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.mkdtemp()
        self.fixtures_dir = Path(__file__).resolve().parent.parent.parent / "apps" / "bridge" / "src" / "insights" / "fixtures"

    def tearDown(self):
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_atomic_append_valid(self):
        target_file = Path(self.temp_dir) / "test.jsonl"
        shutil.copyfile(self.fixtures_dir / "valid.jsonl", target_file)

        new_rec = {
            "schemaVersion": 1,
            "recordId": "00000000-0000-0000-0000-000000000099",
            "recordType": "assessment",
            "recordedAt": "2026-10-03T15:00:00.000000+00:00",
            "supersedes": None,
            "projectKey": "meridian",
            "plan": "docs/plans/test-plan.md",
            "sliceId": "S-99",
            "attempt": 1,
            "role": "implementer",
            "category": "feature",
            "difficulty": "small",
            "seatId": "w1",
            "sessionId": None,
            "taskId": None,
            "harness": "antigravity",
            "requestedModel": "gemini-3.8-flash-high",
            "launchedModel": "gemini-3.8-flash-high",
            "observedModel": None,
            "modelEvidence": [],
            "modelConfidence": "launch-only",
            "baseSha": None,
            "candidateShas": [],
            "mergeSha": None,
            "startedAt": None,
            "submittedAt": None,
            "reviewedAt": None,
            "acceptedAt": None,
            "outcome": "clean",
            "accepted": True,
            "firstPass": True,
            "sendBacks": 0,
            "pmTakeover": False,
            "failureAttribution": "none",
            "rubricVersion": 1,
            "scores": {"correctness": 5, "validation": 5, "maintainability": 5, "scope": 5, "reporting": 5},
            "scoreRationale": {"correctness": None, "validation": None, "maintainability": None, "scope": None, "reporting": None},
            "reviewer": {"agent": "SampleApp", "harness": "Hermes", "model": "gpt-6-astra-900k"},
            "evidence": [],
            "summary": "Appended record",
            "limitations": [],
            "usageRefs": [],
            "contributionRefs": [],
        }
        rec_file = Path(self.temp_dir) / "new_rec.json"
        with open(rec_file, "w", encoding="utf-8") as f:
            json.dump(new_rec, f)

        class Args:
            jsonl = str(target_file)
            record = str(rec_file)
            project = self.temp_dir

        ret = cmd_append(Args())
        self.assertEqual(ret, 0)

        records, errors, torn = read_and_validate_file(target_file)
        self.assertFalse(torn)
        self.assertEqual(errors, [])
        self.assertEqual(len(records), 4)

    def test_concurrent_first_appends_both_survive(self):
        target_file = Path(self.temp_dir) / "concurrent.jsonl"

        def make_rec(rec_id):
            return {
                "schemaVersion": 1,
                "recordId": rec_id,
                "recordType": "assessment",
                "recordedAt": "2026-10-03T15:00:00Z",
                "supersedes": None,
                "projectKey": "meridian",
                "plan": "docs/plans/test-plan.md",
                "sliceId": "S-1",
                "attempt": 1,
                "role": "implementer",
                "category": "feature",
                "difficulty": "small",
                "seatId": "w1",
                "sessionId": None,
                "taskId": None,
                "harness": "antigravity",
                "requestedModel": None,
                "launchedModel": None,
                "observedModel": None,
                "modelEvidence": [],
                "modelConfidence": "unknown",
                "baseSha": None,
                "candidateShas": [],
                "mergeSha": None,
                "startedAt": None,
                "submittedAt": None,
                "reviewedAt": None,
                "acceptedAt": None,
                "outcome": "clean",
                "accepted": True,
                "firstPass": True,
                "sendBacks": 0,
                "pmTakeover": False,
                "failureAttribution": "none",
                "rubricVersion": 1,
                "scores": {"correctness": 5, "validation": 5, "maintainability": 5, "scope": 5, "reporting": 5},
                "scoreRationale": {"correctness": None, "validation": None, "maintainability": None, "scope": None, "reporting": None},
                "reviewer": {"agent": "SampleApp", "harness": "Hermes", "model": "gpt-6-astra-900k"},
                "evidence": [],
                "summary": "Appended record",
                "limitations": [],
                "usageRefs": [],
                "contributionRefs": [],
            }

        rec1_path = Path(self.temp_dir) / "rec1.json"
        rec2_path = Path(self.temp_dir) / "rec2.json"
        with open(rec1_path, "w", encoding="utf-8") as f:
            json.dump(make_rec("00000000-0000-0000-0000-000000000001"), f)
        with open(rec2_path, "w", encoding="utf-8") as f:
            json.dump(make_rec("00000000-0000-0000-0000-000000000002"), f)

        results = []

        def worker(r_path):
            class Args:
                jsonl = str(target_file)
                record = str(r_path)
                project = self.temp_dir

            ret = cmd_append(Args())
            results.append(ret)

        t1 = threading.Thread(target=worker, args=(rec1_path,))
        t2 = threading.Thread(target=worker, args=(rec2_path,))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        self.assertEqual(results, [0, 0])
        records, errors, torn = read_and_validate_file(target_file)
        self.assertFalse(torn)
        self.assertEqual(errors, [])
        self.assertEqual(len(records), 2)

    def test_refuse_append_on_torn_tail_preserves_bytes(self):
        target_file = Path(self.temp_dir) / "torn.jsonl"
        shutil.copyfile(self.fixtures_dir / "torn-tail.jsonl", target_file)
        initial_bytes = target_file.read_bytes()

        new_rec = {
            "schemaVersion": 1,
            "recordId": "00000000-0000-0000-0000-000000000099",
            "recordType": "assessment",
            "recordedAt": "2026-10-03T15:00:00.000000+00:00",
            "supersedes": None,
            "projectKey": "meridian",
            "plan": "docs/plans/test-plan.md",
            "sliceId": "S-99",
            "attempt": 1,
            "role": "implementer",
            "category": "feature",
            "difficulty": "small",
            "seatId": "w1",
            "sessionId": None,
            "taskId": None,
            "harness": "antigravity",
            "requestedModel": "gemini-3.8-flash-high",
            "launchedModel": "gemini-3.8-flash-high",
            "observedModel": None,
            "modelEvidence": [],
            "modelConfidence": "launch-only",
            "baseSha": None,
            "candidateShas": [],
            "mergeSha": None,
            "startedAt": None,
            "submittedAt": None,
            "reviewedAt": None,
            "acceptedAt": None,
            "outcome": "clean",
            "accepted": True,
            "firstPass": True,
            "sendBacks": 0,
            "pmTakeover": False,
            "failureAttribution": "none",
            "rubricVersion": 1,
            "scores": {"correctness": 5, "validation": 5, "maintainability": 5, "scope": 5, "reporting": 5},
            "scoreRationale": {"correctness": None, "validation": None, "maintainability": None, "scope": None, "reporting": None},
            "reviewer": {"agent": "SampleApp", "harness": "Hermes", "model": "gpt-6-astra-900k"},
            "evidence": [],
            "summary": "Appended record",
            "limitations": [],
            "usageRefs": [],
            "contributionRefs": [],
        }
        rec_file = Path(self.temp_dir) / "new_rec.json"
        with open(rec_file, "w", encoding="utf-8") as f:
            json.dump(new_rec, f)

        class Args:
            jsonl = str(target_file)
            record = str(rec_file)
            project = self.temp_dir

        ret = cmd_append(Args())
        self.assertNotEqual(ret, 0)
        self.assertEqual(target_file.read_bytes(), initial_bytes)

    def test_path_safety_rejects_escape(self):
        target_file = Path(self.temp_dir) / "outside.jsonl"
        rec_file = Path(self.temp_dir) / "rec.json"
        with open(rec_file, "w", encoding="utf-8") as f:
            json.dump({
                "schemaVersion": 1, "recordId": "00000000-0000-0000-0000-000000000001",
                "recordType": "assessment", "recordedAt": "2026-10-03T12:00:00Z", "supersedes": None,
                "projectKey": "meridian", "plan": "p", "sliceId": "s", "attempt": 1,
                "role": "implementer", "category": "feature", "difficulty": "small",
                "seatId": None, "sessionId": None, "taskId": None, "harness": None,
                "requestedModel": None, "launchedModel": None, "observedModel": None,
                "modelEvidence": [], "modelConfidence": "unknown", "baseSha": None,
                "candidateShas": [], "mergeSha": None, "startedAt": None, "submittedAt": None,
                "reviewedAt": None, "acceptedAt": None, "outcome": "clean", "accepted": True,
                "firstPass": True, "sendBacks": 0, "pmTakeover": False, "failureAttribution": "none",
                "rubricVersion": 1,
                "scores": {"correctness": 5, "validation": 5, "maintainability": 5, "scope": 5, "reporting": 5},
                "scoreRationale": {"correctness": None, "validation": None, "maintainability": None, "scope": None, "reporting": None},
                "reviewer": {"agent": "C", "harness": "H", "model": "M"}, "evidence": [],
                "summary": "ok", "limitations": [], "usageRefs": [], "contributionRefs": []
            }, f)

        class Args:
            jsonl = str(target_file)
            record = str(rec_file)
            project = str(Path(self.temp_dir) / "isolated_subfolder")

        ret = cmd_append(Args())
        self.assertEqual(ret, 1)

    def test_containment_before_mkdir_with_escaping_parent_symlink(self):
        project_root = Path(self.temp_dir) / "proj"
        project_root.mkdir()
        outside_dir = Path(self.temp_dir) / "outside"
        outside_dir.mkdir()

        # Create symlink inside project_root pointing to outside_dir
        symlink_dir = project_root / "symlink_dir"
        try:
            os.symlink(str(outside_dir), str(symlink_dir), target_is_directory=True)
        except OSError:
            # Skip if OS privilege not held
            return

        # Target uses the symlink directory, but has missing nested subdirectories
        missing_nested_dir = outside_dir / "missing" / "nested"
        target_file = symlink_dir / "missing" / "nested" / "model-performance.jsonl"

        rec_file = Path(self.temp_dir) / "rec.json"
        with open(rec_file, "w", encoding="utf-8") as f:
            json.dump({
                "schemaVersion": 1, "recordId": "00000000-0000-0000-0000-000000000001",
                "recordType": "assessment", "recordedAt": "2026-10-03T12:00:00Z", "supersedes": None,
                "projectKey": "meridian", "plan": "p", "sliceId": "s", "attempt": 1,
                "role": "implementer", "category": "feature", "difficulty": "small",
                "seatId": None, "sessionId": None, "taskId": None, "harness": None,
                "requestedModel": None, "launchedModel": None, "observedModel": None,
                "modelEvidence": [], "modelConfidence": "unknown", "baseSha": None,
                "candidateShas": [], "mergeSha": None, "startedAt": None, "submittedAt": None,
                "reviewedAt": None, "acceptedAt": None, "outcome": "clean", "accepted": True,
                "firstPass": True, "sendBacks": 0, "pmTakeover": False, "failureAttribution": "none",
                "rubricVersion": 1,
                "scores": {"correctness": 5, "validation": 5, "maintainability": 5, "scope": 5, "reporting": 5},
                "scoreRationale": {"correctness": None, "validation": None, "maintainability": None, "scope": None, "reporting": None},
                "reviewer": {"agent": "C", "harness": "H", "model": "M"}, "evidence": [],
                "summary": "ok", "limitations": [], "usageRefs": [], "contributionRefs": []
            }, f)

        class Args:
            jsonl = str(target_file)
            record = str(rec_file)
            project = str(project_root)

        ret = cmd_append(Args())
        self.assertEqual(ret, 1)
        # Assert NO missing nested directory was created!
        self.assertFalse(missing_nested_dir.exists())
        self.assertFalse((outside_dir / "missing").exists())


class TestScoreAggregates(unittest.TestCase):
    def setUp(self):
        self.fixtures_dir = Path(__file__).resolve().parent.parent.parent / "apps" / "bridge" / "src" / "insights" / "fixtures"

    def test_null_scores_preserves_null(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "null-scores.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        summaries = calculate_aggregates(records)
        self.assertEqual(len(summaries), 1)
        self.assertIsNone(summaries[0]["dimensionMeans"])
        self.assertTrue(summaries[0]["smallSample"])

    def test_attribution_observed_only_unattributed_bucket(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "mixed-unknown-model.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        summaries = calculate_aggregates(records)

        # 2 records without observedModel go to 'unattributed' (split across their respective harnesses)
        unattr = [s for s in summaries if s["model"] == "unattributed"]
        self.assertEqual(sum(s["attempts"] for s in unattr), 2)
        # Verify launched model 'gpt-6.1-sol' is NEVER used as group key
        self.assertFalse(any(s["model"] == "gpt-6.1-sol" for s in summaries))

        # 1 record with observedModel goes to 'gemini-3.8-flash-high'
        gemini = next(s for s in summaries if s["model"] == "gemini-3.8-flash-high")
        self.assertEqual(gemini["attempts"], 1)

    def test_rounding_parity_and_first_pass_denominator(self):
        records_with_lines, errors, _ = read_and_validate_file(self.fixtures_dir / "rounding-parity.jsonl")
        self.assertEqual(errors, [])
        records = [r for r, _ in records_with_lines]
        summaries = calculate_aggregates(records)
        self.assertEqual(len(summaries), 1)
        s = summaries[0]
        self.assertEqual(s["attempts"], 32)
        self.assertEqual(s["firstPassKnown"], 32)
        self.assertEqual(s["firstPassRate"], 0.0312)
        self.assertEqual(s["ratedAttempts"], 8)
        self.assertFalse(s["smallSample"])
        self.assertEqual(s["dimensionMeans"]["correctness"], 4.12)
        self.assertEqual(s["dimensionMeans"]["overall"], 4.05)


if __name__ == "__main__":
    unittest.main()
