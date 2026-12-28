# Board WebSocket Transport — Integration, Testing & Staging Plan

This document covers the opt-in WebSocket Hibernation transport integrated into the unified Canvas Board Worker (`worker/src/{index,auth,room,board-assets}.js`) and shared board renderer (`src/board/view.js`), its local `workerd`/Miniflare integration tests (`test/worker-websocket.test.js`), the gated synthetic staging benchmark (`worker/test/transport/staging-benchmark.js`), and the remaining real-device mobile verification plan.

> **Scope & Limitations:** Local verification runs the actual built Worker, SQLite Durable Object (`CanvasBoardRoom`), WebSocket Hibernation handlers, and Playwright Chromium against simulated loopback EmDash OAuth/MCP endpoints. Local `workerd` runs do **not** prove Cloudflare edge Durable Object hibernation eviction or real mobile radio behavior; those require separate approval for a disposable staging deploy and registered-phone Wi-Fi and cellular passes (§2–§3).

## Transport, Authorization & Hibernation Invariants

- **Default 650 ms HTTP polling; opt-in WebSockets**:
  - WebSockets are disabled by default (`BOARD_WS_ENABLED` unset). `GET /api/ws` returns `404 WEBSOCKET_DISABLED` and `/board` boots in `650 ms` HTTP polling mode.
  - Setting `BOARD_WS_ENABLED=1` enables `GET /api/ws` and opts `/board` into `"auto"` mode (tries WebSockets, falls back cleanly to `650 ms` HTTP polling on transport failure; `?transport=polling` forces polling).
  - The manual/offline Canvas path (without Pi, MCP, or Worker) is unchanged.
- **Cloudflare Durable Object Hibernation API (`CanvasBoardRoom`)**:
  - Accepts sockets via `ctx.acceptWebSocket(ws, tags)` with opaque SHA-256 board and session tags (`<= 10` tags, `<= 256` chars each).
  - Registers `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` in the constructor and holds zero `setInterval`/`setTimeout` timers inside the Durable Object.
  - Stores compact metadata (`<= 16,384` bytes) in `ws.serializeAttachment()` with **zero credentials** (`accessToken`, `refreshToken`, `verifier`, etc. forbidden) and **zero persisted previews** (`preview`, `previews`, `srcdoc`, `previewHtml` forbidden).
  - Normalizes non-sendable close codes (`1004, 1005, 1006, 1015`) in `webSocketClose`.
- **Origin, Session, Revocation & View-Only Enforcement**:
  - Verifies exact same-origin `Origin`, `HttpOnly` session cookie, allowlisted `ALLOWED_EMDASH_ORIGINS`, target binding (`site`, `plugin`, `share`), and live EmDash MCP `board_open` access on upgrade, operations, signout, revocation, resumed connections, and before peer broadcasts.
  - Revoked, signed-out, or expired sessions receive **zero** subsequent broadcasts, close with `4403` (`ACCESS_REVOKED`), and halt the browser client terminally (no reconnect loop, no polling fallback, local cards and cached previews wiped).
  - Transient upstream `503` failures remain retryable without destroying sessions.
  - Server-enforced view-only restrictions (`BOARD_READ_ONLY_SHARES`, `BOARD_ROLE_MODE=viewer`, or trusted EmDash `board_open` `role: "viewer"` / `readOnly: true`) block HTTP `/api/state` mutations (`403 FORBIDDEN_READ_ONLY`), HTTP `/api/propose` (`403 FORBIDDEN_READ_ONLY`, `0` MCP `board_propose` calls), and WS `move`/`drag`/`drag_end` (`FORBIDDEN_READ_ONLY`, `0` mutations, `0` SQLite writes, `0` broadcasts). Historical editor authorization is preserved when no restriction option is set. Client-supplied roles are never trusted and EmDash grants are never enlarged.
- **Exact 16 KiB UTF-8 Byte Guard & Consistent State**:
  - Incoming WS frames are measured in UTF-8 bytes **before** `JSON.parse`: `<= 16,384` bytes accepted (including multibyte UTF-8 characters where `string.length < 16384`), `>= 16,385` bytes rejected with `PAYLOAD_TOO_LARGE` and `0` side effects.
  - HTTP `/api/state` moves and WS `move` frames share the same SQLite `cards` version check and `board_ws_events` sequence counter (`seq`); stale versions are rejected on both paths with `0` mutation, `0` SQLite writes, and `0` broadcasts.
  - Ephemeral `drag` and `drag_end` frames from editors broadcast live to authorized peers on the same board with **0 SQLite writes** and **0 sequence increments**.
  - Initial open sends one preview-free `snapshot` (no duplicate `sync`); explicit reconnect (`reconnect=1`) sends `{ type: "sync", sinceSeq }` including `sinceSeq: 0` (replaying exact events `1..N` when unpruned) and falls back to an authoritative preview-free `snapshot` on `TRUNCATED`, `SEQ_AHEAD`, or `GAP_DETECTED`.

## 1. Local Verification Commands

```sh
# Built Worker + SQLite DO + Playwright Chromium + end-to-end benchmark (in standard root test path)
node --test test/worker-websocket.test.js

# Full root Canvas verification suite (requires pinned template-store & workspace archives per README)
npm test

# Pure-Node Worker unit + staging benchmark safety-gate tests
npm --prefix worker test

# Fail-closed CLI check (must exit 1 with BENCH_NOT_ENABLED and 0 network calls)
node worker/test/transport/staging-benchmark.js

# Workflow check
actionlint -color -shellcheck='' -pyflakes=''
```

## 2. Authorized Disposable Staging Benchmark

Only with separate approval, deploy an isolated disposable Worker **and** EmDash site containing a fresh synthetic share, a single unplaced design (`version: null`, `seq: 0`), and two authorized testers. Set `BOARD_WS_ENABLED=1`, `BOARD_DISPOSABLE_TARGET=1`, and `BOARD_BUILD_REVISION=<exact 40-hex commit SHA>` **only** on the disposable target (never on shared or production Workers).

For an approved local integrated build:

```sh
export CANVAS_STAGING_BENCH_RUN=1 CANVAS_STAGING_DISPOSABLE=1
export CANVAS_STAGING_EXPECTED_REVISION='<deployed-40-hex-sha>'
export CANVAS_STAGING_SYNTHETIC_BOARD_ID='bench-synthetic-<lowercase-share-uuid>'
export CANVAS_STAGING_PLUGIN_ID='dinkus-canvas'
CANVAS_STAGING_TARGET_URL=http://127.0.0.1:8787 \
CANVAS_STAGING_CONFIRM_HOST=127.0.0.1:8787 \
CANVAS_STAGING_SITE_ORIGIN=http://127.0.0.1:4321 \
node worker/test/transport/staging-benchmark.js --local
```

For a separately approved staging deployment, set the four exports for that build and omit `--local`:

```sh
CANVAS_STAGING_TARGET_URL=https://board-staging.example \
CANVAS_STAGING_CONFIRM_HOST=board-staging.example \
CANVAS_STAGING_SITE_ORIGIN=https://shop-sandbox.example \
node worker/test/transport/staging-benchmark.js
```

- `GET /health` must not redirect and must return `{ ok: true, service: "dinkus-canvas-board", disposable: true, revision: "<exact 40-hex SHA>" }` before browser launch, after sign-in, and after measurement.
- Both fresh Chromium contexts complete ordinary `/open` -> EmDash OAuth consent -> `/callback` -> `/board` sign-in manually. No imported profiles, magic auth headers, or credential inputs are accepted.
- The benchmark runs `createBoardTransportClient` from `/assets/board.js` against `/api/ws` and `/api/state` (aborting `/assets/app.js` so live counts isolate the transport layer, recorded as `measurementScope.harness = "transport_client_only"`), testing `sinceSeq: 0` offline replay, varied seeded send timing spanning the full `650 ms` polling phase, active and idle windows, observed vs unknown server telemetry counters (`doRequests`, `sqliteRowsRead`, `sqliteRowsWritten`), honest hibernation eviction classification, and separate modeled cost.

## 3. Real Device Verification Plan (Separate Approval Required)

> Desktop Chromium throttling and local `workerd` runs are **not** mobile device or cloud hibernation evidence.

Run two separate passes on an actual registered phone against the verified disposable staging target (synthetic board only):

- **Pass A — Registered Phone on Wi-Fi**: initial open (no duplicate sync), touch drag & two-finger pinch zoom, ephemeral drag preview, committed drop persistence, `>= 2 min` background/lock-screen resume with `sinceSeq` replay (`0` dropped), idle window past Cloudflare DO hibernation to check `observed_eviction_and_wake`, and access revocation (`4403`, cleared DOM, zero retries).
- **Pass B — Registered Phone on Cellular (Wi-Fi Off)**: repeat initial open, touch drag/pinch, ephemeral drag, committed drops, background resume, cellular -> airplane mode (10s) -> cellular and cellular -> Wi-Fi handoffs (`0` dropped), and `650 ms` polling fallback when WS is disabled or blocked.

## 4. Modeled Cost per Idle & Active Board-Hour

`modelBoardHourCost({ pricing, idle, active })` in `worker/test/transport/staging-benchmark.js` reports marginal USD cost separately from observed transport-only runtime counters, using configurable Cloudflare Workers Paid Plan & Durable Objects SQLite rates (checked `2026-12-28`, excluding the `$5.00/mo` base subscription). `websocketHibernation` includes the shipped `connectBoard` periodic `10 s` authoritative `/api/state` metadata refresh (`720` HTTP/DO requests and `1,440` presence SQLite writes per board-hour for 2 peers), while `websocketTransportOnly` isolates the WebSocket transport layer without periodic metadata refreshes:

| Metered Dimension | Paid Plan Default (Configurable) | Notes from Official Docs |
| --- | --- | --- |
| Worker Requests | `$0.30 / 1M` (after 10M/mo) | WS `Upgrade` = 1 request; subsequent WS frames = 0 Worker requests |
| Worker CPU Time | `$0.02 / 1M CPU-ms` (after 30M/mo) | No Worker wall-clock duration charge |
| DO Requests | `$0.15 / 1M` (after 1M/mo) | Incoming WS messages billed at `20:1`; outgoing WS & auto-response = `$0` |
| DO Duration | `$12.50 / 1M GB-s` (after 400k/mo) | `128 MB` (`0.125 GB`) while active; `0 GB-s` while hibernated |
| DO SQLite Rows Read | `$0.001 / 1M` (after 25B/mo) | Per-row SQLite reads |
| DO SQLite Rows Written | `$1.00 / 1M` (after 50M/mo) | Ephemeral drags = `0` writes on WS |

## 5. Follow-Up (Requires Separate Approval)

1. Deploy a disposable staging Worker from the merged commit SHA with `BOARD_WS_ENABLED=1`, `BOARD_DISPOSABLE_TARGET=1`, and `BOARD_BUILD_REVISION=<sha>`.
2. Run `node worker/test/transport/staging-benchmark.js` against the disposable staging target with two manually authorized testers and record `observed_eviction_and_wake`, latency `p50`/`p95`, `droppedCount === 0`, and observed server telemetry.
3. Execute Pass A (Wi-Fi) and Pass B (Cellular) on a registered phone and attach separate evidence sections.
