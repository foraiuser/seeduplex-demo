"""WebSocket I/O owned by one asyncio loop, bridged to the HTTP worker threads."""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import queue
import ssl
import threading
from typing import Any

from websockets.legacy.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatusCode


class TransportError(RuntimeError):
    def __init__(self, message: str, *, retryable: bool, close_code=None):
        super().__init__(message)
        self.retryable = retryable
        self.close_code = close_code


class WebSocketClient:
    def __init__(self, api_key: str, insecure: bool = False):
        self.api_key = api_key
        self.insecure = insecure
        self.log_id = ""
        self.url = "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue"
        self.loop = None
        self.thread = None
        self.websocket = None
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.incoming = queue.Queue(maxsize=512)
        self.terminal = None

    @staticmethod
    def translate_error(exc) -> TransportError:
        if isinstance(exc, ConnectionClosed):
            code = exc.rcvd.code if exc.rcvd else 1006
            reason = exc.rcvd.reason if exc.rcvd else "未收到关闭帧，连接中断"
            return TransportError(
                f"语音连接中断 (code={code}, reason={reason})",
                retryable=code not in {1002, 1003, 1007, 1008, 1009}, close_code=code,
            )
        if isinstance(exc, InvalidStatusCode):
            return TransportError(f"语音连接握手失败：HTTP {exc.status_code}", retryable=exc.status_code >= 500)
        if isinstance(exc, ssl.SSLCertVerificationError):
            return TransportError("语音 TLS 证书验证失败", retryable=False)
        if isinstance(exc, (OSError, TimeoutError, concurrent.futures.TimeoutError)):
            return TransportError(f"语音连接传输失败：{exc}", retryable=True)
        return TransportError(str(exc) or type(exc).__name__, retryable=False)

    async def _run(self):
        try:
            context = ssl._create_unverified_context() if self.insecure else ssl.create_default_context()
            async with connect(
                self.url, ssl=context if self.url.startswith("wss:") else None,
                extra_headers={"X-Api-Key": self.api_key}, compression=None,
                open_timeout=20, close_timeout=2, ping_interval=20, ping_timeout=20,
                max_size=2 * 1024 * 1024, max_queue=32,
            ) as websocket:
                self.websocket = websocket
                self.log_id = websocket.response_headers.get("x-tt-logid", "") or websocket.response_headers.get("x-tt-log-id", "")
                self.ready.set()
                async for message in websocket:
                    if not isinstance(message, str):
                        raise TransportError("上游返回了非 JSON 文本帧", retryable=False)
                    event = json.loads(message)
                    if not isinstance(event, dict):
                        raise TransportError("上游 JSON 顶层必须为对象", retryable=False)
                    try:
                        self.incoming.put_nowait(event)
                    except queue.Full:
                        raise TransportError("语音事件接收积压，连接已停止", retryable=False)
                self.terminal = TransportError("上游结束了语音连接", retryable=not self.stopping.is_set(), close_code=1000)
        except Exception as exc:
            self.terminal = exc if isinstance(exc, TransportError) else self.translate_error(exc)
        finally:
            self.ready.set()
            if self.terminal is None:
                self.terminal = TransportError("语音连接已关闭", retryable=False)
            try:
                self.incoming.put_nowait(self.terminal)
            except queue.Full:
                self.incoming.get_nowait()
                self.incoming.put_nowait(self.terminal)

    def _thread_main(self):
        asyncio.set_event_loop(self.loop)
        try:
            self.loop.run_until_complete(self._run())
            self.loop.run_until_complete(self.loop.shutdown_asyncgens())
        finally:
            self.loop.close()

    def connect(self):
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self._thread_main, name="seeduplex-websocket", daemon=True)
        self.thread.start()
        if not self.ready.wait(25):
            raise TransportError("语音握手超时", retryable=True)
        if self.websocket is None or self.terminal:
            raise self.terminal or TransportError("语音握手失败", retryable=True)

    def send_json(self, event: dict[str, Any]):
        if self.stopping.is_set() or self.terminal or not self.loop or not self.loop.is_running():
            raise self.terminal or TransportError("语音连接已关闭", retryable=True)
        coroutine = self.websocket.send(json.dumps(event, ensure_ascii=False, separators=(",", ":")))
        try:
            future = asyncio.run_coroutine_threadsafe(coroutine, self.loop)
        except RuntimeError:
            coroutine.close()
            raise self.terminal or TransportError("语音连接已关闭", retryable=True)
        try:
            future.result(timeout=10)
        except Exception as exc:
            future.cancel()
            raise self.translate_error(exc) from exc

    def receive_json(self):
        if self.terminal and self.incoming.empty():
            raise self.terminal
        event = self.incoming.get()
        if isinstance(event, Exception):
            raise event
        return event

    def close(self):
        self.stopping.set()
        if self.websocket and self.loop and self.loop.is_running():
            coroutine = self.websocket.close()
            try:
                future = asyncio.run_coroutine_threadsafe(coroutine, self.loop)
            except RuntimeError:
                coroutine.close()
            else:
                try:
                    future.result(timeout=3)
                except Exception:
                    future.cancel()
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(timeout=3)
