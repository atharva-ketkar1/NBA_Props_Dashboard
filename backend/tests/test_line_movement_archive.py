"""Intraday line movements have to survive the midnight roll and the DB purge.

Closing-line value is the only instrument that separates a good bet from a
lucky one, and it was unmeasurable: `line_movements_today.json` is destructively
rolled (the date flips and `_carry_forward_snapshots` drops every player no
longer on the active schedule), and `master_cron` applies a rolling 3-day DELETE
to the `line_movements` table. Every intraday series was gone within days.

These tests pin the durable copy -- an append-only file per date under
`data/archive/line_movements/` -- and the coherence of the pair that replaced
it: the sync state is pruned on the same window the purge deletes on, so a
fingerprint can no longer claim a deleted row is still present.
"""

import json
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from utils import snapshot_manager as snapshot_manager_module
from utils.snapshot_manager import SnapshotManager, get_et_now
from utils.upsert_market_history import (
    LINE_MOVEMENT_RETENTION_DAYS,
    _prune_line_movement_sync_state,
    line_movement_purge_cutoff,
    purge_stale_props_history,
)


def _player(line):
    return {
        "name": "jayson tatum",
        "team": "BOS",
        "game_id": "0022600100",
        "game_date": "2026-11-05",
        "props": {"PTS": {"draftkings": {"line": line, "over_odds": -110}}},
    }


class LineMovementArchive(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.data_dir = root / "data"
        self.manager = SnapshotManager(
            data_dir=str(self.data_dir),
            logs_dir=str(root / "logs"),
        )
        self.archive_dir = Path(self.manager.line_movements_archive_dir)

    def _archive_for(self, archive_date):
        path = self.archive_dir / f"{archive_date}.json"
        with path.open() as handle:
            return json.load(handle)

    def test_snapshot_is_archived_under_its_date(self):
        self.assertTrue(self.manager.write_snapshot("intraday", {"1628369": _player(27.5)}))

        today = get_et_now().strftime("%Y-%m-%d")
        archived = self._archive_for(today)
        self.assertEqual(archived["date"], today)
        self.assertEqual(len(archived["snapshots"]), 1)
        self.assertEqual(archived["snapshots"][0]["label"], "intraday")
        self.assertIn("1628369", archived["snapshots"][0]["players"])

    def test_distinct_snapshots_append_to_one_file(self):
        self.manager.write_snapshot("intraday", {"1628369": _player(27.5)})
        self.manager.write_snapshot(
            "pre_game",
            {"1628369": _player(28.5)},
            bypass_dedupe=True,
        )

        archived = self._archive_for(get_et_now().strftime("%Y-%m-%d"))
        self.assertEqual(len(archived["snapshots"]), 2)
        lines = [
            snapshot["players"]["1628369"]["props"]["PTS"]["draftkings"]["line"]
            for snapshot in archived["snapshots"]
        ]
        self.assertEqual(lines, [27.5, 28.5])
        self.assertEqual(len(list(self.archive_dir.glob("*.json"))), 1)

    def test_identical_recapture_is_not_archived_twice(self):
        # bypass_dedupe is how the pre-tip capture writes, so the live file can
        # legitimately hold a repeat; the archive must not grow for it.
        self.manager.write_snapshot("intraday", {"1628369": _player(27.5)})
        self.manager.write_snapshot(
            "pre_game",
            {"1628369": _player(27.5)},
            bypass_dedupe=True,
        )

        archived = self._archive_for(get_et_now().strftime("%Y-%m-%d"))
        self.assertEqual(len(archived["snapshots"]), 1)

    def test_archive_survives_the_destructive_roll(self):
        self.manager.write_snapshot("intraday", {"1628369": _player(27.5)})
        archive_date = get_et_now().strftime("%Y-%m-%d")

        # Reproduce the roll: the live file is rewritten for a new date with the
        # player filtered out, exactly as _carry_forward_snapshots leaves it.
        with open(self.manager.line_movements_path, "w") as handle:
            json.dump({"date": "2026-11-06", "snapshots": []}, handle)

        live = self.manager._read_json(self.manager.line_movements_path)
        self.assertEqual(live["snapshots"], [])

        archived = self._archive_for(archive_date)
        self.assertIn("1628369", archived["snapshots"][0]["players"])

    def test_archive_failure_does_not_break_the_live_write(self):
        with patch.object(
            SnapshotManager,
            "_archive_snapshot",
            side_effect=OSError("disk full"),
        ):
            with patch.object(snapshot_manager_module.logger, "warning") as warn:
                self.assertTrue(
                    self.manager.write_snapshot("intraday", {"1628369": _player(27.5)})
                )
                warn.assert_called_once()

        live = self.manager._read_json(self.manager.line_movements_path)
        self.assertEqual(len(live["snapshots"]), 1)

    def test_corrupt_archive_file_is_replaced_not_appended_to(self):
        self.archive_dir.mkdir(parents=True, exist_ok=True)
        today = get_et_now().strftime("%Y-%m-%d")
        (self.archive_dir / f"{today}.json").write_text("{ not json")

        self.assertTrue(self.manager.write_snapshot("intraday", {"1628369": _player(27.5)}))
        self.assertEqual(len(self._archive_for(today)["snapshots"]), 1)

    def test_empty_snapshot_is_never_archived(self):
        self.assertFalse(self.manager.write_snapshot("intraday", {}))
        self.assertFalse(self.archive_dir.exists())

    def test_corrupt_archive_bytes_are_quarantined_not_destroyed(self):
        """Replacing the file is right; deleting the evidence is not.

        A day's file only becomes unreadable by being half-written, and what it
        still holds is most of a day of intraday history. Overwriting it in
        place made that unrecoverable and left nothing in the log, so the gap
        was only ever discovered later, from the inventory.
        """
        self.archive_dir.mkdir(parents=True, exist_ok=True)
        today = get_et_now().strftime("%Y-%m-%d")
        truncated = '{"date": "%s", "snapshots": [{"timest' % today
        (self.archive_dir / f"{today}.json").write_text(truncated)

        with patch.object(snapshot_manager_module.logger, "error") as error:
            self.assertTrue(self.manager.write_snapshot("intraday", {"1628369": _player(27.5)}))
            error.assert_called_once()

        quarantined = list(self.archive_dir.glob(f"{today}.json.corrupt-*"))
        self.assertEqual(len(quarantined), 1)
        self.assertEqual(quarantined[0].read_text(), truncated)

    def test_a_quarantined_file_is_invisible_to_the_json_glob(self):
        """`sync_all_data`'s inventory globs `*.json`, and so will any trainer.

        A half-written day must not be picked up as if it were a clean one,
        which is why the quarantine name deliberately does not end in .json.
        """
        self.archive_dir.mkdir(parents=True, exist_ok=True)
        today = get_et_now().strftime("%Y-%m-%d")
        (self.archive_dir / f"{today}.json").write_text("{ not json")
        self.manager.write_snapshot("intraday", {"1628369": _player(27.5)})

        self.assertEqual(
            [path.name for path in self.archive_dir.glob("*.json")],
            [f"{today}.json"],
        )

    def test_a_crash_mid_write_leaves_the_previous_day_intact(self):
        """The write is a temp file plus os.replace, never a truncate in place.

        `_archive_snapshot` rewrites a 4-10MB file ~57 times a day, and
        `open(path, "w")` truncates before json.dump writes a byte. A process
        death in that window -- OOM on the small VM, the SIGTERM master_cron
        raises SystemExit on -- used to leave the file truncated, and the next
        snapshot then started the day over from an empty list.

        Driven through `_archive_snapshot` rather than `write_snapshot`,
        because the interval gate makes a second same-second `write_snapshot`
        return False without ever reaching the write -- which would pass this
        test while testing nothing.
        """
        today = get_et_now().strftime("%Y-%m-%d")
        first = {"timestamp": "t1", "label": "intraday", "players": {"1628369": _player(27.5)}}
        second = {"timestamp": "t2", "label": "intraday", "players": {"1628369": _player(31.5)}}

        self.assertTrue(self.manager._archive_snapshot(today, first))
        intact = (self.archive_dir / f"{today}.json").read_text()

        with patch.object(
            snapshot_manager_module.json, "dump", side_effect=OSError("no space left")
        ):
            with self.assertRaises(OSError):
                self.manager._archive_snapshot(today, second)

        self.assertEqual((self.archive_dir / f"{today}.json").read_text(), intact)
        self.assertEqual(len(self._archive_for(today)["snapshots"]), 1)

        # And the next successful write still appends, rather than tripping
        # over whatever the failed attempt left in the temp path.
        self.assertTrue(self.manager._archive_snapshot(today, second))
        self.assertEqual(len(self._archive_for(today)["snapshots"]), 2)


class SyncStatePruneMatchesThePurge(unittest.TestCase):
    """The prune window and master_cron's DELETE cutoff must be one number."""

    def test_the_purge_cutoff_and_the_prune_window_are_one_number(self):
        """Asserted by calling the shared function, not by grepping for it.

        The previous version checked that master_cron's source *mentioned*
        LINE_MOVEMENT_RETENTION_DAYS. Replacing the DELETE bound with a literal
        "1900-01-01" left both strings in place and the suite green, while the
        purge deleted nothing and the stated invariant was silently false.
        """
        today = date(2026, 11, 5)
        cutoff = line_movement_purge_cutoff(today)

        # A date before the cutoff is purged from the table, so its fingerprint
        # must also be gone from the state.
        purged = (date.fromisoformat(cutoff) - timedelta(days=1)).isoformat()
        kept = cutoff
        pruned = _prune_line_movement_sync_state({purged: "a", kept: "b"}, today=today)

        self.assertEqual(pruned, {kept: "b"})

    def test_the_delete_really_uses_that_cutoff(self):
        """Observes the DELETE, rather than grepping for the constant's name.

        The previous guard asserted master_cron's source mentioned the shared
        function. Replacing the DELETE bound with a literal "1900-01-01" left
        that mention in place and the suite green while the purge deleted
        nothing -- so the purge is now a function whose calls can be recorded.
        """
        client = MagicMock()
        with patch("utils.upsert_market_history.get_supabase_client", return_value=client):
            cutoff = purge_stale_props_history(today=date(2026, 11, 5))

        self.assertEqual(cutoff, "2026-11-02")
        deleted = {c.args[0] for c in client.table.call_args_list}
        self.assertEqual(deleted, {"player_props", "line_movements"})
        bounds = {c.args for c in client.table.return_value.delete.return_value.lt.call_args_list}
        self.assertEqual(bounds, {("game_date", "2026-11-02")})

    def test_the_archive_is_never_purged(self):
        client = MagicMock()
        with patch("utils.upsert_market_history.get_supabase_client", return_value=client):
            purge_stale_props_history(today=date(2026, 11, 5))

        self.assertNotIn("historical_player_props", {c.args[0] for c in client.table.call_args_list})

    def test_master_cron_delegates_to_it(self):
        source = (BACKEND_DIR / "cron_jobs" / "master_cron.py").read_text()
        self.assertIn("purge_stale_props_history", source)
        self.assertNotIn('delete().lt("game_date"', source)

    def test_the_retention_window_is_three_days(self):
        # Pinned as a value. Every other test here derives its dates FROM the
        # constant, so changing it to 10 left the suite green and the 3-day
        # window existed nowhere in the suite as a fact.
        self.assertEqual(LINE_MOVEMENT_RETENTION_DAYS, 3)
        self.assertEqual(line_movement_purge_cutoff(date(2026, 11, 5)), "2026-11-02")

    def test_purged_dates_lose_their_fingerprint(self):
        today = date(2026, 11, 5)
        purged = (today - timedelta(days=LINE_MOVEMENT_RETENTION_DAYS + 1)).isoformat()
        state = {purged: "abc123", today.isoformat(): "def456"}

        pruned = _prune_line_movement_sync_state(state, today=today)

        self.assertNotIn(purged, pruned)
        self.assertEqual(pruned[today.isoformat()], "def456")

    def test_the_oldest_surviving_row_keeps_its_fingerprint(self):
        # master_cron deletes `game_date < today - RETENTION_DAYS`, so the row
        # exactly on the boundary survives and its fingerprint must too.
        today = date(2026, 11, 5)
        boundary = (today - timedelta(days=LINE_MOVEMENT_RETENTION_DAYS)).isoformat()

        pruned = _prune_line_movement_sync_state({boundary: "abc123"}, today=today)

        self.assertEqual(pruned, {boundary: "abc123"})

    def test_unparseable_keys_are_dropped(self):
        pruned = _prune_line_movement_sync_state(
            {"not-a-date": "abc123"},
            today=date(2026, 11, 5),
        )
        self.assertEqual(pruned, {})


if __name__ == "__main__":
    unittest.main()
