# Board WebSocket Transport — Testing & Staging Plan

This document covers the isolated opt-in WebSocket transport helpers (`worker/src/transport/`), their unit tests, the gated synthetic staging benchmark (`worker/test/transport/staging-benchmark.js`), the real-device mobile test plan, and the Phase 2 unified Worker integration checklist.

> **Boundary:** Browser transport clients can be exercised over real loopback HTTP and WebSockets. This is not built Worker, OAuth, rendered UI, cloud eviction, staging, or phone proof. The unified Worker still needs the integration in §5.

## Transport & Hibernation Invariants

The helpers implement Cloudflare's [Durable Objects WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) and preserve the existing `650 ms` polling path as default when WebSockets are not opted in or fail to upgrade:

- **Hibernation lifecycle**: Accepts sockets with `ctx.acceptWebSocket(ws, tags)` (max 10 tags, max 256 chars each), stores compact preview-free metadata with `ws.serializeAttachment()` (max 16,384 bytes), registers `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` so keepalives do not wake a hibernated Durable Object, holds no `setInterval`/`setTimeout` timers inside the Durable Object, and normalizes close codes in `webSocketClose`.
- **Exact UTF-8 byte guard**: Incoming frames of `<= 16,384` UTF-8 bytes are accepted; `>= 16,385` UTF-8 bytes are rejected before `JSON.parse`, auth checks, writes, or broadcasts — including multibyte UTF-8 characters (2-, 3-, and 4-byte sequences where `string.length < 16384`).
- **Role & permission recheck**: Current store/board access and role (`editor` or `viewer`) are rechecked on upgrade and before writes/broadcasts. The `viewer` role is strictly read-only (`sync` and `ping` only) and rejected with `FORBIDDEN_READ_ONLY` before any durable write or peer broadcast, including after mid-session role downgrade. Transient upstream failures (`503`) remain retryable without destroying sessions; hard revocations close sockets with `4403` and halt the client without reconnecting or falling back to polling.
- **Same-store / same-board isolation**: Board keys and opaque SHA-256 Hibernation tags bind `(storeId, projectId, boardId)` so identical board or share IDs on different stores cannot cross-deliver events, presence, or replays.
- **No persisted previews**: Preview markup (`preview`, `previews`, `srcdoc`, `previewHtml`) is rejected from WebSocket frames, serialized attachments, snapshots, and SQLite replay rows.
- **Ephemeral drags**: `drag` and `drag_end` frames from editors broadcast to peers on the same board with **0 SQLite writes** and **0 sequence increments**.
- **Reconnect & bounded replay**:
  - Initial open sends a single `snapshot` frame; the client sends no duplicate `sync` on open.
  - Explicit reconnect sends `{ type: "sync", sinceSeq }` — including `sinceSeq: 0`, which deterministically replays events `1..N` whenever event `1` has not been pruned.
  - When `sinceSeq` predates the bounded retention window (`TRUNCATED`) or exceeds server sequence (`SEQ_AHEAD`), the server falls back to an authoritative preview-free `snapshot`.

## 1. Local Unit Tests & Benchmark Self-Test (Phase 1)

Run the isolated transport unit tests and local benchmark measurement/gate tests (no network calls, no credentials, no deployed target):

```sh
node --test worker/test/transport/*.test.js
npm --prefix worker test
```

Running the staging benchmark entrypoint without safety flags must fail closed with `BENCH_NOT_ENABLED` and exit code `1`:

```sh
node worker/test/transport/staging-benchmark.js
```

### Opt-in loopback exercise

With the repo's Node version, root dependencies (`playwright`, `ws`) and matching Chromium already installed:

```sh
node --test worker/test/transport/loopback.js
```

This starts an ephemeral `127.0.0.1` listener, serves the unmodified transport modules and static synthetic documents, uses `createBoardSocketTransport` with in-memory SQLite replay, and closes everything on exit. No users, authentication, Worker or external endpoints. A fixture-only revision sentinel tests equality, not build provenance. It first rejects a mismatched second board, then runs both drivers headlessly. The second runtime probe recreates the transport on the same sockets **only in the fixture**.

## 2. Authorized disposable benchmark (after integration)

Only with separate approval, provision an isolated disposable Worker **and** EmDash site containing just a new synthetic share, a single unplaced design (`version: null`, `seq: 0`) and two authorized testers. No other traffic. This test commits moves; use a new share per run. A naming convention alone cannot establish isolation. Obtain the exact site, plugin ID and share UUID from the normal Open board link; do not supply a session or callback URL.

Use the following for an approved **local** integrated build (replace the two placeholders):

```sh
export CANVAS_STAGING_BENCH_RUN=1 CANVAS_STAGING_DISPOSABLE=1
export CANVAS_STAGING_EXPECTED_REVISION='<deployed-40-hex-sha>'
export CANVAS_STAGING_SYNTHETIC_BOARD_ID='bench-synthetic-<lowercase-share-uuid>'
export CANVAS_STAGING_PLUGIN_ID='canvas' # replace if different
CANVAS_STAGING_TARGET_URL=http://127.0.0.1:8787 \
CANVAS_STAGING_CONFIRM_HOST=127.0.0.1:8787 \
CANVAS_STAGING_SITE_ORIGIN=http://127.0.0.1:4321 \
node worker/test/transport/staging-benchmark.js --local
```

For a separately approved **staging** build set the four exports above for that build and its fresh share, then omit `--local`:

```sh
CANVAS_STAGING_TARGET_URL=https://board-staging.example \
CANVAS_STAGING_CONFIRM_HOST=board-staging.example \
CANVAS_STAGING_SITE_ORIGIN=https://shop-sandbox.example \
node worker/test/transport/staging-benchmark.js
```

- Local mode requires both origins to be HTTP `127.0.0.1` with explicit ports. Otherwise both must be canonical HTTPS origins, no port/path/credentials/query/fragment, no production labels, with a separate `staging`, `sandbox`, `test`, `disposable` or `ephemeral` token in the leftmost DNS label. `workers.dev` alone does not qualify. Confirmation includes any port.
- `GET /health` must not redirect and must report `{ok:true, service:"dinkus-canvas-board", disposable:true, revision:"<exact SHA>"}` before browser launch, after sign-in and after measurement. The last two fields require integration. Never set the disposable marker on shared or production targets.
- An authorized tester manually completes ordinary `/open?site=…&plugin=…&share=…` → EmDash consent → `/callback` → `/board` in **both** fresh Chromium contexts within five minutes. No imported profiles, storage, headers, automation of sign-in or credential inputs. Do not enable tracing or browser debug logs. Leave both windows alone after consent. The harness blocks `/assets/app.js` to avoid a second polling loop, not the login or authorization checks. It runs the actual `createBoardTransportClient` in each document, not pointer gestures or rendering.

### Contract and evidence

- Reference `d7bd82a9` uses `#board-bootstrap.target = {site,plugin,share}` and same-origin JSON `POST /api/state` with `{target, includePreviews:false, change?:{id,x,y,version}}`. The synthetic prefix is a gate, not part of the UUID. Both bootstrap targets, HTTP `boardId`, placement and initial WS snapshots must agree before any moves. Conflicts, access errors and mismatched versions fail closed.
- Provisional paths in `worker/test/transport/browser-driver.js`: serve `/assets/transport/client.js` and its relative modules, and upgrade `/api/ws?site=…&plugin=…&share=…` with `reconnect=1` only on resume. Enforce the target against the browser session on the server. Use the helper's snapshot, ack, event, replay and JSON ping/pong shapes; committed `event.payload` carries `clientOpId` and `card`. Verify CSP permits same-origin WS. These are **not** routes already available in the reference.
- Pause, close and freeze the receiver in Chromium at sequence zero. Commit three changes, thaw, and check one sync from zero and the ordered replay of all three operations. This is a controlled desktop disconnect, not mobile background behavior.
- Compare the same placement, start point, coordinates and seeded absolute schedule. `CANVAS_STAGING_SEED` defaults to `20261228`, `CANVAS_STAGING_MOVE_COUNT` to `24` (4–200). Jitter spans a full poll period with one period of headroom. No waiting for peer delivery between sends. Actual offsets expose sender stalls. Peer callback time minus sender time uses `performance.timeOrigin + performance.now()` on one machine. Only matching versions/coordinates (and WS operation and sequence) count. Nearest-rank p50/p95 exclude misses; unseen or coalesced movements after two final polling periods count as loss and fail the run.
- Each mode reports active and idle durations and client-side HTTP requests, accepted logical moves, WS upgrades and frames; setup, replay, probes and reset are outside active/idle. The `650 ms` polling timer skips busy ticks. `CANVAS_STAGING_IDLE_WINDOW_MS` defaults to `30000` per mode (1500–300000). Optional authenticated `/api/state` `telemetry` monotonic board counters (`doRequests`, `sqliteRowsRead`, `sqliteRowsWritten`) are differenced across each active+idle run, including the ending state probe. Missing or regressed counters are unknown, never inferred from ACKs or the separate cost model.
- JSON ping probes bracket WS idle. A changed instance ID, later boot time and uninterrupted sockets are evidence of wake on a verified cloud deployment. Missing metadata, unchanged instance, reconnect and local simulation do not prove cloud eviction. An `ok` delivery run alone is not eviction evidence.

## 3. Real Device Verification Plan (Phase 2 — Separate Wi-Fi & Cellular Passes)

> **No browser-only simulation claims**: Desktop Chromium DevTools throttling, synthetic loopback tests, and local `workerd` runs are **not** mobile device evidence and must never be reported as such.

Run two **separate** test passes on an actual registered phone against the verified disposable staging target (synthetic board only, no real store data):

### Pass A — Registered Phone on Wi-Fi
1. Open the disposable staging board on the phone (opt-in WebSocket enabled) and a second peer on desktop.
2. Verify initial load renders once (no duplicate sync) and touch drag + two-finger pinch zoom work without triggering spurious commits.
3. Verify ephemeral drag smoothness on the second peer and committed drop persistence.
4. Background the phone browser / lock screen for `>= 2 minutes`, emit 3 moves from desktop, then resume the phone tab:
   - Record whether the socket stayed connected or closed with `1006`, reconnect time to synced state, and verify 0 dropped moves (including a pass starting at `seq = 0`).
5. Leave the board idle on Wi-Fi past the Cloudflare Durable Object hibernation window, then send a move and record whether `observed_eviction_and_wake` occurred.
6. Revoke the phone user's access in the staging host and verify immediate `4403` disconnect, cleared cards, and zero background retries.

### Pass B — Registered Phone on Cellular (Wi-Fi Off)
1. Disable Wi-Fi on the registered phone so all traffic traverses cellular radio.
2. Repeat steps 1–4 from Pass A (initial open, touch drag/pinch, ephemeral drag, committed drops, background/lock screen resume with `1006` recovery).
3. Perform a live network transition (cellular -> airplane mode for 10 seconds -> cellular, and cellular -> Wi-Fi handoff) while desktop commits moves; verify backoff + jitter reconnect, exact `sinceSeq` replay or truncation snapshot fallback, and 0 dropped moves.
4. Verify `650 ms` polling fallback when WebSocket upgrade is blocked or disabled on cellular.

Record Pass A (Wi-Fi) and Pass B (Cellular) in separate sections of the Phase 2 proof packet with device model, OS/browser version, exact staging commit SHA, and timestamps.

## 4. Modeled Cost per Idle & Active Board-Hour

`modelBoardHourCost({ pricing, idle, active })` in `worker/test/transport/staging-benchmark.js` computes marginal USD cost beyond monthly included allocations (excluding the `$5.00/mo` Workers Paid base subscription). Default rates are taken from official Cloudflare documentation checked `2026-12-28` ([Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)), and **every coefficient is configurable** via the `pricing` override object:

| Metered Dimension | Paid Plan Default (Configurable) | Notes from Official Docs |
| --- | --- | --- |
| Worker Requests | `$0.30 / 1M` (after 10M/mo) | WS `Upgrade` = 1 request; subsequent WS frames = 0 Worker requests |
| Worker CPU Time | `$0.02 / 1M CPU-ms` (after 30M/mo) | No Worker wall-clock duration charge |
| DO Requests | `$0.15 / 1M` (after 1M/mo) | Incoming WS messages billed at `20:1`; outgoing WS & `setWebSocketAutoResponse` = `$0` |
| DO Duration | `$12.50 / 1M GB-s` (after 400k/mo) | `128 MB` (`0.125 GB`) while active; `0 GB-s` while hibernated |
| DO SQLite Rows Read | `$0.001 / 1M` (after 25B/mo) | Per-row SQLite reads |
| DO SQLite Rows Written | `$1.00 / 1M` (after 50M/mo) | Inserts, updates, deletes, alarms; ephemeral drags = `0` writes on WS |

Explicit default workload assumptions modeled per board-hour (all overridable):
- **Idle board-hour** (`2` connected peers, no edits):
  - `650 ms` polling: ~`11,077` Worker + DO requests, ~`44,308` SQLite reads, ~`22,154` SQLite presence writes.
  - WebSocket Hibernation: `setWebSocketAutoResponse("ping", "pong")` answered at edge (`0` DO wakes, `0 GB-s`, `0` SQLite writes), plus configurable `0.25` conservative reconnects/hr.
- **Active board-hour** (`2` peers, `12` committed moves/min, `120` ephemeral drag frames/min):
  - `650 ms` polling: ~`11,797` Worker + DO requests, ~`24,314` SQLite writes.
  - WebSocket Hibernation: `2` Worker upgrades, `7,920` incoming WS frames (`396` billable DO requests at `20:1`), `2,160` SQLite writes for committed moves, and `0` SQLite writes for ephemeral drags.

## 5. Exact Phase 2 Integration Checklist

Phase 2 resumes on `feat/board-websocket-transport` after `feat/worker-infinite-board` lands and hands off the unified Worker:

1. **Unified Worker & Durable Object wiring**:
   - Add an opt-in WebSocket upgrade route in the unified Worker, validating origin, session, board scope, and current EmDash permissions **in the Worker** before forwarding to the Durable Object.
   - Delegate Durable Object `fetch` (opt-in upgrade), `webSocketMessage`, `webSocketClose`, and `webSocketError` to `createBoardSocketTransport()` from `worker/src/transport/hibernation.js`.
   - Expose exact deployed git `revision` and explicit disposable-only marker on `/health` (and optional authenticated telemetry counters for staging verification).
2. **Board client opt-in wiring**:
   - Wire `createBoardTransportClient()` from `worker/src/transport/client.js` behind an explicit opt-in flag (`mode: "polling"` default preserved; `"auto"` falls back to `650 ms` polling; manual path without Pi/MCP preserved).
3. **Worker test script & integration tests**:
   - Update `worker/package.json` test script to run both `test/*.test.js` and `test/transport/*.test.js`.
   - Add unified Worker + Durable Object integration tests exercising real HTTP upgrade, OAuth/session revocation, viewer role read-only, ephemeral drags, `sinceSeq: 0` reconnect, truncation snapshot fallback, and `650 ms` polling fallback end-to-end.
4. **Staging deployment & verification** (with separate approval):
   - Align §2's provisional routes with the final build. Verify ordinary sign-in, full mounted board behavior and the two browser drivers against that build locally first.
   - Deploy a disposable staging Worker at an exact commit SHA, execute the gated staging benchmark (confirming `observed_eviction_and_wake` and `droppedCount === 0`), and run the separate registered-phone Wi-Fi and cellular verification passes.
