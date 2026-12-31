# StyleAgent

A **Stylebot-like Chrome extension** for live per-website CSS customization with a **zero-dependency local HTTP/WebSocket bridge**, so your local AI agents can inspect the website you're viewing (DOM, computed styles, screenshots, picked elements), preview or apply CSS live, and save rules per site.

> Because Chrome MV3 extensions cannot open a listening TCP port directly, the extension connects over WebSocket to `bridge/server.py`, which exposes a clean REST API + outgoing webhooks on `http://127.0.0.1:43210`.

---

## Quick Start

### 1. Load the Chrome Extension
1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder.
4. Pin **StyleAgent** to your toolbar.

### 2. Start the Local Bridge (no `pip install` needed)
```bash
python bridge/server.py
```

Optional flags:
```bash
python bridge/server.py --port 43210 --token mysecret --webhook http://127.0.0.1:9000/hook --webhook-secret whsec
```

The extension automatically connects to `ws://127.0.0.1:43210/ws` (configurable in the **Agent** tab of the popup). The header pill turns green (**Agent On**) once linked.

---

## Extension Features

- **CSS Editor** — Live per-host CSS editor (`host` preserves port for `localhost:3000` vs `localhost:5173`), live preview while typing, `Tab` indentation, `Ctrl+S`/`Cmd+S` save, quick snippets (Dark Mode, Clean Font, Hide Scrollbar, Round Cards, Focus Width), and pop-out full-tab editor (`⤢`).
- **CSP-Safe Injection** — Uses `chrome.scripting.insertCSS` / `removeCSS` (AUTHOR origin), so custom styles work even on strict-CSP sites without polluting the DOM or breaking React hydration.
- **Element Picker & Visual Builder** — Click **Pick Element on Page**, hover & click any element to capture its CSS selector, bounding rect, and computed styles. It copies the selector, fires an `element_picked` event to your local agent, and unlocks quick visual style controls.
- **Sites Manager** — Toggle, edit, filter, delete, export, and import all saved per-site rules as JSON.
- **Agent Settings** — Configure Bridge WebSocket URL, optional bearer token, auto-reconnect, and outgoing webhook URL.

---

## Agent API Reference (`http://127.0.0.1:43210`)

Full machine-readable listing: `GET /api/help`

| Method & Path | Purpose |
|---|---|
| `GET /api/status` | Bridge health, extension connection state, active tab summary |
| `GET /api/tabs` | List open browser tabs and whether custom CSS is active |
| `GET /api/page/info?tabId=` | URL, host, title, viewport, scroll, document size, colors |
| `GET /api/page/dom?mode=simplified\|tree\|html&selector=body&maxDepth=6&maxLength=40000` | Clean token-efficient DOM snapshot (strips scripts/styles/huge SVGs/data URLs) |
| `GET /api/page/screenshot?format=png\|jpeg&raw=1&focus=false` | Capture visible tab screenshot (raw image bytes when `raw=1`, else base64 JSON) |
| `POST /api/page/styles` | Inspect computed CSS for `{ selector, properties?, limit?, tabId? }` |
| `POST /api/page/highlight` | Highlight matching elements on the page `{ selector, durationMs?, tabId? }` |
| `POST /api/page/inspect-point` | Inspect element at `{ x, y, tabId? }` |
| `GET /api/css?host=&tabId=` | Get saved CSS rule for a site (defaults to active tab) |
| `GET /api/css/all` | List all saved site CSS rules |
| `POST /api/css` | Save & apply CSS: `{ host?, tabId?, css, enabled?, mode: "replace"\|"append", notes? }` |
| `POST /api/css/preview` | Live preview CSS without saving (`{ css, tabId? }`), or `{ revert: true }` |
| `POST /api/css/toggle` | Toggle site CSS: `{ host?, tabId?, enabled? }` |
| `DELETE /api/css?host=&tabId=` | Delete saved CSS for a site |
| `GET /api/css/export` / `POST /api/css/import` | Export or import saved rules JSON |
| `GET /api/events?limit=50` | Poll recent events (`tab_activated`, `tab_updated`, `css_updated`, `element_picked`) |
| `GET /api/webhook` / `POST /api/webhook` | Read or update outgoing webhook `{ url, secret? }` |

---

## CLI Examples (`bridge/agent_cli.py`)

```bash
# Check connection & active tab
python bridge/agent_cli.py status

# Inspect simplified DOM
python bridge/agent_cli.py dom --mode simplified --max-depth 5

# Capture screenshot of the current website
python bridge/agent_cli.py screenshot current.png

# Inspect computed styles for buttons
python bridge/agent_cli.py styles "button" --props color,backgroundColor,padding,borderRadius

# Temporarily preview CSS without saving
python bridge/agent_cli.py css-preview "body { background: #0f172a !important; color: #e2e8f0 !important; }"

# Save & permanently apply CSS for the current site
python bridge/agent_cli.py css-set "header { backdrop-filter: blur(12px) !important; }"

# Append additional CSS rules to the site
python bridge/agent_cli.py css-append "a { text-decoration: none !important; }"

# Revert a preview back to saved CSS
python bridge/agent_cli.py css-revert
```

## Outgoing Webhooks

Configure a webhook via `--webhook http://127.0.0.1:9000/hook`, `POST /api/webhook`, or the extension's **Agent** tab. The bridge sends JSON POSTs:

```json
{
  "id": "a1b2c3d4",
  "event": "element_picked",
  "timestamp": "2026-12-31T15:00:00+00:00",
  "data": { "host": "example.com", "selector": "button.cta", "rect": { ... }, "computed": { ... } }
}
```

If `--webhook-secret` is set, requests include `X-StyleAgent-Signature: sha256=<hmac>`.

## Security Notes

- The bridge binds to `127.0.0.1` (localhost only) by default.
- Use `--token <secret>` (or `STYLEAGENT_TOKEN`) and enter the same token in the extension's **Agent** tab if you want authenticated access.
- `chrome://`, `edge://`, and Chrome Web Store pages cannot be modified by extensions.

## Troubleshooting

- **Extension shows Offline**: Ensure `python bridge/server.py` is running and the URL/token in the **Agent** tab matches.
- **Agent gets `Cannot access tab content script`**: Happens rarely on tabs loaded before installation — StyleAgent auto-injects `content.js` on demand, except on restricted browser pages.
- **Screenshot fails on non-active tab**: Pass `focus=true` or switch to the target tab first (Chrome's `captureVisibleTab` only captures the active tab of its window).