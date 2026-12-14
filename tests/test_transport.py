import asyncio
import json
import threading
import unittest
from unittest import mock

from websockets.legacy.server import serve
from websockets.legacy.protocol import WebSocketCommonProtocol
from realtime_transport import WebSocketClient, TransportError


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.loop = asyncio.new_event_loop()
        self.ready = threading.Event()
        self.port = None
        self.peer = None

        async def handler(websocket, path):
            self.peer = websocket
            await websocket.send(json.dumps({"type": "session.created"}))
            try:
                async for message in websocket:
                    await websocket.send(message)
            except Exception:
                pass

        def run():
            asyncio.set_event_loop(self.loop)
            self.listener = self.loop.run_until_complete(serve(handler, "127.0.0.1", 0))
            self.port = self.listener.sockets[0].getsockname()[1]
            self.ready.set()
            self.loop.run_forever()
            self.listener.close()
            self.loop.run_until_complete(self.listener.wait_closed())
            self.loop.close()

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()
        self.assertTrue(self.ready.wait(2))
        self.client = WebSocketClient("test")
        self.client.url = f"ws://127.0.0.1:{self.port}"
        self.client.connect()
        self.assertEqual(self.client.receive_json()["type"], "session.created")

    def tearDown(self):
        self.client.close()
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(2)

    def test_multiple_callers_share_one_websocket_io_thread(self):
        seen = []
        original = WebSocketCommonProtocol.send

        async def send(protocol, message):
            if protocol is self.client.websocket:
                seen.append(threading.get_ident())
            return await original(protocol, message)

        with mock.patch.object(WebSocketCommonProtocol, "send", send):
            workers = [threading.Thread(target=lambda n=i: self.client.send_json({"type": "audio", "n": n})) for i in range(20)]
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(2)
            values = [self.client.receive_json()["n"] for _ in workers]
        self.assertEqual(sorted(values), list(range(20)))
        self.assertEqual(set(seen), {self.client.thread.ident})

    def test_abrupt_disconnect_is_retryable_and_keeps_1006(self):
        self.loop.call_soon_threadsafe(self.peer.transport.abort)
        with self.assertRaises(TransportError) as caught:
            self.client.receive_json()
        self.assertTrue(caught.exception.retryable)
        self.assertEqual(caught.exception.close_code, 1006)

    def test_policy_close_is_not_retried_and_keeps_reason(self):
        asyncio.run_coroutine_threadsafe(self.peer.close(code=1008, reason="policy"), self.loop).result(3)
        with self.assertRaises(TransportError) as caught:
            self.client.receive_json()
        self.assertFalse(caught.exception.retryable)
        self.assertEqual(caught.exception.close_code, 1008)
        self.assertIn("policy", str(caught.exception))

    def test_close_wakes_blocked_reader_and_joins_io_thread(self):
        ended = threading.Event()

        def read():
            try:
                self.client.receive_json()
            except TransportError:
                ended.set()

        worker = threading.Thread(target=read, daemon=True)
        worker.start()
        self.client.close()
        self.assertTrue(ended.wait(2))
        worker.join(2)
        self.assertFalse(self.client.thread.is_alive())
