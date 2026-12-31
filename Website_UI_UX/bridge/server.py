#!/usr/bin/env python3
"""
StyleAgent Local Bridge Server (zero external dependencies).

Connects to the StyleAgent Chrome extension via WebSocket (/ws) and exposes a
localhost HTTP REST API + optional outgoing webhook so local AI agents can
inspect open websites, capture screenshots, edit CSS live, and save rules per host.

Usage:
    python bridge/server.py
    python bridge/server.py --port 43210 --token mysecret --webhook http://127.0.0.1:9000/hook
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import deque
from datetime import datetime, timezone
from typing import Any, Optional

WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_HEADER_BYTES = 65536
MAX_WS_PAYLOAD_BYTES = 50 * 1024 * 1024  # 50 MB safety cap


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def unmask_payload(payload: bytes, mask_key: bytes) -> bytes:
    length = len(payload)
    if length == 0:
        return b""
    full_mask = (mask_key * ((length // 4) + 1))[:length]
    return (
        int.from_bytes(payload, "big") ^ int.from_bytes(full_mask, "big")
    ).to_bytes(length, "big")


def build_ws_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    length = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + payload


class ExtensionClient:
    def __init__(self, client_id: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.client_id = client_id
        self.reader = reader
        self.writer = writer
        self.write_lock = asyncio.Lock()
        self.connected_at = utc_now_iso()
        self.last_seen = time.monotonic()
        self.version = ""
        self.active_tab: Optional[dict[str, Any]] = None
        self.closed = False

    async def send_frame(self, payload: bytes, opcode: int = 0x1) -> None:
        if self.closed:
            raise ConnectionError("WebSocket closed")
        frame = build_ws_frame(payload, opcode)
        async with self.write_lock:
            self.writer.write(frame)
            await self.writer.drain()

    async def send_json(self, obj: dict[str, Any]) -> None:
        data = json.dumps(obj).encode("utf-8")
        await self.send_frame(data, opcode=0x1)

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            async with self.write_lock:
                self.writer.write(build_ws_frame(b"", opcode=0x8))
                await self.writer.drain()
        except Exception:
            pass
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except Exception:
            pass


class BridgeState:
    def __init__(self, token: str = "", webhook_url: str = "", webhook_secret: str = ""):
        self.token = token
        self.webhook_url = webhook_url
        self.webhook_secret = webhook_secret
        self.clients: dict[str, ExtensionClient] = {}
        self.pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self.events: deque[dict[str, Any]] = deque(maxlen=100)
        self.started_at = utc_now_iso()

    def active_client(self) -> Optional[ExtensionClient]:
        alive = [c for c in self.clients.values() if not c.closed]
        if not alive:
            return None
        return max(alive, key=lambda c: c.last_seen)

    def record_event(self, event: str, data: Any) -> None:
        entry = {
            "id": str(uuid.uuid4())[:8],
            "event": event,
            "timestamp": utc_now_iso(),
            "data": data,
        }
        self.events.append(entry)
        if self.webhook_url:
            asyncio.create_task(self._deliver_webhook(entry))

    async def _deliver_webhook(self, payload: dict[str, Any]) -> None:
        url = self.webhook_url
        secret = self.webhook_secret
        if not url:
            return
        body = json.dumps(payload).encode("utf-8")

        def _post() -> None:
            headers = {
                "Content-Type": "application/json",
                "User-Agent": "StyleAgent-Bridge/1.0",
            }
            if secret:
                sig = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
                headers["X-StyleAgent-Signature"] = f"sha256={sig}"
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    resp.read()
            except Exception as exc:
                print(f"[webhook] delivery failed to {url}: {exc}", file=sys.stderr, flush=True)

        await asyncio.to_thread(_post)

    async def call_extension(self, action: str, params: dict[str, Any], timeout: float = 15.0) -> Any:
        client = self.active_client()
        if not client:
            raise RuntimeError("NO_EXTENSION")

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self.pending[req_id] = fut

        try:
            await client.send_json({"id": req_id, "action": action, "params": params})
            response = await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self.pending.pop(req_id, None)

        if not response.get("ok"):
            raise ValueError(response.get("error") or f"Extension action '{action}' failed")
        return response.get("data")

    def resolve_pending(self, msg: dict[str, Any]) -> None:
        req_id = msg.get("id")
        if not req_id:
            return
        fut = self.pending.get(req_id)
        if fut and not fut.done():
            fut.set_result(msg)

    def remove_client(self, client_id: str) -> None:
        removed = self.clients.pop(client_id, None)
        if removed:
            print(f"[ws] extension disconnected ({client_id})", flush=True)
            self.record_event("extension_disconnected", {"clientId": client_id})
            if not self.clients:
                for fut in list(self.pending.values()):
                    if not fut.done():
                        fut.set_exception(ConnectionError("Extension disconnected"))


def parse_bool(value: Optional[str], default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


def parse_int(value: Optional[str], default: Optional[int] = None) -> Optional[int]:
    if value is None or value == "":
        return default
    try:
        return int(value)
    except ValueError:
        return default


def api_help_payload() -> dict[str, Any]:
    return {
        "name": "StyleAgent Local Bridge",
        "version": "1.0.0",
        "endpoints": {
            "GET /api/status": "Bridge health & extension connection status",
            "GET /api/tabs": "List open browser tabs and custom CSS status",
            "GET /api/page/info?tabId=": "Viewport, URL, title, colors, scroll metadata",
            "GET /api/page/dom?tabId=&mode=simplified|tree|html&selector=body&maxDepth=6&maxLength=40000&includeClasses=true&includeStyles=false&includeRects=false": "Read clean DOM snapshot",
            "GET /api/page/screenshot?tabId=&format=png|jpeg&quality=85&raw=0&focus=false": "Capture visible tab screenshot (base64 JSON or raw image bytes when raw=1)",
            "POST /api/page/styles": "Body: {selector, properties?, limit?, tabId?} — inspect computed CSS styles",
            "POST /api/page/highlight": "Body: {selector, durationMs?, tabId?} — highlight matching elements on page",
            "POST /api/page/inspect-point": "Body: {x, y, tabId?} — inspect element at viewport coordinates",
            "GET /api/css?host=&tabId=": "Get saved CSS rule for a host or active tab",
            "GET /api/css/all": "List all saved per-site CSS rules",
            "POST /api/css": "Body: {host?, tabId?, css, enabled?, mode?: 'replace'|'append', notes?} — save & apply CSS immediately",
            "POST /api/css/preview": "Body: {tabId?, css} or {tabId?, revert: true} — live preview without saving",
            "POST /api/css/toggle": "Body: {host?, tabId?, enabled?} — enable/disable CSS for a host",
            "DELETE /api/css?host=&tabId=": "Delete saved CSS rule for a host",
            "GET /api/css/export": "Export all saved rules as JSON",
            "POST /api/css/import": "Body: {rules, merge?: true} — import saved rules JSON",
            "GET /api/events?limit=50": "Poll recent extension events (tab_activated, css_updated, element_picked, ...)",
            "GET /api/webhook": "Get outgoing webhook settings",
            "POST /api/webhook": "Body: {url, secret?} — configure outgoing webhook endpoint dynamically",
        },
    }


def make_http_response(
    status: int,
    reason: str,
    body: bytes,
    content_type: str = "application/json; charset=utf-8",
) -> bytes:
    headers = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
        "Access-Control-Allow-Origin: *",
        "Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers: Content-Type, Authorization, X-API-Key",
        "Connection: close",
    ]
    return ("\r\n".join(headers) + "\r\n\r\n").encode("ascii") + body


def json_response(status: int, payload: Any) -> bytes:
    reasons = {
        200: "OK",
        201: "Created",
        204: "No Content",
        400: "Bad Request",
        401: "Unauthorized",
        404: "Not Found",
        405: "Method Not Allowed",
        500: "Internal Server Error",
        503: "Service Unavailable",
        504: "Gateway Timeout",
    }
    body = json.dumps(payload, indent=2).encode("utf-8") if status != 204 else b""
    return make_http_response(status, reasons.get(status, "OK"), body)


def is_authorized(state: BridgeState, headers: dict[str, str], query: dict[str, list[str]]) -> bool:
    if not state.token:
        return True
    auth = headers.get("authorization", "")
    if auth.lower().startswith("bearer ") and hmac.compare_digest(auth[7:].strip(), state.token):
        return True
    api_key = headers.get("x-api-key", "").strip()
    if api_key and hmac.compare_digest(api_key, state.token):
        return True
    q_token = query.get("token", [""])[0].strip()
    if q_token and hmac.compare_digest(q_token, state.token):
        return True
    return False


async def read_ws_frame(reader: asyncio.StreamReader) -> tuple[int, int, bytes]:
    b0, b1 = await reader.readexactly(2)
    fin = (b0 >> 7) & 1
    opcode = b0 & 0x0F
    masked = (b1 >> 7) & 1
    length = b1 & 0x7F

    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]

    if length > MAX_WS_PAYLOAD_BYTES:
        raise ValueError(f"WebSocket payload too large ({length} bytes)")

    mask_key = await reader.readexactly(4) if masked else b""
    payload = await reader.readexactly(length) if length > 0 else b""
    if masked:
        payload = unmask_payload(payload, mask_key)
    return fin, opcode, payload


async def handle_ws_client(
    state: BridgeState,
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    headers: dict[str, str],
) -> None:
    ws_key = headers.get("sec-websocket-key", "").strip()
    if not ws_key:
        writer.write(make_http_response(400, "Bad Request", b"Missing Sec-WebSocket-Key", "text/plain"))
        await writer.drain()
        return

    accept_raw = (ws_key + WS_MAGIC_GUID).encode("ascii")
    accept_val = base64.b64encode(hashlib.sha1(accept_raw).digest()).decode("ascii")
    handshake = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept_val}\r\n\r\n"
    ).encode("ascii")
    writer.write(handshake)
    await writer.drain()

    client_id = uuid.uuid4().hex[:8]
    client = ExtensionClient(client_id, reader, writer)
    state.clients[client_id] = client
    print(f"[ws] extension connected ({client_id})", flush=True)
    state.record_event("extension_connected", {"clientId": client_id})

    await client.send_json({"type": "welcome", "clientId": client_id})

    msg_opcode: Optional[int] = None
    chunks: list[bytes] = []

    try:
        while True:
            fin, opcode, payload = await read_ws_frame(reader)
            client.last_seen = time.monotonic()

            if opcode == 0x8:  # Close
                break
            if opcode == 0x9:  # Ping
                await client.send_frame(payload, opcode=0xA)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode in (0x1, 0x2):
                msg_opcode = opcode
                chunks = [payload]
            elif opcode == 0x0 and msg_opcode is not None:
                chunks.append(payload)
            else:
                continue

            if not fin:
                continue

            full_payload = b"".join(chunks)
            cur_opcode = msg_opcode
            msg_opcode = None
            chunks = []

            if cur_opcode != 0x1:
                continue
            try:
                msg = json.loads(full_payload.decode("utf-8"))
            except Exception:
                continue

            mtype = msg.get("type")
            if mtype == "ping":
                await client.send_json({"type": "pong", "ts": time.time()})
            elif mtype == "hello":
                client.version = str(msg.get("version") or "")
                client.active_tab = msg.get("activeTab")
                if not state.webhook_url and msg.get("webhookUrl"):
                    state.webhook_url = str(msg["webhookUrl"]).strip()
                    print(f"[webhook] synced from extension: {state.webhook_url}", flush=True)
            elif mtype == "config_webhook":
                state.webhook_url = str(msg.get("webhookUrl") or "").strip()
                print(f"[webhook] updated via extension: {state.webhook_url or '(disabled)'}", flush=True)
            elif mtype == "event":
                event_name = str(msg.get("event") or "unknown")
                event_data = msg.get("data")
                if event_name in ("tab_activated", "tab_updated") and isinstance(event_data, dict):
                    client.active_tab = event_data
                state.record_event(event_name, event_data)
            elif "id" in msg:
                state.resolve_pending(msg)
    except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError, OSError):
        pass
    except Exception as exc:
        print(f"[ws] error ({client_id}): {exc}", file=sys.stderr, flush=True)
    finally:
        state.remove_client(client_id)
        await client.close()


async def handle_http_api(
    state: BridgeState,
    method: str,
    path: str,
    query: dict[str, list[str]],
    body_bytes: bytes,
) -> bytes:
    if method == "OPTIONS":
        return json_response(204, {})

    def q(key: str, default: Optional[str] = None) -> Optional[str]:
        vals = query.get(key)
        return vals[0] if vals else default

    def read_json_body() -> dict[str, Any]:
        if not body_bytes:
            return {}
        data = json.loads(body_bytes.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    # Public help & status routes
    if method == "GET" and path in ("/", "/api/help"):
        return json_response(200, api_help_payload())

    if method == "GET" and path == "/api/status":
        client = state.active_client()
        return json_response(200, {
            "ok": True,
            "bridge": "StyleAgent",
            "startedAt": state.started_at,
            "extensionConnected": client is not None,
            "connectedClients": len(state.clients),
            "extensionVersion": client.version if client else None,
            "activeTab": client.active_tab if client else None,
            "webhookConfigured": bool(state.webhook_url),
        })

    if method == "GET" and path == "/api/events":
        limit = min(100, max(1, parse_int(q("limit"), 50) or 50))
        items = list(state.events)[-limit:]
        return json_response(200, {"events": items, "count": len(items)})

    if path == "/api/webhook":
        if method == "GET":
            return json_response(200, {
                "url": state.webhook_url,
                "secretConfigured": bool(state.webhook_secret),
            })
        if method == "POST":
            payload = read_json_body()
            state.webhook_url = str(payload.get("url") or "").strip()
            if "secret" in payload:
                state.webhook_secret = str(payload.get("secret") or "")
            return json_response(200, {
                "ok": True,
                "url": state.webhook_url,
                "secretConfigured": bool(state.webhook_secret),
            })
        return json_response(405, {"error": "Method not allowed"})

    # Routes below forward to the Chrome extension over WebSocket.
    try:
        if method == "GET" and path == "/api/tabs":
            data = await state.call_extension("list_tabs", {})
            return json_response(200, data)

        if method == "GET" and path == "/api/page/info":
            data = await state.call_extension("get_page_info", {"tabId": parse_int(q("tabId"))})
            return json_response(200, data)

        if method == "GET" and path == "/api/page/dom":
            params = {
                "tabId": parse_int(q("tabId")),
                "mode": q("mode", "simplified"),
                "selector": q("selector", "body"),
                "maxDepth": parse_int(q("maxDepth"), 6),
                "maxLength": parse_int(q("maxLength"), 40000),
                "includeClasses": parse_bool(q("includeClasses"), True),
                "includeStyles": parse_bool(q("includeStyles"), False),
                "includeRects": parse_bool(q("includeRects"), False),
            }
            data = await state.call_extension("get_dom", params, timeout=20.0)
            return json_response(200, data)

        if method == "GET" and path == "/api/page/screenshot":
            fmt = "jpeg" if (q("format", "png") or "png").lower() in ("jpg", "jpeg") else "png"
            params = {
                "tabId": parse_int(q("tabId")),
                "format": fmt,
                "quality": parse_int(q("quality"), 85),
                "focus": parse_bool(q("focus"), False),
            }
            data = await state.call_extension("capture_screenshot", params, timeout=20.0)
            if parse_bool(q("raw"), False):
                raw_bytes = base64.b64decode(data["base64"])
                return make_http_response(200, "OK", raw_bytes, data["mimeType"])
            return json_response(200, data)

        if path == "/api/page/styles":
            if method == "POST":
                payload = read_json_body()
            elif method == "GET":
                props_raw = q("properties", "")
                payload = {
                    "tabId": parse_int(q("tabId")),
                    "selector": q("selector", ""),
                    "limit": parse_int(q("limit"), 15),
                    "properties": [p.strip() for p in props_raw.split(",") if p.strip()] if props_raw else None,
                }
            else:
                return json_response(405, {"error": "Method not allowed"})
            data = await state.call_extension("get_styles", payload)
            return json_response(200, data)

        if method == "POST" and path == "/api/page/highlight":
            data = await state.call_extension("highlight", read_json_body())
            return json_response(200, data)

        if method == "POST" and path == "/api/page/inspect-point":
            data = await state.call_extension("inspect_point", read_json_body())
            return json_response(200, data)

        if method == "GET" and path == "/api/css/all":
            data = await state.call_extension("get_all_css", {})
            return json_response(200, data)

        if method == "GET" and path == "/api/css/export":
            data = await state.call_extension("export_css", {})
            return json_response(200, data)

        if method == "POST" and path == "/api/css/import":
            data = await state.call_extension("import_css", read_json_body())
            return json_response(200, data)

        if method == "POST" and path == "/api/css/preview":
            data = await state.call_extension("preview_css", read_json_body())
            return json_response(200, data)

        if method == "POST" and path == "/api/css/toggle":
            data = await state.call_extension("toggle_css", read_json_body())
            return json_response(200, data)

        if path == "/api/css":
            if method == "GET":
                data = await state.call_extension("get_css", {
                    "host": q("host"),
                    "tabId": parse_int(q("tabId")),
                })
                return json_response(200, data)
            if method in ("POST", "PUT"):
                data = await state.call_extension("save_css", read_json_body())
                return json_response(200, data)
            if method == "DELETE":
                data = await state.call_extension("delete_css", {
                    "host": q("host"),
                    "tabId": parse_int(q("tabId")),
                })
                return json_response(200, data)
            return json_response(405, {"error": "Method not allowed"})

        return json_response(404, {"error": f"Unknown endpoint: {method} {path}"})

    except RuntimeError as exc:
        if str(exc) == "NO_EXTENSION":
            return json_response(503, {
                "error": "StyleAgent Chrome extension is not connected to the bridge.",
                "hint": "Load extension/ in chrome://extensions and ensure it connects to ws://127.0.0.1:<port>/ws",
            })
        return json_response(500, {"error": str(exc)})
    except asyncio.TimeoutError:
        return json_response(504, {"error": "Timed out waiting for Chrome extension response"})
    except ConnectionError as exc:
        return json_response(503, {"error": str(exc)})
    except ValueError as exc:
        return json_response(400, {"error": str(exc)})
    except Exception as exc:
        return json_response(500, {"error": str(exc)})


async def handle_connection(
    state: BridgeState,
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
) -> None:
    try:
        header_data = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        if len(header_data) > MAX_HEADER_BYTES:
            writer.write(make_http_response(400, "Bad Request", b"Headers too large", "text/plain"))
            await writer.drain()
            return
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionResetError, OSError):
        writer.close()
        return
    except asyncio.LimitOverrunError:
        writer.write(make_http_response(400, "Bad Request", b"Headers too large", "text/plain"))
        await writer.drain()
        writer.close()
        return

    try:
        header_text = header_data[:-4].decode("iso-8859-1")
        lines = header_text.split("\r\n")
        request_line = lines[0].split(" ")
        if len(request_line) < 2:
            return
        method, raw_target = request_line[0].upper(), request_line[1]
        headers: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urllib.parse.urlsplit(raw_target)
        path = parsed.path or "/"
        query = urllib.parse.parse_qs(parsed.query)

        # Allow CORS preflight without auth.
        if method != "OPTIONS" and not is_authorized(state, headers, query):
            resp = json_response(401, {"error": "Unauthorized: invalid or missing API token"})
            writer.write(resp)
            await writer.drain()
            return

        if headers.get("upgrade", "").lower() == "websocket" and path == "/ws":
            await handle_ws_client(state, reader, writer, headers)
            return

        if headers.get("expect", "").lower() == "100-continue":
            writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            await writer.drain()

        content_length = int(headers.get("content-length", "0") or "0")
        if content_length > 20 * 1024 * 1024:
            writer.write(json_response(400, {"error": "Request body too large"}))
            await writer.drain()
            return
        body_bytes = await reader.readexactly(content_length) if content_length > 0 else b""

        resp = await handle_http_api(state, method, path, query, body_bytes)
        writer.write(resp)
        await writer.drain()
    except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError, OSError):
        pass
    except Exception as exc:
        try:
            writer.write(json_response(500, {"error": str(exc)}))
            await writer.drain()
        except Exception:
            pass
    finally:
        if not writer.is_closing():
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass


async def run_server(args: argparse.Namespace) -> None:
    state = BridgeState(
        token=args.token,
        webhook_url=args.webhook,
        webhook_secret=args.webhook_secret,
    )
    server = await asyncio.start_server(
        lambda r, w: handle_connection(state, r, w),
        host=args.host,
        port=args.port,
        limit=MAX_HEADER_BYTES + 4096,
    )

    print("=" * 60, flush=True)
    print("StyleAgent Local Bridge running", flush=True)
    print(f"  HTTP API (for agents):   http://{args.host}:{args.port}/api/help", flush=True)
    print(f"  WebSocket (extension):   ws://{args.host}:{args.port}/ws", flush=True)
    print(f"  Auth token:              {'enabled' if args.token else 'disabled (localhost only)'}", flush=True)
    print(f"  Outgoing webhook:        {args.webhook or '(none)'}", flush=True)
    print("=" * 60, flush=True)

    async with server:
        await server.serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser(description="StyleAgent Local Bridge Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=43210, help="Bind port (default: 43210)")
    parser.add_argument("--token", default=os.environ.get("STYLEAGENT_TOKEN", ""), help="Optional shared auth token")
    parser.add_argument("--webhook", default=os.environ.get("STYLEAGENT_WEBHOOK", ""), help="Optional outgoing webhook URL")
    parser.add_argument("--webhook-secret", default=os.environ.get("STYLEAGENT_WEBHOOK_SECRET", ""), help="Optional HMAC-SHA256 webhook secret")
    args = parser.parse_args()

    try:
        asyncio.run(run_server(args))
    except KeyboardInterrupt:
        print("\n[bridge] stopped.", flush=True)


if __name__ == "__main__":
    main()