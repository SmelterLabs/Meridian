import io
import json
import unittest
from urllib.error import HTTPError
from unittest.mock import patch

import _bridge


class Response:
    def __init__(self, raw):
        self.raw = raw

    def read(self):
        return self.raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class BridgeTest(unittest.TestCase):
    def test_call_sends_the_bearer_and_a_json_body(self):
        seen = []

        def capture(req, timeout=15):
            seen.append((req, timeout))
            return Response(b'{"ok":true}')

        with patch("_bridge.token", return_value="fixture"), \
             patch("_bridge.urllib.request.urlopen", side_effect=capture):
            result = _bridge.call("POST", "/project-chat/send", {"project": "example"}, timeout=30)
        req, timeout = seen[0]
        self.assertEqual(result, {"ok": True})
        self.assertEqual(req.full_url, "http://127.0.0.1:8740/project-chat/send")
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(req.get_header("Authorization"), "Bearer fixture")
        self.assertEqual(req.get_header("Content-type"), "application/json")
        self.assertEqual(json.loads(req.data), {"project": "example"})
        self.assertEqual(timeout, 30)

    def test_call_without_a_body_sends_none_and_an_empty_reply_is_none(self):
        seen = []

        def capture(req, timeout=15):
            seen.append(req)
            return Response(b"")

        with patch("_bridge.token", return_value="fixture"), \
             patch("_bridge.urllib.request.urlopen", side_effect=capture):
            self.assertIsNone(_bridge.call("GET", "/projects"))
        self.assertIsNone(seen[0].data)
        self.assertIsNone(seen[0].get_header("Content-type"))

    def test_http_error_includes_bridge_reason(self):
        error = HTTPError("http://fixture/project-chat/session/create", 409, "Conflict", {},
                          io.BytesIO(b'{"error":"Too many open tasks"}'))
        with (patch("_bridge.token", return_value="fixture"),
              patch("_bridge.urllib.request.urlopen", side_effect=error)):
            with self.assertRaisesRegex(HTTPError, "409.*Too many open tasks"):
                _bridge.call("POST", "/project-chat/session/create", {})


if __name__ == "__main__":
    unittest.main()
