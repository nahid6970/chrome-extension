#!/usr/bin/env python3
"""
Zero-dependency CLI client for local AI agents (or humans) to inspect and style
the active website through the StyleAgent bridge server.

Examples:
    python bridge/agent_cli.py status
    python bridge/agent_cli.py dom --mode simplified
    python bridge/agent_cli.py screenshot page.png
    python bridge/agent_cli.py styles "header a"
    python bridge/agent_cli.py css-set "body { font-family: Inter, sans-serif; }"
    python bridge/agent_cli.py css-append "button { border-radius: 10px !important; }"
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional


def request(
    base_url: str,
    token: str,
    method: str,
    path: str,
    payload: Optional[dict[str, Any]] = None,
    raw: bool = False,
) -> Any:
    url = base_url.rstrip("/") + path
    headers = {"Accept": "*/*"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            body = resp.read()
            return body if raw else json.loads(body.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        print(f"HTTP {exc.code}: {err_body}", file=sys.stderr)
        sys.exit(1)
    except urllib.error.URLError as exc:
        print(f"Connection error: {exc.reason} (is bridge/server.py running?)", file=sys.stderr)
        sys.exit(1)


def read_css_arg(css_arg: Optional[str], file_arg: Optional[str]) -> str:
    if file_arg:
        return Path(file_arg).read_text(encoding="utf-8")
    if css_arg is not None:
        return css_arg
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise SystemExit("Provide CSS string, --file <path>, or pipe via stdin.")


def main() -> None:
    parser = argparse.ArgumentParser(description="StyleAgent CLI for local agents")
    parser.add_argument("--url", default=os.environ.get("STYLEAGENT_URL", "http://127.0.0.1:43210"))
    parser.add_argument("--token", default=os.environ.get("STYLEAGENT_TOKEN", ""))
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status")
    sub.add_parser("tabs")

    p_info = sub.add_parser("info")
    p_info.add_argument("--tab-id", type=int)

    p_dom = sub.add_parser("dom")
    p_dom.add_argument("--tab-id", type=int)
    p_dom.add_argument("--mode", choices=["simplified", "tree", "html"], default="simplified")
    p_dom.add_argument("--selector", default="body")
    p_dom.add_argument("--max-depth", type=int, default=6)
    p_dom.add_argument("--max-length", type=int, default=40000)
    p_dom.add_argument("--styles", action="store_true")
    p_dom.add_argument("--rects", action="store_true")

    p_shot = sub.add_parser("screenshot")
    p_shot.add_argument("output", help="Output image path, e.g. page.png")
    p_shot.add_argument("--tab-id", type=int)
    p_shot.add_argument("--format", choices=["png", "jpeg"], default="png")
    p_shot.add_argument("--quality", type=int, default=85)
    p_shot.add_argument("--focus", action="store_true")

    p_styles = sub.add_parser("styles")
    p_styles.add_argument("selector")
    p_styles.add_argument("--tab-id", type=int)
    p_styles.add_argument("--props", help="Comma-separated CSS property names")

    p_hl = sub.add_parser("highlight")
    p_hl.add_argument("selector")
    p_hl.add_argument("--duration", type=int, default=2500)
    p_hl.add_argument("--tab-id", type=int)

    p_cget = sub.add_parser("css-get")
    p_cget.add_argument("--host")
    p_cget.add_argument("--tab-id", type=int)

    sub.add_parser("css-all")

    for name in ("css-set", "css-append", "css-preview"):
        p = sub.add_parser(name)
        p.add_argument("css", nargs="?")
        p.add_argument("--file")
        p.add_argument("--host")
        p.add_argument("--tab-id", type=int)

    p_rev = sub.add_parser("css-revert")
    p_rev.add_argument("--tab-id", type=int)

    p_tog = sub.add_parser("css-toggle")
    p_tog.add_argument("--host")
    p_tog.add_argument("--tab-id", type=int)
    p_tog.add_argument("--enabled", choices=["true", "false"])

    p_del = sub.add_parser("css-delete")
    p_del.add_argument("--host")
    p_del.add_argument("--tab-id", type=int)

    p_ev = sub.add_parser("events")
    p_ev.add_argument("--limit", type=int, default=20)

    p_wh = sub.add_parser("webhook")
    p_wh.add_argument("webhook_url", nargs="?")
    p_wh.add_argument("--secret")

    args = parser.parse_args()
    out: Any

    if args.cmd == "status":
        out = request(args.url, args.token, "GET", "/api/status")
    elif args.cmd == "tabs":
        out = request(args.url, args.token, "GET", "/api/tabs")
    elif args.cmd == "info":
        qs = f"?tabId={args.tab_id}" if args.tab_id is not None else ""
        out = request(args.url, args.token, "GET", f"/api/page/info{qs}")
    elif args.cmd == "dom":
        params = {
            "mode": args.mode,
            "selector": args.selector,
            "maxDepth": str(args.max_depth),
            "maxLength": str(args.max_length),
            "includeStyles": str(args.styles).lower(),
            "includeRects": str(args.rects).lower(),
        }
        if args.tab_id is not None:
            params["tabId"] = str(args.tab_id)
        out = request(args.url, args.token, "GET", "/api/page/dom?" + urllib.parse.urlencode(params))
        if args.mode in ("simplified", "html") and "content" in out:
            print(out["content"])
            return
    elif args.cmd == "screenshot":
        params = {
            "format": args.format,
            "quality": str(args.quality),
            "raw": "1",
            "focus": str(args.focus).lower(),
        }
        if args.tab_id is not None:
            params["tabId"] = str(args.tab_id)
        img = request(args.url, args.token, "GET", "/api/page/screenshot?" + urllib.parse.urlencode(params), raw=True)
        Path(args.output).write_bytes(img)
        print(f"Saved screenshot ({len(img)} bytes) -> {args.output}")
        return
    elif args.cmd == "styles":
        payload: dict[str, Any] = {"selector": args.selector}
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        if args.props:
            payload["properties"] = [p.strip() for p in args.props.split(",") if p.strip()]
        out = request(args.url, args.token, "POST", "/api/page/styles", payload)
    elif args.cmd == "highlight":
        payload = {"selector": args.selector, "durationMs": args.duration}
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        out = request(args.url, args.token, "POST", "/api/page/highlight", payload)
    elif args.cmd == "css-get":
        params = {}
        if args.host:
            params["host"] = args.host
        if args.tab_id is not None:
            params["tabId"] = str(args.tab_id)
        qs = ("?" + urllib.parse.urlencode(params)) if params else ""
        out = request(args.url, args.token, "GET", f"/api/css{qs}")
    elif args.cmd == "css-all":
        out = request(args.url, args.token, "GET", "/api/css/all")
    elif args.cmd in ("css-set", "css-append"):
        css = read_css_arg(args.css, args.file)
        payload = {"css": css, "mode": "append" if args.cmd == "css-append" else "replace"}
        if args.host:
            payload["host"] = args.host
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        out = request(args.url, args.token, "POST", "/api/css", payload)
    elif args.cmd == "css-preview":
        css = read_css_arg(args.css, args.file)
        payload = {"css": css}
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        out = request(args.url, args.token, "POST", "/api/css/preview", payload)
    elif args.cmd == "css-revert":
        payload = {"revert": True}
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        out = request(args.url, args.token, "POST", "/api/css/preview", payload)
    elif args.cmd == "css-toggle":
        payload = {}
        if args.host:
            payload["host"] = args.host
        if args.tab_id is not None:
            payload["tabId"] = args.tab_id
        if args.enabled is not None:
            payload["enabled"] = args.enabled == "true"
        out = request(args.url, args.token, "POST", "/api/css/toggle", payload)
    elif args.cmd == "css-delete":
        params = {}
        if args.host:
            params["host"] = args.host
        if args.tab_id is not None:
            params["tabId"] = str(args.tab_id)
        qs = ("?" + urllib.parse.urlencode(params)) if params else ""
        out = request(args.url, args.token, "DELETE", f"/api/css{qs}")
    elif args.cmd == "events":
        out = request(args.url, args.token, "GET", f"/api/events?limit={args.limit}")
    elif args.cmd == "webhook":
        if args.webhook_url is None:
            out = request(args.url, args.token, "GET", "/api/webhook")
        else:
            payload = {"url": args.webhook_url}
            if args.secret is not None:
                payload["secret"] = args.secret
            out = request(args.url, args.token, "POST", "/api/webhook", payload)
    else:
        raise SystemExit(f"Unknown command: {args.cmd}")

    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()