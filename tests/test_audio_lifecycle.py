import importlib.util
import sys
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).parents[1] / "server.py"
SPEC = importlib.util.spec_from_file_location("seeduplex_server_audio_test", MODULE_PATH)
server = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = server
assert SPEC.loader is not None
SPEC.loader.exec_module(server)


class FakeClient:
    def __init__(self):
        self.messages = []

    def send_json(self, value):
        self.messages.append(value)


class AudioLifecycleTests(unittest.TestCase):
    def make_session(self):
        session = object.__new__(server.Session)
        session.event_counter = 0
        session.event_lock = __import__("threading").Lock()
        session.client = FakeClient()
        return session

    def test_commit_declares_mute_after_flushing_audio(self):
        session = self.make_session()

        session.commit_audio()

        self.assertEqual(
            [message["type"] for message in session.client.messages],
            ["input_audio_buffer.commit", "input_audio_mute.commit"],
        )
        self.assertNotEqual(
            session.client.messages[0]["event_id"],
            session.client.messages[1]["event_id"],
        )

    def test_unmute_resumes_upstream_audio_state(self):
        session = self.make_session()

        session.unmute_audio()

        self.assertEqual(
            session.client.messages,
            [{"type": "input_audio_unmute.commit", "event_id": "event_1"}],
        )


if __name__ == "__main__":
    unittest.main()
