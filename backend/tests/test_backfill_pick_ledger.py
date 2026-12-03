"""The pick-ledger backfill: reads `edge_score_results_history.json`-shaped
recap archives and converts them into durable ledger rows.

Why the union matters: `_write_results_recap_history` caps `recaps` at the
last 60 entries (edge_score.py), so the VM's live file and any older local
copy pulled at a different time can each hold dates the other has already
evicted. Taking one file and discarding the other would silently lose graded
history, which is the exact failure this backfill exists to recover from.
"""

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from scripts import backfill_pick_ledger as backfill


def _recommendation(**overrides):
    base = {
        "recommendation_key": "100|2026-12-01|PTS|over",
        "player_id": 100,
        "player_name": "Player 100",
        "team": "DET",
        "opponent": "PHI",
        "game_id": "G1",
        "stat_type": "PTS",
        "pick": "over",
        "sportsbook": "dk",
        "line": 20.5,
        "odds": -110.0,
        "opposite_odds": -110.0,
        "edge_score": 82.5,
        "confidence": 0.74,
        "model_prob_pick": 0.61,
        "market_prob_pick": 0.58,
        "first_logged_at": "2026-12-01T12:00:00-05:00",
        "closing_line": 21.0,
        "closing_odds": -120.0,
        "closing_opposite_odds": 100.0,
        "result_status": "cashed",
        "final_value": 25.0,
        "result_note": None,
    }
    base.update(overrides)
    return base


def _recap_entry(**overrides):
    base = {
        "game_date": "2026-12-01",
        "sent_at": "2026-12-02T00:30:00-05:00",
        "origin": "tracker",
        "source_generated_at": "2026-12-01T18:00:00-05:00",
        "refresh_label": "pre_game",
        "summary": {"cashed": 1, "lost": 0, "push": 0, "void": 0,
                    "graded_count": 1, "unresolved_count": 0},
        "recommendations": [_recommendation()],
    }
    base.update(overrides)
    return base


def _write_history(path, recaps):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump({"recaps": recaps}, handle)


class BuildBackfillRowsShapeTests(unittest.TestCase):
    def test_a_single_source_file_converts_to_one_row_per_recommendation(self):
        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [_recap_entry()])

            rows = backfill.build_backfill_rows([str(path)])

            self.assertEqual(len(rows), 1)
            row = rows[0]
            self.assertEqual(row["game_date"], "2026-12-01")
            self.assertEqual(row["recommendation_key"], "100|2026-12-01|PTS|over")
            self.assertEqual(row["origin"], "tracker")
            self.assertEqual(row["result_status"], "cashed")

    def test_a_legacy_entry_missing_origin_defaults_to_tracker(self):
        legacy_entry = _recap_entry()
        del legacy_entry["origin"]

        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [legacy_entry])

            rows = backfill.build_backfill_rows([str(path)])

        self.assertEqual(rows[0]["origin"], "tracker")

    def test_an_explicit_preview_origin_is_preserved(self):
        entry = _recap_entry(origin="preview", recommendations=[
            _recommendation(recommendation_key="200|2026-12-01|AST|under", player_id=200)
        ])

        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [entry])

            rows = backfill.build_backfill_rows([str(path)])

        self.assertEqual(rows[0]["origin"], "preview")

    def test_multiple_entries_in_one_file_each_produce_rows(self):
        entry_a = _recap_entry(game_date="2026-12-01")
        entry_b = _recap_entry(
            game_date="2026-12-02",
            recommendations=[_recommendation(
                recommendation_key="200|2026-12-02|AST|under",
                player_id=200,
            )],
        )

        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [entry_a, entry_b])

            rows = backfill.build_backfill_rows([str(path)])

        self.assertEqual(
            sorted(row["recommendation_key"] for row in rows),
            ["100|2026-12-01|PTS|over", "200|2026-12-02|AST|under"],
        )


class UnionAcrossSourceFilesTests(unittest.TestCase):
    def test_a_row_present_in_only_one_of_two_files_still_ends_up_in_the_result(self):
        file_a_entry = _recap_entry(
            game_date="2026-11-01",
            recommendations=[_recommendation(
                recommendation_key="100|2026-11-01|PTS|over",
                first_logged_at="2026-11-01T12:00:00-05:00",
            )],
        )
        file_b_entry = _recap_entry(
            game_date="2026-12-01",
            recommendations=[_recommendation(
                recommendation_key="200|2026-12-01|AST|under",
                player_id=200,
            )],
        )

        with _tmp_dir() as tmp:
            path_a = tmp / "vm_history.json"
            path_b = tmp / "local_history.json"
            _write_history(path_a, [file_a_entry])
            _write_history(path_b, [file_b_entry])

            rows = backfill.build_backfill_rows([str(path_a), str(path_b)])

        self.assertEqual(
            sorted(row["recommendation_key"] for row in rows),
            ["100|2026-11-01|PTS|over", "200|2026-12-01|AST|under"],
        )

    def test_the_same_key_in_two_files_is_won_by_the_later_given_source(self):
        earlier_entry = _recap_entry(recommendations=[
            _recommendation(result_status="pending", final_value=None, closing_line=None)
        ])
        later_entry = _recap_entry(recommendations=[
            _recommendation(result_status="cashed", final_value=25.0, closing_line=21.0)
        ])

        with _tmp_dir() as tmp:
            path_earlier = tmp / "earlier.json"
            path_later = tmp / "later.json"
            _write_history(path_earlier, [earlier_entry])
            _write_history(path_later, [later_entry])

            rows = backfill.build_backfill_rows([str(path_earlier), str(path_later)])

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["result_status"], "cashed")
        self.assertEqual(rows[0]["closing_line"], 21.0)


class BadSourceFileTests(unittest.TestCase):
    def test_a_missing_file_among_several_sources_is_skipped_not_raised(self):
        with _tmp_dir() as tmp:
            good_path = tmp / "good.json"
            missing_path = tmp / "does_not_exist.json"
            _write_history(good_path, [_recap_entry()])

            rows = backfill.build_backfill_rows([str(missing_path), str(good_path)])

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["recommendation_key"], "100|2026-12-01|PTS|over")

    def test_a_malformed_json_file_among_several_sources_is_skipped_not_raised(self):
        with _tmp_dir() as tmp:
            good_path = tmp / "good.json"
            bad_path = tmp / "bad.json"
            _write_history(good_path, [_recap_entry()])
            bad_path.write_text("{not valid json", encoding="utf-8")

            rows = backfill.build_backfill_rows([str(bad_path), str(good_path)])

        self.assertEqual(len(rows), 1)

    def test_a_json_file_without_a_recaps_list_is_skipped_not_raised(self):
        with _tmp_dir() as tmp:
            good_path = tmp / "good.json"
            wrong_shape_path = tmp / "wrong_shape.json"
            _write_history(good_path, [_recap_entry()])
            with open(wrong_shape_path, "w", encoding="utf-8") as handle:
                json.dump({"not_recaps": []}, handle)

            rows = backfill.build_backfill_rows([str(wrong_shape_path), str(good_path)])

        self.assertEqual(len(rows), 1)


class SummarizeRowsTests(unittest.TestCase):
    def test_counts_are_computed_from_the_given_rows(self):
        rows = [
            {"game_date": "2026-12-01", "result_status": "cashed",
             "closing_line": 21.0, "model_prob_pick": 0.6, "opposite_odds": -110.0, "confidence": 0.7},
            {"game_date": "2026-12-01", "result_status": "lost",
             "closing_line": None, "model_prob_pick": None, "opposite_odds": -105.0, "confidence": None},
            {"game_date": "2026-12-02", "result_status": "pending",
             "closing_line": 22.0, "model_prob_pick": 0.5, "opposite_odds": None, "confidence": 0.8},
        ]

        summary = backfill.summarize_rows(rows)

        self.assertEqual(summary["rows"], 3)
        self.assertEqual(summary["distinct_dates"], 2)
        self.assertEqual(summary["status_breakdown"], {"cashed": 1, "lost": 1, "pending": 1})
        self.assertEqual(summary["with_closing_line"], 2)
        self.assertEqual(summary["with_model_prob_pick"], 2)
        self.assertEqual(summary["with_opposite_odds"], 2)
        self.assertEqual(summary["with_confidence"], 2)

    def test_status_breakdown_sums_to_the_total_row_count(self):
        rows = [
            {"game_date": "2026-12-01", "result_status": "cashed"},
            {"game_date": "2026-12-01", "result_status": "cashed"},
            {"game_date": "2026-12-01", "result_status": "void"},
        ]
        summary = backfill.summarize_rows(rows)
        self.assertEqual(sum(summary["status_breakdown"].values()), summary["rows"])

    def test_an_empty_row_list_summarizes_to_zero_without_raising(self):
        summary = backfill.summarize_rows([])
        self.assertEqual(summary["rows"], 0)
        self.assertEqual(summary["distinct_dates"], 0)
        self.assertEqual(summary["status_breakdown"], {})


class MainDryRunTests(unittest.TestCase):
    def test_dry_run_never_calls_sync_rows(self):
        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [_recap_entry()])

            with patch.object(backfill.pick_ledger, "sync_rows") as mock_sync:
                exit_code = backfill.run(source_paths=[str(path)], dry_run=True)

            mock_sync.assert_not_called()
        self.assertEqual(exit_code, 0)

    def test_non_dry_run_calls_sync_rows_once_with_the_built_rows(self):
        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [_recap_entry()])

            with patch.object(backfill.pick_ledger, "sync_rows", return_value=True) as mock_sync:
                exit_code = backfill.run(source_paths=[str(path)], dry_run=False)

            mock_sync.assert_called_once()
            synced_rows = mock_sync.call_args.args[0]
            self.assertEqual(len(synced_rows), 1)
            self.assertEqual(synced_rows[0]["recommendation_key"], "100|2026-12-01|PTS|over")
        self.assertEqual(exit_code, 0)

    def test_a_failed_sync_is_reflected_in_the_exit_code(self):
        with _tmp_dir() as tmp:
            path = tmp / "history.json"
            _write_history(path, [_recap_entry()])

            with patch.object(backfill.pick_ledger, "sync_rows", return_value=False):
                exit_code = backfill.run(source_paths=[str(path)], dry_run=False)

        self.assertEqual(exit_code, 1)


def _tmp_dir():
    import tempfile

    class _Ctx:
        def __enter__(self):
            self._tmp = tempfile.TemporaryDirectory()
            return Path(self._tmp.name)

        def __exit__(self, *exc_info):
            self._tmp.cleanup()

    return _Ctx()


if __name__ == "__main__":
    unittest.main()
