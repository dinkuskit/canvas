# Optional Canvas Board Worker

Self-contained Cloudflare Worker + SQLite Durable Object host for the optional Canvas board. Canvas works inside EmDash without deploying this Worker.

## 1-Click Deploy

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker)

1. Deploy this Worker to your Cloudflare account.
2. Set `ALLOWED_EMDASH_ORIGINS` to your EmDash site origin (comma-separated for multiple sites, for example `https://example.com`). Empty values fail closed so the Worker cannot act as an open OAuth or SSRF relay.
3. In EmDash, open **Plugins -> Canvas -> Settings** and set **Board address** to `https://<your-worker>/open`.
4. Turn on **Enable plugin MCP tools** for Canvas in EmDash's Plugin Manager.

## Security Boundaries

- Requests only the `mcp:tools:<plugin-id>` OAuth scope via authorization code + S256 PKCE against allowlisted origins.
- Verifies discovered OAuth metadata, token, and revocation endpoints share the exact allowlisted EmDash origin with `redirect: "manual"` and explicit rejection of redirect responses.
- Calls only `board_open` and `board_propose` on `/_emdash/api/mcp`. Cannot read unrelated content, approve proposals, save drafts, or publish.
- Stores OAuth sessions server-side (`HttpOnly; SameSite=Lax` cookie) and card `(x, y, version)` coordinates + ephemeral presence in SQLite Durable Object storage with same-origin CSRF checks on mutations.
- Defaults to `650 ms` HTTP polling. Opt-in WebSockets (`BOARD_WS_ENABLED=1`) use the Cloudflare Durable Objects WebSocket Hibernation API with same-origin checks, EmDash MCP reauthorization on upgrade/operations/broadcasts, a `16,384`-byte UTF-8 frame guard before parse, and fallback to `650 ms` HTTP polling on transport failure.
- Supports trusted server-side read-only restrictions (`BOARD_READ_ONLY_SHARES` or `BOARD_ROLE_MODE=viewer`, or EmDash `board_open` `role: "viewer"` / `readOnly: true`) enforced on all HTTP and WebSocket paths without enlarging EmDash grants.

## Test Locally

```sh
cd worker
npm test
```

See [`docs/board-websocket-testing.md`](../docs/board-websocket-testing.md) for the real `workerd`/Miniflare integration tests, gated synthetic staging benchmark, and separate real-device phone verification plan.
