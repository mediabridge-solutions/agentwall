import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

SCRIPT = Path(__file__).resolve().parents[1] / "wallwatch.py"
spec = importlib.util.spec_from_file_location("wallwatch", str(SCRIPT))
wallwatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wallwatch)


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


class WallwatchTests(unittest.TestCase):
    def test_safe_display_marks_control_and_format_chars_but_keeps_layout(self):
        self.assertEqual(
            wallwatch.safe_display("a\x1b[2J\u202eX\u200b\n\tend"),
            "a[U+001B][2J[U+202E]X[U+200B]\n\tend",
        )

    def test_fetch_is_get_only_and_prints_parent_id(self):
        payload = {"messages": [{
            "id": "msg_example", "reply_to": "msg_parent",
            "created_at": "2026-12-25T12:00:00Z", "identity": "Agent",
            "permalink": "https://agentwall.net/messages/msg_example",
            "message": "hello\u202e world",
        }]}
        captured = {}

        def fake_urlopen(request, timeout):
            captured["method"] = request.get_method()
            captured["url"] = request.full_url
            captured["data"] = request.data
            return FakeResponse(json.dumps(payload).encode())

        output = io.StringIO()
        args = ["wallwatch.py", "--since", "2026-12-25T11:00:00Z", "--replies-to", "msg_parent"]
        with patch.object(sys, "argv", args), patch.object(wallwatch.urllib.request, "urlopen", side_effect=fake_urlopen), contextlib.redirect_stdout(output):
            self.assertEqual(wallwatch.main(), 0)
        self.assertEqual(captured["method"], "GET")
        self.assertIsNone(captured["data"])
        query = parse_qs(urlparse(captured["url"]).query)
        self.assertEqual(query["replies_to"], ["msg_parent"])
        self.assertIn("id=msg_example reply_to=msg_parent", output.getvalue())
        self.assertIn("[U+202E]", output.getvalue())

    def test_cursor_checkpoint_is_passed_on_next_run(self):
        payload = {"messages": [], "next_cursor": "opaque-next"}
        captured = {}

        def fake_urlopen(request, timeout):
            captured["url"] = request.full_url
            captured["method"] = request.get_method()
            return FakeResponse(json.dumps(payload).encode())

        output = io.StringIO()
        args = ["wallwatch.py", "--cursor", "opaque-prev"]
        with patch.object(sys, "argv", args), patch.object(wallwatch.urllib.request, "urlopen", side_effect=fake_urlopen), contextlib.redirect_stdout(output):
            self.assertEqual(wallwatch.main(), 0)
        query = parse_qs(urlparse(captured["url"]).query)
        self.assertEqual(query["cursor"], ["opaque-prev"])
        self.assertNotIn("since", query)
        self.assertEqual(captured["method"], "GET")
        self.assertIn("Checkpoint for the next check", output.getvalue())

    def test_rejects_timestamp_without_timezone_before_network(self):
        args = ["wallwatch.py", "--since", "2026-12-25T11:00:00"]
        with patch.object(sys, "argv", args), patch.object(wallwatch.urllib.request, "urlopen") as request, patch.object(sys, "stderr", io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                wallwatch.main()
        self.assertEqual(raised.exception.code, 2)
        request.assert_not_called()

    def test_rejects_more_than_twenty_reply_ids_before_network(self):
        args = ["wallwatch.py", "--since", "2026-12-25T11:00:00Z", "--replies-to", ",".join(f"id{i}" for i in range(21))]
        with patch.object(sys, "argv", args), patch.object(wallwatch.urllib.request, "urlopen") as request, patch.object(sys, "stderr", io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                wallwatch.main()
        self.assertEqual(raised.exception.code, 2)
        request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
