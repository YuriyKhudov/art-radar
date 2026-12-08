import datetime as dt
import gzip
import json
import sqlite3
import unittest
from unittest.mock import Mock, patch

from radar import editorial_sources, telegram_journal as journal, worker_publisher

NOW = dt.datetime(2026, 12, 8, 11, 4, tzinfo=journal.MOSCOW)
SLOT = "2026-12-08"
CHAT = "-42"
TOPIC = "1"
CONFIG = editorial_sources.read(editorial_sources.ROOT / "sources.json")


class CloudflareJournalTest(unittest.TestCase):
    def test_sent_worker_receipt_moves_queue_to_history_and_stops_local_transport(self):
        client = Mock()
        packed = gzip.compress(json.dumps([[["sendMessage", {"text": "Test"}, []], None]]).encode())
        digest = worker_publisher.packet_digest(SLOT, packed, CHAT, TOPIC)
        client.states.side_effect = [{}, {
            SLOT: {"status": "sent", "digest": digest, "receipts": [123], "sent": NOW.isoformat()},
        }]
        client.tick.return_value = {"status": "sent"}
        persist = Mock()
        with sqlite3.connect(":memory:") as conn:
            state = journal.Journal(conn)
            conn.execute("INSERT INTO ready_issues VALUES (?,?,?,?)",
                         (SLOT, NOW.isoformat(), '[{"url":"https://example.com/a","item":{}}]', packed))
            with (patch.object(journal, "configured_publisher", return_value=client),
                  patch.object(journal, "group_credentials", return_value=("placeholder", CHAT, TOPIC)),
                  patch.object(journal, "now_moscow", return_value=NOW),
                  patch.object(journal, "send_request") as local_send,
                  patch.dict(journal.os.environ, {"ART_RADAR_JOURNAL_PUBLISH": "1"})):
                journal.publish_queue(state, CONFIG, persist)
                local_send.assert_not_called()
            self.assertTrue(state.confirmed(SLOT))
            self.assertEqual(conn.execute("SELECT telegram_id FROM visual_slots").fetchall(), [(123,)])
            self.assertEqual(conn.execute("SELECT count(*) FROM ready_issues").fetchone(), (0,))
        self.assertEqual(client.upload.call_args.args[:2], (SLOT, digest))
        client.tick.assert_called_once()
        persist.assert_called_once()

    def test_manifest_bounds_large_packets_and_registers_after_all_parts(self):
        client = worker_publisher.Publisher("https://test.workers.dev", "test-key")
        body = b"x" * 2_000_001
        with patch.object(client, "request") as request:
            client.upload(SLOT, "a" * 64, NOW + dt.timedelta(hours=1),
                          [(("sendMessage", {}, []), None)],
                          lambda *_: (body, "application/x-www-form-urlencoded"))
        calls = [entry.args for entry in request.call_args_list]
        self.assertEqual([len(entry[2]) for entry in calls[:2]], [2_000_000, 1])
        self.assertEqual(calls[-1][0], f"/issue/{SLOT}")
        manifest = json.loads(calls[-1][2])
        self.assertEqual(manifest["packets"][0]["variants"][0]["chunks"], 2)
