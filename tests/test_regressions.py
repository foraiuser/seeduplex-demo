import base64
import http.client
import importlib.util
import json
import socket
import struct
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("seeduplex_regressions", Path(__file__).parents[1] / "server.py")
server = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = server
spec.loader.exec_module(server)


class LifecycleRegressions(unittest.TestCase):
    def make_session(self):
        session = server.Session({"api_key": "test"})
        session.client = mock.Mock()
        self.addCleanup(session.close)
        return session

    def test_startup_failure_removes_session_and_stops_tool_workers(self):
        store = server.SessionStore()
        captured = []

        def fail(session):
            captured.append(session)
            raise server.DemoError("bad handshake")

        with mock.patch.object(server.Session, "start", fail):
            with self.assertRaises(server.DemoError):
                store.create({"api_key": "test", "web_search_enabled": True})
        self.assertFalse(store.sessions)
        self.assertTrue(captured[0].closed.is_set())
        self.assertTrue(all(not thread.is_alive() for thread in captured[0].tool_threads))

    def test_upstream_close_removes_store_entry_and_is_idempotent(self):
        store = server.SessionStore()
        with mock.patch.object(server.Session, "start"):
            session = store.create({"api_key": "test"})
        session.client = mock.Mock()
        session._shutdown(False)
        session.close()
        self.assertIsNone(store.get(session.id))
        events = list(session.events.queue)
        self.assertEqual(1, sum(e["type"] == "local.closed" for e in events))

    def test_event_backpressure_closes_instead_of_leaking(self):
        session = self.make_session()
        for _ in range(server.MAX_EVENT_QUEUE + 1):
            session.emit({"type": "response.output_audio.delta", "delta": "x"})
        self.assertTrue(session.closed.is_set())
        self.assertLessEqual(session.events.qsize(), server.MAX_EVENT_QUEUE)
        self.assertIn("local.error", [event["type"] for event in session.events.queue])

    def test_resume_real_audio_unmutes_before_append(self):
        session = self.make_session()
        session.audio_muted = True
        session.send_audio(base64.b64encode(b"\0" * 640).decode())
        types = [call.args[0]["type"] for call in session.client.send_json.call_args_list]
        self.assertEqual(["input_audio_unmute.commit", "input_audio_buffer.append"], types)
        self.assertFalse(session.audio_muted)

    def test_invalid_or_closed_audio_never_reaches_upstream(self):
        session = self.make_session()
        for audio in ["!invalid", "", base64.b64encode(b"x").decode(), base64.b64encode(b"x" * 3202).decode()]:
            with self.assertRaises(server.DemoError):
                session.send_audio(audio)
        session.close()
        session.client.send_json.reset_mock()
        with self.assertRaises(server.DemoError):
            session.send_audio(base64.b64encode(b"\0" * 640).decode())
        session.client.send_json.assert_not_called()



class HttpBoundaryRegressions(unittest.TestCase):
    def setUp(self):
        self.http = server.Server(("127.0.0.1", 0), server.Handler)
        self.worker = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.shutdown)
        self.port = self.http.server_port

    def request(self, method, path, body=None, headers=None):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        self.addCleanup(client.close)
        client.request(method, path, body, headers or {})
        response = client.getresponse()
        return response.status, json.loads(response.read())

    def test_cross_origin_cannot_create_paid_session(self):
        with mock.patch.object(server.STORE, "create") as create:
            status, result = self.request("POST", "/api/session", "{}", {"Origin": "https://attacker.example", "Content-Type": "application/json"})
        self.assertEqual(403, status)
        self.assertFalse(result["ok"])
        create.assert_not_called()

    def test_dns_rebinding_host_cannot_read_configuration(self):
        status, _ = self.request("GET", "/api/config", headers={"Host": f"attacker.example:{self.port}"})
        self.assertEqual(403, status)

    def test_config_contains_no_api_key_or_private_path(self):
        with mock.patch.object(server, "load_config", return_value={"api_key": "secret-test-key"}):
            status, result = self.request("GET", "/api/config")
        self.assertEqual(200, status)
        self.assertTrue(result["configured"])
        self.assertNotIn("api_key", result)
        self.assertNotIn("api_key_source", result)

    def test_invalid_body_rejected_before_upstream_connection(self):
        with mock.patch.object(server, "load_config", return_value={"api_key": "test"}), mock.patch.object(server.STORE, "create") as create:
            for body in ['[]', '{"speed": "fast"}', '{"web_search_enabled": "false"}']:
                status, _ = self.request("POST", "/api/session", body, {"Content-Type": "application/json"})
                self.assertEqual(400, status)
        create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
