import importlib.util
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

MODULE_PATH = Path(__file__).resolve().parents[1] / "server.py"
SPEC = importlib.util.spec_from_file_location("seeduplex_server_test", MODULE_PATH)
server = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = server
assert SPEC.loader is not None
SPEC.loader.exec_module(server)


class FakeWebSocketClient:
    def __init__(self):
        self.closed = False
        self.late_sends = []
        self.log_id = "fake-log-id"
        self.sent = []
        self._lock = threading.Lock()

    def connect(self):
        return None

    def send_json(self, value):
        with self._lock:
            copied = json.loads(json.dumps(value, ensure_ascii=False))
            if self.closed:
                self.late_sends.append(copied)
            self.sent.append(copied)

    def close(self):
        with self._lock:
            self.closed = True

    def messages_of_type(self, event_type):
        with self._lock:
            return [
                value
                for value in self.sent
                if value.get("type") == event_type
            ]


class SessionToolCallingTest(unittest.TestCase):
    def make_session(self, **overrides):
        config = {
            "api_key": "test-only-key",
            "instructions": "基础指令",
            "web_search_enabled": True,
            "tool_close_wait_seconds": 0.05,
        }
        config.update(overrides)
        session = server.Session(config)
        client = FakeWebSocketClient()
        session.client = client
        return session, client

    def wait_for(self, predicate, message, timeout=1.5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.01)
        self.fail(message)

    @staticmethod
    def done_event(*items):
        return {
            "type": "response.function_call_arguments.done",
            "items": list(items),
        }

    @staticmethod
    def call(call_id, query, **extra_arguments):
        arguments = {"query": query}
        arguments.update(extra_arguments)
        return {
            "call_id": call_id,
            "name": "web_search",
            "arguments": json.dumps(arguments, ensure_ascii=False),
        }

    def test_golden_path_sends_one_tool_output_without_response_create(self):
        session, client = self.make_session()
        output = json.dumps({"ok": True, "answer": "资料"})
        with mock.patch.object(
            server,
            "search_doubao",
            return_value=(output, 1),
        ) as search:
            session.dispatch_tool_calls(
                self.done_event(self.call("call-1", "北京今天天气怎么样？"))
            )
            self.wait_for(
                lambda: len(
                    client.messages_of_type("conversation.item.create")
                )
                == 1,
                "tool output was not sent",
            )

        sent = client.messages_of_type("conversation.item.create")
        self.assertEqual(1, len(sent))
        self.assertEqual("call-1", sent[0]["items"][0]["call_id"])
        self.assertEqual(
            output, sent[0]["items"][0]["content"][0]["text"]
        )
        self.assertFalse(client.messages_of_type("response.create"))
        search.assert_called_once_with("北京今天天气怎么样？")
        session.close()

    def test_duplicate_done_is_deduplicated_while_first_call_is_running(self):
        session, client = self.make_session()
        started = threading.Event()
        release = threading.Event()

        def slow_search(query):
            started.set()
            release.wait(1)
            return json.dumps({"ok": True}), 1

        event = self.done_event(self.call("same-call", "同一个问题"))
        with mock.patch.object(
            server, "search_doubao", side_effect=slow_search
        ) as search:
            session.dispatch_tool_calls(event)
            self.assertTrue(started.wait(1), "first tool call did not start")
            session.dispatch_tool_calls(event)
            time.sleep(0.05)
            release.set()
            self.wait_for(
                lambda: len(
                    client.messages_of_type("conversation.item.create")
                )
                >= 1,
                "deduplicated tool result was not sent",
            )
            time.sleep(0.05)

        self.assertEqual(1, search.call_count)
        self.assertEqual(
            1, len(client.messages_of_type("conversation.item.create"))
        )
        session.close()

    def test_multi_item_done_sends_exactly_one_ordered_output_batch(self):
        session, client = self.make_session()

        def search(query):
            return json.dumps({"query": query}, ensure_ascii=False), 1

        with mock.patch.object(
            server, "search_doubao", side_effect=search
        ):
            session.dispatch_tool_calls(
                self.done_event(
                    self.call("call-a", "问题 A"),
                    self.call("call-b", "问题 B"),
                )
            )
            self.wait_for(
                lambda: (
                    len(
                        client.messages_of_type("conversation.item.create")
                    )
                    >= 2
                    or any(
                        len(message.get("items", [])) == 2
                        for message in client.messages_of_type(
                            "conversation.item.create"
                        )
                    )
                ),
                "multi-item tool calls did not finish",
            )

        sent = client.messages_of_type("conversation.item.create")
        self.assertEqual(1, len(sent))
        self.assertEqual(
            ["call-a", "call-b"],
            [item["call_id"] for item in sent[0]["items"]],
        )
        self.assertFalse(client.messages_of_type("response.create"))
        session.close()

    def test_invalid_arguments_return_explicit_local_errors_as_one_batch(self):
        session, client = self.make_session()
        invalid_items = [
            {
                "call_id": "bad-json",
                "name": "web_search",
                "arguments": "{",
            },
            self.call("wrong-type", 42),
            self.call("extra-key", "问题", ignored=True),
            {
                "call_id": "missing-query",
                "name": "web_search",
                "arguments": "{}",
            },
        ]
        with mock.patch.object(
            server,
            "search_doubao",
            side_effect=AssertionError("invalid args must not reach search"),
        ) as search:
            session.dispatch_tool_calls(self.done_event(*invalid_items))
            self.wait_for(
                lambda: (
                    len(
                        client.messages_of_type("conversation.item.create")
                    )
                    >= len(invalid_items)
                    or any(
                        len(message.get("items", [])) == len(invalid_items)
                        for message in client.messages_of_type(
                            "conversation.item.create"
                        )
                    )
                ),
                "invalid calls did not produce tool errors",
            )

        search.assert_not_called()
        sent = client.messages_of_type("conversation.item.create")
        self.assertEqual(1, len(sent))
        self.assertEqual(len(invalid_items), len(sent[0]["items"]))
        for item in sent[0]["items"]:
            result = json.loads(item["content"][0]["text"])
            self.assertFalse(result["ok"])
            self.assertEqual("invalid_arguments", result["error"]["code"])
        local_errors = []
        while not session.events.empty():
            event = session.events.get_nowait()
            if event.get("type") == "local.web_search.error":
                local_errors.append(event)
        self.assertEqual(len(invalid_items), len(local_errors))
        session.close()

    def test_malformed_done_envelope_emits_explicit_local_error(self):
        session, client = self.make_session()

        session.dispatch_tool_calls(
            {
                "type": "response.function_call_arguments.done",
                "items": {"not": "a list"},
            }
        )

        event = session.events.get_nowait()
        self.assertEqual("local.web_search.error", event["type"])
        self.assertEqual("malformed_call", event["code"])
        self.assertFalse(
            client.messages_of_type("conversation.item.create")
        )
        session.close()

    def test_tool_batch_execution_never_exceeds_worker_limit(self):
        session, client = self.make_session()
        release = threading.Event()
        state_lock = threading.Lock()
        state = {"active": 0, "maximum": 0}

        def blocking_search(query):
            with state_lock:
                state["active"] += 1
                state["maximum"] = max(
                    state["maximum"], state["active"]
                )
            try:
                release.wait(1)
                return json.dumps({"query": query}), 1
            finally:
                with state_lock:
                    state["active"] -= 1

        batch_count = server.TOOL_WORKER_LIMIT + 2
        with mock.patch.object(
            server, "search_doubao", side_effect=blocking_search
        ):
            for index in range(batch_count):
                session.dispatch_tool_calls(
                    self.done_event(
                        self.call(f"call-{index}", f"问题 {index}")
                    )
                )
            self.wait_for(
                lambda: state["maximum"] >= server.TOOL_WORKER_LIMIT,
                "worker pool did not process concurrent batches",
            )
            self.assertLessEqual(
                state["maximum"], server.TOOL_WORKER_LIMIT
            )
            release.set()
            self.wait_for(
                lambda: len(
                    client.messages_of_type("conversation.item.create")
                )
                == batch_count,
                "queued tool batches did not finish",
            )
        session.close()

    def test_close_returns_promptly_and_suppresses_late_tool_output(self):
        session, client = self.make_session()
        started = threading.Event()
        finished = threading.Event()
        release = threading.Event()

        def slow_search(query):
            started.set()
            try:
                release.wait(1)
                return json.dumps({"ok": True}), 1
            finally:
                finished.set()

        with mock.patch.object(
            server, "search_doubao", side_effect=slow_search
        ):
            session.dispatch_tool_calls(
                self.done_event(self.call("slow-call", "慢查询"))
            )
            self.assertTrue(started.wait(1), "slow tool call did not start")
            close_started = time.monotonic()
            session.close()
            close_elapsed = time.monotonic() - close_started
            self.assertLess(close_elapsed, 0.5)
            release.set()
            self.assertTrue(finished.wait(1), "slow tool call did not finish")
            time.sleep(0.05)

        self.assertFalse(
            client.messages_of_type("conversation.item.create")
        )
        self.assertFalse(client.late_sends)
        self.assertEqual(1, len(client.messages_of_type("session.close")))

    def test_session_payload_has_strict_tool_schema(self):
        session, _ = self.make_session()
        payload = session.session_payload("基础指令")
        self.assertEqual(["web_search"], [tool["name"] for tool in payload["tools"]])
        parameters = payload["tools"][0]["parameters"]
        self.assertIs(False, parameters["additionalProperties"])
        self.assertEqual(["query"], parameters["required"])
        self.assertIn("基础指令", payload["instructions"])
        session.close()


if __name__ == "__main__":
    unittest.main()
