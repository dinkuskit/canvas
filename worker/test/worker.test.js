import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as authMod from "../src/auth.js";
import { parseAllowedOrigins, validateSiteOrigin } from "../src/auth.js";
import { BOARD_VIEW_CSS, BOARD_VIEW_JS } from "../src/board-assets.js";
import { CanvasBoardRoom, createWorkerHandler } from "../src/index.js";
import * as roomMod from "../src/room.js";
import {
  MAX_WS_PAYLOAD_BYTES,
  checkAttachment,
  checkPayloadByteLimit,
  safeCloseArgs,
} from "../src/room.js";

function makeRoomSql(db) {
  return {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function createMockEnv(allowedOrigins) {
  const db = new DatabaseSync(":memory:");
  const room = new CanvasBoardRoom({ storage: { sql: makeRoomSql(db) } }, {});
  return {
    env: {
      ALLOWED_EMDASH_ORIGINS: allowedOrigins,
      BOARD_STATE: {
        idFromName: name => name,
        get: () => room,
      },
    },
    close: () => db.close(),
  };
}

function cookiePair(response, name) {
  const all = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie")].filter(Boolean);
  for (const raw of all) {
    const pair = raw.split(";")[0];
    if (pair.startsWith(`${name}=`)) return { pair, raw };
  }
  return null;
}

function createFakeEmDash(siteOrigin, { crossOriginMeta = false, scopeOverride = null, initialText = "Autumn Screening" } = {}) {
  const codes = new Map();
  const tokens = new Map();
  const revoked = [];
  const proposals = [];
  const calls = [];
  let shareStopped = false;

  const fetchImpl = async (urlStr, init = {}) => {
    const url = new URL(urlStr);
    calls.push({ url: url.href, method: init.method ?? "GET", redirect: init.redirect });
    assert.equal(url.origin, siteOrigin, `unexpected outbound host: ${url.origin}`);

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: `${siteOrigin}/_emdash/api/mcp`,
        authorization_servers: [crossOriginMeta ? "https://evil.example" : siteOrigin],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        registration_endpoint: `${siteOrigin}/_emdash/api/oauth/register`,
        authorization_endpoint: `${siteOrigin}/_emdash/oauth/authorize`,
        token_endpoint: `${siteOrigin}/_emdash/api/oauth/token`,
        revocation_endpoint: `${siteOrigin}/_emdash/api/oauth/token/revoke`,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/register") {
      const body = JSON.parse(init.body);
      return Response.json({ client_id: "client-123", redirect_uris: body.redirect_uris, scope: body.scope }, { status: 201 });
    }
    if (url.pathname === "/_emdash/api/oauth/token") {
      const body = JSON.parse(init.body);
      const saved = codes.get(body.code);
      if (!saved) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const expectedChallenge = createHash("sha256").update(body.code_verifier).digest("base64url");
      if (expectedChallenge !== saved.challenge) return Response.json({ error: "invalid_verifier" }, { status: 400 });
      codes.delete(body.code);
      const accessToken = `tok_${randomUUID()}`;
      tokens.set(accessToken, { scope: scopeOverride ?? saved.scope, share: saved.share });
      return Response.json({
        access_token: accessToken,
        refresh_token: `ref_${randomUUID()}`,
        scope: scopeOverride ?? saved.scope,
        expires_in: 3600,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/token/revoke") {
      const body = JSON.parse(init.body);
      revoked.push(body.token);
      tokens.delete(body.token);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/_emdash/api/mcp") {
      const auth = init.headers?.Authorization ?? "";
      const token = auth.replace(/^Bearer /, "");
      const grant = tokens.get(token);
      if (!grant) return Response.json({ jsonrpc: "2.0", id: 1, error: { message: "INVALID_TOKEN" } }, { status: 401 });
      const rpc = JSON.parse(init.body);
      if (rpc.params.name === "dinkus-canvas__board_open") {
        if (shareStopped) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "SHARE_UNAVAILABLE" }) }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                label: "Page title",
                text: initialText,
                limit: 160,
                expiresAt: "2027-01-04T00:00:00.000Z",
                proposals,
              }),
            }],
          },
        });
      }
      if (rpc.params.name === "dinkus-canvas__board_propose") {
        if (shareStopped) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "SHARE_UNAVAILABLE" }) }] },
          });
        }
        // Legacy v1 plugin enforces z.strictObject({ share, text }) and rejects extra keys.
        const extraKeys = Object.keys(rpc.params.arguments).filter(k => k !== "share" && k !== "text");
        if (extraKeys.length) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "INVALID_INPUT", extraKeys }) }] },
          });
        }
        const entry = { id: randomUUID(), text: rpc.params.arguments.text, by: "Collaborator", status: "open", args: rpc.params.arguments };
        proposals.push(entry);
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ id: entry.id, status: "open" }) }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "DENIED" }] } });
    }
    return new Response("Not Found", { status: 404 });
  };

  return {
    fetchImpl,
    issueCode(authUrl, share) {
      const u = new URL(authUrl);
      const code = `code_${randomUUID()}`;
      codes.set(code, { challenge: u.searchParams.get("code_challenge"), scope: u.searchParams.get("scope"), share });
      return { code, state: u.searchParams.get("state") };
    },
    seedToken(token, share) { tokens.set(token, { scope: "mcp:tools:dinkus-canvas", share }); },
    stopShare() { shareStopped = true; },
    revokeAll() { tokens.clear(); },
    revoked,
    proposals,
    calls,
  };
}

async function signIn(worker, mockEnv, fake, { workerOrigin, siteOrigin, pluginId = "dinkus-canvas", share }) {
  const openRes = await worker.fetch(
    new Request(`${workerOrigin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=${pluginId}&share=${share}`),
    mockEnv,
  );
  assert.equal(openRes.status, 302);
  const nonceCookie = cookiePair(openRes, "canvas_oauth_nonce");
  assert.ok(nonceCookie, "expected canvas_oauth_nonce cookie on /open");
  assert.match(nonceCookie.raw, /HttpOnly/);
  assert.match(nonceCookie.raw, /SameSite=Lax/);
  assert.match(nonceCookie.raw, /Path=\/callback/);
  const authUrl = new URL(openRes.headers.get("location"));
  const { code, state } = fake.issueCode(authUrl.href, share);
  return { openRes, authUrl, code, state, nonceCookie: nonceCookie.pair };
}

test("parseAllowedOrigins and validateSiteOrigin fail closed on empty, wildcard, credentialed, path, or HTTP non-loopback URLs", () => {
  assert.equal(parseAllowedOrigins("").size, 0);
  assert.equal(parseAllowedOrigins("https://*.example.com,http://insecure.example,https://user:pass@site.example,https://site.example/path").size, 0);
  const allowed = parseAllowedOrigins("https://events.example, http://127.0.0.1:4321");
  assert.deepEqual([...allowed], ["https://events.example", "http://127.0.0.1:4321"]);
  assert.equal(validateSiteOrigin("https://events.example", new Set()).error, "ORIGINS_NOT_CONFIGURED");
  assert.equal(validateSiteOrigin("https://other.example", allowed).error, "SITE_NOT_ALLOWED");
  assert.equal(validateSiteOrigin("https://events.example/extra", allowed).ok, false);
  assert.deepEqual(validateSiteOrigin("https://events.example", allowed), { ok: true, origin: "https://events.example" });
});

test("/open fails closed when ALLOWED_EMDASH_ORIGINS is empty or site is unlisted (zero outbound SSRF fetches)", async t => {
  const siteOrigin = "https://events.example";
  const fake = createFakeEmDash(siteOrigin);
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const emptyMock = createMockEnv("");
  t.after(emptyMock.close);
  const share = randomUUID();

  const resUnconfigured = await worker.fetch(
    new Request(`https://board.example/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${share}`),
    emptyMock.env,
  );
  assert.equal(resUnconfigured.status, 403);
  assert.equal(fake.calls.length, 0);

  const configuredMock = createMockEnv(siteOrigin);
  t.after(configuredMock.close);
  const resUnlisted = await worker.fetch(
    new Request(`https://board.example/open?site=${encodeURIComponent("https://attacker.example")}&plugin=dinkus-canvas&share=${share}`),
    configuredMock.env,
  );
  assert.equal(resUnlisted.status, 403);
  assert.equal(fake.calls.length, 0);

  const resBadShare = await worker.fetch(
    new Request(`https://board.example/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=not-a-uuid`),
    configuredMock.env,
  );
  assert.equal(resBadShare.status, 400);
  assert.equal(fake.calls.length, 0);
});

test("cross-origin OAuth discovery endpoint is rejected before registration or token fetch", async t => {
  const siteOrigin = "https://events.example";
  const fake = createFakeEmDash(siteOrigin, { crossOriginMeta: true });
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const res = await worker.fetch(
    new Request(`https://board.example/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${randomUUID()}`),
    mock.env,
  );
  assert.equal(res.status, 502);
  assert.match(await res.text(), /CROSS_ORIGIN_ENDPOINT/);
  assert.equal(fake.calls.length, 1);
});

test("OAuth browser binding rejects callback from a different browser without consuming the flow, then completes in the initiating browser", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin);
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const share = randomUUID();

  const { authUrl, code, state, nonceCookie } = await signIn(worker, mock.env, fake, { workerOrigin, siteOrigin, share });
  assert.equal(authUrl.searchParams.get("scope"), "mcp:tools:dinkus-canvas");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

  // Missing nonce cookie -> 403
  const missingNonceRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`),
    mock.env,
  );
  assert.equal(missingNonceRes.status, 403);

  // Wrong nonce cookie -> 403 and does NOT consume the initiating browser's pending flow
  const wrongNonceRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`, {
      headers: { Cookie: "canvas_oauth_nonce=attacker-nonce" },
    }),
    mock.env,
  );
  assert.equal(wrongNonceRes.status, 403);

  // Initiating browser succeeds cleanly
  const cbRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`, {
      headers: { Cookie: nonceCookie },
    }),
    mock.env,
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "/board");
  const sessionCookie = cookiePair(cbRes, "canvas_board_session");
  assert.ok(sessionCookie);
  assert.match(sessionCookie.raw, /HttpOnly/);
  assert.match(sessionCookie.raw, /SameSite=Lax/);
  assert.match(sessionCookie.raw, /Secure/);

  // Replaying consumed callback fails closed
  const replayRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`, {
      headers: { Cookie: nonceCookie },
    }),
    mock.env,
  );
  assert.equal(replayRes.status, 403);
});

test("full board flow: escaping, Referrer-Policy, CSRF, target binding across shares/sites, idle sync heartbeat, CAS moves, upstream revocation, and sign-out", async t => {
  const siteA = "https://events-a.example";
  const siteB = "https://events-b.example";
  const workerOrigin = "https://board.example";
  const fakeA = createFakeEmDash(siteA, { initialText: "Autumn <script>alert(1)</script> Night" });
  const fakeB = createFakeEmDash(siteB, { initialText: "Other Site Event" });
  const worker = createWorkerHandler({
    fetchImpl: (url, init) => (new URL(url).origin === siteB ? fakeB.fetchImpl(url, init) : fakeA.fetchImpl(url, init)),
  });
  const mock = createMockEnv(`${siteA},${siteB}`);
  t.after(mock.close);

  // Use the SAME share UUID across both sites to verify composite board_key isolation.
  const sharedUuid = randomUUID();
  const targetA = { site: siteA, plugin: "dinkus-canvas", share: sharedUuid };
  const targetB = { site: siteB, plugin: "dinkus-canvas", share: sharedUuid };

  const flowA = await signIn(worker, mock.env, fakeA, { workerOrigin, siteOrigin: siteA, share: sharedUuid });
  const cbA = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flowA.code}&state=${flowA.state}`, { headers: { Cookie: flowA.nonceCookie } }),
    mock.env,
  );
  const cookieA = cookiePair(cbA, "canvas_board_session").pair;

  // GET /board renders shared mountBoard shell with strict CSP, escaped fallback headline, Referrer-Policy: same-origin, and hides tokens
  const boardRes = await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookieA } }), mock.env);
  assert.equal(boardRes.status, 200);
  assert.equal(boardRes.headers.get("referrer-policy"), "same-origin");
  assert.equal(
    boardRes.headers.get("content-security-policy"),
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self'; child-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  const boardHtml = await boardRes.text();
  assert.ok(boardHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(boardHtml.includes("tok_"), false);
  assert.match(boardHtml, /href="\/assets\/board\.css"/);
  assert.match(boardHtml, /src="\/assets\/app\.js"/);
  assert.match(boardHtml, /id="board-bootstrap"/);

  // Static board assets are served with matching security headers
  for (const [path, ct] of [
    ["/assets/board.css", "text/css; charset=utf-8"],
    ["/assets/board.js", "text/javascript; charset=utf-8"],
    ["/assets/app.js", "text/javascript; charset=utf-8"],
  ]) {
    const asset = await worker.fetch(new Request(`${workerOrigin}${path}`), mock.env);
    assert.equal(asset.status, 200, path);
    assert.equal(asset.headers.get("content-type"), ct, path);
    assert.equal(asset.headers.get("x-content-type-options"), "nosniff", path);
  }

  // CSRF check blocks cross-origin POST /api/propose
  const crossPropose = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...targetA, text: "Bad idea" }).toString(),
    }),
    mock.env,
  );
  assert.equal(crossPropose.status, 403);
  assert.equal(fakeA.proposals.length, 0);

  // Same-origin bound POST /api/propose succeeds on site A
  const proposeA = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...targetA, text: "Harbor Film Night" }).toString(),
    }),
    mock.env,
  );
  assert.equal(proposeA.status, 302);
  assert.deepEqual(fakeA.proposals.map(p => p.text), ["Harbor Film Night"]);

  // Move card on site A (legacy { move } and new { change } both supported)
  const moveA = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetA, move: { id: "shared-headline", version: null, x: 140, y: 92 } }),
    }),
    mock.env,
  )).json();
  assert.equal(moveA.conflict, false);
  assert.equal(moveA.cards.length, 1);
  assert.deepEqual(
    { id: moveA.cards[0].id, x: moveA.cards[0].x, y: moveA.cards[0].y, version: moveA.cards[0].version },
    { id: "shared-headline", x: 140, y: 92, version: 1 },
  );

  // Stale move on site A conflicts
  const staleA = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetA, change: { id: "shared-headline", version: null, x: 300, y: 300 } }),
    }),
    mock.env,
  )).json();
  assert.equal(staleA.conflict, true);
  assert.deepEqual(
    { id: staleA.cards[0].id, x: staleA.cards[0].x, y: staleA.cards[0].y, version: staleA.cards[0].version },
    { id: "shared-headline", x: 140, y: 92, version: 1 },
  );

  // Now sign into site B (same UUID!) in another tab -> session cookie rotates to site B
  const flowB = await signIn(worker, mock.env, fakeB, { workerOrigin, siteOrigin: siteB, share: sharedUuid });
  const cbB = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flowB.code}&state=${flowB.state}`, { headers: { Cookie: flowB.nonceCookie } }),
    mock.env,
  );
  const cookieB = cookiePair(cbB, "canvas_board_session").pair;

  // Submitting stale tab A's proposal or drag against cookie B fails closed with 409 (zero leak to site B!)
  const staleTabPropose = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookieB, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...targetA, text: "Leaked from tab A" }).toString(),
    }),
    mock.env,
  );
  assert.equal(staleTabPropose.status, 409);
  assert.equal(fakeB.proposals.length, 0);

  const staleTabMove = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieB, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetA, move: { id: "shared-headline", version: 1, x: 99, y: 99 } }),
    }),
    mock.env,
  );
  assert.equal(staleTabMove.status, 409);

  // Site B's own card placements are completely isolated from site A even with identical share UUID
  const stateB = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieB, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetB }),
    }),
    mock.env,
  )).json();
  assert.equal(stateB.cards.length, 1);
  assert.deepEqual(
    { id: stateB.cards[0].id, x: stateB.cards[0].x, y: stateB.cards[0].y, version: stateB.cards[0].version },
    { id: "shared-headline", x: 0, y: 0, version: null },
  );

  // Upstream share stop immediately blocks POST /api/state and destroys local session
  fakeB.stopShare();
  const revokedRes = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieB, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetB }),
    }),
    mock.env,
  );
  assert.equal(revokedRes.status, 403);
  const afterRevoked = await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookieB } }), mock.env);
  assert.equal(afterRevoked.status, 401);

  // Bound sign-out on site A revokes token and clears session
  const signoutRes = await worker.fetch(
    new Request(`${workerOrigin}/api/signout`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(targetA).toString(),
    }),
    mock.env,
  );
  assert.equal(signoutRes.status, 302);
  assert.equal(fakeA.revoked.length, 1);
  assert.equal((await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookieA } }), mock.env)).status, 401);
});

test("unexpected broader OAuth token scope is rejected during callback", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin, { scopeOverride: "content:write mcp:tools:dinkus-canvas" });
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const { code, state, nonceCookie } = await signIn(worker, mock.env, fake, { workerOrigin, siteOrigin, share: randomUUID() });
  const cbRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`, { headers: { Cookie: nonceCookie } }),
    mock.env,
  );
  assert.equal(cbRes.status, 502);
  assert.match(await cbRes.text(), /OAUTH_SCOPE_MISMATCH/);
});

test("redirect responses are rejected instead of followed during OAuth discovery and MCP calls", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const seenRedirects = [];
  const worker = createWorkerHandler({
    fetchImpl: async (url, init = {}) => {
      seenRedirects.push(init.redirect);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
    },
  });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const res = await worker.fetch(
    new Request(`${workerOrigin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${randomUUID()}`),
    mock.env,
  );
  assert.equal(res.status, 502);
  assert.match(await res.text(), /REDIRECT_REJECTED/);
  assert.deepEqual(seenRedirects, ["manual"]);
});

test("temporary EmDash 503 preserves valid sessions while proposal errors render actionable guidance", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin);
  let mode = "ok";
  const worker = createWorkerHandler({
    fetchImpl: async (url, init = {}) => {
      if (new URL(url).pathname === "/_emdash/api/mcp") {
        if (mode === "503") return new Response("Upstream busy", { status: 503 });
        if (mode === "invalid_text") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "INVALID_TEXT" }) }] },
          });
        }
        if (mode === "too_many") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "TOO_MANY_PROPOSALS" }) }] },
          });
        }
      }
      return fake.fetchImpl(url, init);
    },
  });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const share = randomUUID();
  const target = { site: siteOrigin, plugin: "dinkus-canvas", share };
  const flow = await signIn(worker, mock.env, fake, { workerOrigin, siteOrigin, share });
  const cb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flow.code}&state=${flow.state}`, { headers: { Cookie: flow.nonceCookie } }),
    mock.env,
  );
  const cookie = cookiePair(cb, "canvas_board_session").pair;

  // Temporary 503 returns retryable 503 without destroying the session
  mode = "503";
  const tempRes = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    mock.env,
  );
  assert.equal(tempRes.status, 503);
  assert.equal((await tempRes.json()).retryable, true);

  // Recovery succeeds on the same session without signing in again
  mode = "ok";
  const recoveredRes = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    mock.env,
  );
  assert.equal(recoveredRes.status, 200);

  // Actionable proposal error guidance
  mode = "invalid_text";
  const invalidRes = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...target, text: "Autumn Screening" }).toString(),
    }),
    mock.env,
  );
  assert.equal(invalidRes.status, 400);
  assert.match(await invalidRes.text(), /differs from the current shared headline/i);

  mode = "too_many";
  const limitRes = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...target, text: "One more idea" }).toString(),
    }),
    mock.env,
  );
  assert.equal(limitRes.status, 400);
  assert.match(await limitRes.text(), /maximum number of open proposals/i);

  // Far-right and negative saved positions preserve shared coordinates in rendered HTML and state API
  mode = "ok";
  await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, change: { id: "shared-headline", version: null, x: 500, y: 24 } }),
    }),
    mock.env,
  );
  const farHtml = await (await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env)).text();
  assert.match(farHtml, /data-x="500" data-y="24"/);

  await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, change: { id: "shared-headline", version: 1, x: -200, y: -80 } }),
    }),
    mock.env,
  );
  const negHtml = await (await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env)).text();
  assert.match(negHtml, /data-x="-200" data-y="-80"/);
});

test("worker/src/board-assets.js matches src/board/view.{js,css} byte-for-byte", async () => {
  const [viewJs, viewCss] = await Promise.all([
    readFile(new URL("../../src/board/view.js", import.meta.url), "utf8"),
    readFile(new URL("../../src/board/view.css", import.meta.url), "utf8"),
  ]);
  assert.equal(BOARD_VIEW_JS, viewJs);
  assert.equal(BOARD_VIEW_CSS, viewCss);
});

test("per-board DO sharding, multi-page designs, unknown placement rejection, JSON propose, and legacy board-v1 cookie fallback", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const rooms = new Map();
  const dbs = [];
  const createRoom = () => {
    const db = new DatabaseSync(":memory:");
    dbs.push(db);
    const sql = {
      exec(query, ...params) {
        if (params.length === 0) {
          db.exec(query);
          return { toArray: () => [] };
        }
        const stmt = db.prepare(query);
        if (/^\s*SELECT/i.test(query)) return { toArray: () => stmt.all(...params) };
        stmt.run(...params);
        return { toArray: () => [] };
      },
    };
    return new CanvasBoardRoom({ storage: { sql } }, {});
  };
  const shardedEnv = {
    ALLOWED_EMDASH_ORIGINS: siteOrigin,
    BOARD_STATE: {
      idFromName: name => name,
      get(name) {
        if (!rooms.has(name)) rooms.set(name, createRoom());
        return rooms.get(name);
      },
    },
  };
  t.after(() => { for (const db of dbs) db.close(); });

  const designs = [
    { placementId: "plc_1", designId: "dsn_1", pageId: "home", pageTitle: "Home", route: "/", revisionId: "rev_home_1", label: "Store hero headline", before: "Everyday essentials", text: "Everyday essentials", limit: 160, by: "Editor", createdAt: "2026-12-28T00:00:00.000Z" },
    { placementId: "plc_2", designId: "dsn_2", pageId: "events", pageTitle: "Events", route: "/events", revisionId: "rev_events_1", label: "Page title", before: "Events", text: "Autumn <script>Events", limit: 160, by: "Editor", createdAt: "2026-12-28T00:00:01.000Z" },
  ];
  const fake = createFakeEmDash(siteOrigin);
  const proposals = [];
  const worker = createWorkerHandler({
    fetchImpl: async (urlStr, init = {}) => {
      if (new URL(urlStr).pathname === "/_emdash/api/mcp") {
        const rpc = JSON.parse(init.body);
        if (rpc.params.name === "dinkus-canvas__board_open") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  boardId: rpc.params.arguments.share,
                  title: "Canvas Board",
                  label: designs[0].label,
                  text: designs[0].text,
                  limit: 160,
                  expiresAt: "2027-01-04T00:00:00.000Z",
                  designs,
                  proposals,
                }),
              }],
            },
          });
        }
        if (rpc.params.name === "dinkus-canvas__board_propose") {
          const args = rpc.params.arguments;
          const design = designs.find(d => d.designId === args.designId);
          if (!design) {
            return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ error: "DESIGN_UNAVAILABLE" }) }] } });
          }
          if (args.revisionId && args.revisionId !== design.revisionId) {
            return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ error: "STALE_REVISION", currentRevisionId: design.revisionId }) }] } });
          }
          const entry = { id: randomUUID(), designId: design.designId, pageId: design.pageId, text: args.text, by: "Collaborator", status: "open" };
          proposals.push(entry);
          return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ id: entry.id, status: "open", designId: design.designId, pageId: design.pageId }) }] } });
        }
      }
      return fake.fetchImpl(urlStr, init);
    },
  });

  const share = randomUUID();
  const target = { site: siteOrigin, plugin: "dinkus-canvas", share };
  const flow = await signIn(worker, shardedEnv, fake, { workerOrigin, siteOrigin, share });
  assert.ok(rooms.has(`oauth:${flow.state}`), "OAuth pending state must shard to oauth:<state>");

  const cb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flow.code}&state=${flow.state}`, { headers: { Cookie: flow.nonceCookie } }),
    shardedEnv,
  );
  assert.equal(cb.status, 302);
  const cookie = cookiePair(cb, "canvas_board_session").pair;
  const sessionId = cookie.split("=")[1];
  const shardMatch = /^([0-9a-f]{32})\./.exec(sessionId);
  assert.ok(shardMatch, "sessionId must carry 32-hex shard prefix");
  assert.ok(rooms.has(`board:${shardMatch[1]}`), "board session must live in board:<shard> DO");

  // Unknown placement ID is rejected with 400 UNKNOWN_PLACEMENT
  const unknownMove = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, change: { id: "plc_unshared", version: null, x: 10, y: 10 } }),
    }),
    shardedEnv,
  );
  assert.equal(unknownMove.status, 400);
  assert.equal((await unknownMove.json()).error, "UNKNOWN_PLACEMENT");

  // includePreviews: true returns escaped HTML preview documents; includePreviews: false omits preview
  const withPreviews = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, includePreviews: true }),
    }),
    shardedEnv,
  )).json();
  assert.equal(withPreviews.cards.length, 2);
  assert.equal(withPreviews.cards[0].pageId, "home");
  assert.equal(withPreviews.cards[1].pageId, "events");
  assert.equal(withPreviews.cards[1].revisionId, "rev_events_1");
  assert.ok(withPreviews.cards[1].preview.includes("Autumn &lt;script&gt;Events"));
  assert.equal(withPreviews.cards[1].preview.includes("<script>"), false);

  const withoutPreviews = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, includePreviews: false }),
    }),
    shardedEnv,
  )).json();
  assert.equal("preview" in withoutPreviews.cards[0], false);

  // JSON POST /api/propose enforces exact revisionId (409 STALE_REVISION), valid designId (400 DESIGN_UNAVAILABLE), and succeeds cleanly
  const staleProp = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, designId: "dsn_2", revisionId: "rev_old", text: "Winter Events" }),
    }),
    shardedEnv,
  );
  assert.equal(staleProp.status, 409);
  const staleData = await staleProp.json();
  assert.equal(staleData.error, "STALE_REVISION");
  assert.equal(staleData.currentRevisionId, "rev_events_1");

  const missingDesign = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, designId: "dsn_missing", text: "Winter Events" }),
    }),
    shardedEnv,
  );
  assert.equal(missingDesign.status, 400);
  assert.equal((await missingDesign.json()).error, "DESIGN_UNAVAILABLE");

  const okProp = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, designId: "dsn_2", revisionId: "rev_events_1", text: "Winter Events" }),
    }),
    shardedEnv,
  );
  assert.equal(okProp.status, 200);
  assert.equal((await okProp.json()).ok, true);

  // Legacy unprefixed session cookie shares one canonical board state owner with newly signed-in participants
  const legacyRoom = shardedEnv.BOARD_STATE.get(shardedEnv.BOARD_STATE.idFromName("board-v1"));
  await legacyRoom.fetch(new Request("https://board.internal/session/put", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: "legacy_unprefixed_session",
      siteOrigin,
      pluginId: "dinkus-canvas",
      shareId: share,
      accessToken: "tok_legacy",
      refreshToken: null,
      tokenEndpoint: `${siteOrigin}/_emdash/api/oauth/token`,
      revokeEndpoint: `${siteOrigin}/_emdash/api/oauth/token/revoke`,
      clientId: "client-123",
      scope: "mcp:tools:dinkus-canvas",
      expiresIn: 3600,
    }),
  }));
  const legacyMove = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: "canvas_board_session=legacy_unprefixed_session", Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, change: { id: "plc_1", version: null, x: 410, y: 265 } }),
    }),
    shardedEnv,
  );
  assert.equal(legacyMove.status, 200);
  const legacyMoveData = await legacyMove.json();
  assert.equal(legacyMoveData.cards.find(c => c.id === "plc_1").x, 410);
  assert.equal(legacyMoveData.cards.find(c => c.id === "plc_1").version, 1);

  // Sharded participant sees the legacy participant's move and presence on the same board DO
  const shardedSync = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    shardedEnv,
  )).json();
  assert.equal(shardedSync.cards.find(c => c.id === "plc_1").x, 410);
  assert.equal(shardedSync.cards.find(c => c.id === "plc_1").y, 265);
  assert.equal(shardedSync.cards.find(c => c.id === "plc_1").version, 1);
  assert.equal(shardedSync.people.length, 2);
});

test("pre-upgrade board-v1 shared-headline coordinates migrate once and stay synchronized across legacy and sharded cookies", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const share = randomUUID();
  const target = { site: siteOrigin, plugin: "dinkus-canvas", share };
  const fake = createFakeEmDash(siteOrigin);
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });

  const rooms = new Map();
  const dbs = [];
  const shardedEnv = {
    ALLOWED_EMDASH_ORIGINS: siteOrigin,
    BOARD_STATE: {
      idFromName(name) { return name; },
      get(name) {
        if (!rooms.has(name)) {
          const db = new DatabaseSync(":memory:");
          dbs.push(db);
          rooms.set(name, new CanvasBoardRoom({ storage: { sql: makeRoomSql(db) } }, {}));
        }
        return rooms.get(name);
      },
    },
  };
  t.after(() => { for (const db of dbs) db.close(); });

  // Seed pre-upgrade board-v1 state: legacy unprefixed session + saved shared-headline card at (240, 185) v2
  fake.seedToken("tok_legacy_upgrade", share);
  const legacyRoom = shardedEnv.BOARD_STATE.get(shardedEnv.BOARD_STATE.idFromName("board-v1"));
  await legacyRoom.fetch(new Request("https://board.internal/session/put", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: "legacy_preupgrade_cookie",
      siteOrigin,
      pluginId: "dinkus-canvas",
      shareId: share,
      accessToken: "tok_legacy_upgrade",
      refreshToken: null,
      tokenEndpoint: `${siteOrigin}/_emdash/api/oauth/token`,
      revokeEndpoint: `${siteOrigin}/_emdash/api/oauth/token/revoke`,
      clientId: "client-123",
      scope: "mcp:tools:dinkus-canvas",
      expiresIn: 3600,
    }),
  }));
  await legacyRoom.fetch(new Request("https://board.internal/board/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      siteOrigin, pluginId: "dinkus-canvas", shareId: share,
      sessionId: "legacy_preupgrade_cookie", label: "Legacy",
      move: { id: "shared-headline", version: null, x: 100, y: 100 },
    }),
  }));
  await legacyRoom.fetch(new Request("https://board.internal/board/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      siteOrigin, pluginId: "dinkus-canvas", shareId: share,
      sessionId: "legacy_preupgrade_cookie", label: "Legacy",
      move: { id: "shared-headline", version: 1, x: 240, y: 185 },
    }),
  }));

  // Newly signed-in participant gets a prefixed board:<shard> cookie and inherits (240, 185, v2)
  const flow = await signIn(worker, shardedEnv, fake, { workerOrigin, siteOrigin, share });
  const cb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flow.code}&state=${flow.state}`, { headers: { Cookie: flow.nonceCookie } }),
    shardedEnv,
  );
  const shardedCookie = cookiePair(cb, "canvas_board_session").pair;

  const newUserState = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: shardedCookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, includePreviews: true }),
    }),
    shardedEnv,
  )).json();
  assert.equal(newUserState.cards.length, 1);
  assert.equal(newUserState.cards[0].id, "shared-headline");
  assert.equal(newUserState.cards[0].x, 240);
  assert.equal(newUserState.cards[0].y, 185);
  assert.equal(newUserState.cards[0].version, 2);
  assert.equal("route" in newUserState.cards[0], false, "unknown route omitted instead of fabricated");
  assert.equal("designId" in newUserState.cards[0], false, "legacy v1 response omits synthetic designId");
  assert.equal("revisionId" in newUserState.cards[0], false, "legacy v1 response omits synthetic revisionId");

  // Upgraded Worker JSON proposal against strict legacy v1 plugin forwards ONLY { share, text }
  const card = newUserState.cards[0];
  const drawerPayload = { target, text: "Spring Screening" };
  if (card.designId) drawerPayload.designId = card.designId;
  if (card.revisionId) drawerPayload.revisionId = card.revisionId;
  const legacyProposeRes = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: shardedCookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify(drawerPayload),
    }),
    shardedEnv,
  );
  assert.equal(legacyProposeRes.status, 200);
  assert.equal((await legacyProposeRes.json()).ok, true);
  assert.deepEqual(Object.keys(fake.proposals.at(-1).args).sort(), ["share", "text"]);

  // Legacy cookie holder moves v2 -> v3 and new user sees v3 immediately
  const legacyMove = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: "canvas_board_session=legacy_preupgrade_cookie", Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, change: { id: "shared-headline", version: 2, x: 315, y: 210 } }),
    }),
    shardedEnv,
  )).json();
  assert.equal(legacyMove.conflict, false);
  assert.equal(legacyMove.cards[0].version, 3);
  assert.equal(legacyMove.cards[0].x, 315);

  const newUserAfter = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: shardedCookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    shardedEnv,
  )).json();
  assert.equal(newUserAfter.cards[0].version, 3);
  assert.equal(newUserAfter.cards[0].x, 315);
  assert.equal(newUserAfter.cards[0].y, 210);
  assert.equal(newUserAfter.people.length, 2);

  // In-flight pre-upgrade oauth_pending flow in board-v1 completes /callback after upgrade,
  // rejects wrong browser nonce without consuming, and cannot be replayed.
  const legacyState = "legacy_inflight_state";
  const legacyNonce = "legacy_browser_nonce_1234";
  const legacyVerifier = "legacy_pkce_verifier_value_1234567890";
  const legacyChallenge = createHash("sha256").update(legacyVerifier).digest("base64url");
  const legacyAuthUrl = `${siteOrigin}/_emdash/oauth/authorize?code_challenge=${legacyChallenge}&scope=mcp%3Atools%3Adinkus-canvas&state=${legacyState}`;
  const { code: legacyCode } = fake.issueCode(legacyAuthUrl, share);
  await legacyRoom.fetch(new Request("https://board.internal/pending/put", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      state: legacyState,
      browserNonce: legacyNonce,
      siteOrigin,
      pluginId: "dinkus-canvas",
      shareId: share,
      verifier: legacyVerifier,
      clientId: "client-123",
      redirectUri: `${workerOrigin}/callback`,
      tokenEndpoint: `${siteOrigin}/_emdash/api/oauth/token`,
      revokeEndpoint: `${siteOrigin}/_emdash/api/oauth/token/revoke`,
      resource: `${siteOrigin}/_emdash/api/mcp`,
      scope: "mcp:tools:dinkus-canvas",
    }),
  }));

  const wrongNonceCb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${legacyCode}&state=${legacyState}`, {
      headers: { Cookie: "canvas_oauth_nonce=wrong_nonce" },
    }),
    shardedEnv,
  );
  assert.equal(wrongNonceCb.status, 403);
  assert.match(await wrongNonceCb.text(), /does not belong to this browser/i);

  const okLegacyCb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${legacyCode}&state=${legacyState}`, {
      headers: { Cookie: `canvas_oauth_nonce=${legacyNonce}` },
    }),
    shardedEnv,
  );
  assert.equal(okLegacyCb.status, 302);
  const migratedOAuthCookie = cookiePair(okLegacyCb, "canvas_board_session").pair;
  assert.match(migratedOAuthCookie, /^canvas_board_session=[0-9a-f]{32}\./);

  // Replay with the same state fails closed after single-use consumption
  const replayCb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${legacyCode}&state=${legacyState}`, {
      headers: { Cookie: `canvas_oauth_nonce=${legacyNonce}` },
    }),
    shardedEnv,
  );
  assert.equal(replayCb.status, 403);
  assert.match(await replayCb.text(), /Sign-in expired/i);
});

test("opt-in WS default off, /health revision/disposable gating, and server-enforced viewer restrictions on HTTP paths", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin);
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const share = randomUUID();
  const target = { site: siteOrigin, plugin: "dinkus-canvas", share };

  // Default /health omits disposable and reports wsEnabled: false
  const defaultHealth = await (await worker.fetch(new Request(`${workerOrigin}/health`), mock.env)).json();
  assert.equal(defaultHealth.ok, true);
  assert.equal(defaultHealth.wsEnabled, false);
  assert.equal("disposable" in defaultHealth, false);
  assert.equal("revision" in defaultHealth, false);

  // Explicit disposable + 40-hex revision exposed on /health
  const rev = "a".repeat(40);
  const disposableEnv = {
    ...mock.env,
    BOARD_WS_ENABLED: "1",
    BOARD_DISPOSABLE_TARGET: "1",
    BOARD_BUILD_REVISION: rev,
  };
  const dispHealth = await (await worker.fetch(new Request(`${workerOrigin}/health`), disposableEnv)).json();
  assert.equal(dispHealth.wsEnabled, true);
  assert.equal(dispHealth.disposable, true);
  assert.equal(dispHealth.revision, rev);

  const flow = await signIn(worker, mock.env, fake, { workerOrigin, siteOrigin, share });
  const cb = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${flow.code}&state=${flow.state}`, { headers: { Cookie: flow.nonceCookie } }),
    mock.env,
  );
  const cookie = cookiePair(cb, "canvas_board_session").pair;

  // WS upgrade fails closed with 404 when BOARD_WS_ENABLED is unset
  const wsOff = await worker.fetch(
    new Request(`${workerOrigin}/api/ws?${new URLSearchParams(target)}`, {
      headers: { Cookie: cookie, Origin: workerOrigin, Upgrade: "websocket" },
    }),
    mock.env,
  );
  assert.equal(wsOff.status, 404);
  assert.equal((await wsOff.json()).error, "WEBSOCKET_DISABLED");

  // Default /board uses 650ms polling transport when BOARD_WS_ENABLED is unset
  const boardHtml = await (await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env)).text();
  assert.match(boardHtml, /"transport":\{"mode":"polling","wsEnabled":false\}/);
  assert.match(boardHtml, /"role":"editor"/);

  // Cross-origin WS rejected with 403 even when WS is enabled
  const crossWs = await worker.fetch(
    new Request(`${workerOrigin}/api/ws?${new URLSearchParams(target)}`, {
      headers: { Cookie: cookie, Origin: "https://evil.example", Upgrade: "websocket" },
    }),
    disposableEnv,
  );
  assert.equal(crossWs.status, 403);

  // Server-enforced read-only share restricts authorized user to viewer on BOTH /api/state moves and /api/propose
  const readOnlyEnv = { ...mock.env, BOARD_READ_ONLY_SHARES: share };
  const readState = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    readOnlyEnv,
  );
  assert.equal(readState.status, 200);
  const readData = await readState.json();
  assert.equal(readData.role, "viewer");
  assert.equal(readData.cards[0].version, null);

  // Attempted move (even with spoofed client role field) fails closed with 403 FORBIDDEN_READ_ONLY and 0 mutation
  const blockedMove = await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, role: "editor", change: { id: "shared-headline", version: null, x: 99, y: 88 } }),
    }),
    readOnlyEnv,
  );
  assert.equal(blockedMove.status, 403);
  assert.equal((await blockedMove.json()).error, "FORBIDDEN_READ_ONLY");

  // Attempted HTTP proposal (JSON + form) fails closed with 403 FORBIDDEN_READ_ONLY and 0 board_propose calls
  const blockedPropose = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, text: "Unauthorized proposal" }),
    }),
    readOnlyEnv,
  );
  assert.equal(blockedPropose.status, 403);
  assert.equal((await blockedPropose.json()).error, "FORBIDDEN_READ_ONLY");
  assert.equal(fake.proposals.length, 0);

  // Confirm card remained completely unmutated
  const afterState = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
    readOnlyEnv,
  )).json();
  assert.equal(afterState.cards[0].version, null);
  assert.equal(afterState.seq, 0);
});

test("WS byte guards enforce exact 16,384 vs 16,385 UTF-8 bytes and forbid attachment credentials/previews", () => {
  // 4-byte emoji 🚀: 4096 chars = 16384 bytes (str.length = 8192 < 16384)
  const emojiExact = "🚀".repeat(MAX_WS_PAYLOAD_BYTES / 4);
  assert.ok(emojiExact.length < MAX_WS_PAYLOAD_BYTES);
  assert.equal(checkPayloadByteLimit(emojiExact).ok, true);
  assert.equal(checkPayloadByteLimit(emojiExact).bytes, 16_384);

  const emojiOver = `${emojiExact}a`;
  assert.ok(emojiOver.length < MAX_WS_PAYLOAD_BYTES);
  const overRes = checkPayloadByteLimit(emojiOver);
  assert.equal(overRes.ok, false);
  assert.equal(overRes.code, "PAYLOAD_TOO_LARGE");
  assert.equal(overRes.bytes, 16_385);

  // 3-byte CJK 中 and 2-byte é boundaries
  const cjkExact = `${"中".repeat(5461)}a`; // 5461*3 + 1 = 16384
  assert.equal(checkPayloadByteLimit(cjkExact).ok, true);
  assert.equal(checkPayloadByteLimit(`${cjkExact}a`).code, "PAYLOAD_TOO_LARGE");
  const latinExact = "é".repeat(8192); // 8192*2 = 16384
  assert.equal(checkPayloadByteLimit(latinExact).ok, true);
  assert.equal(checkPayloadByteLimit(`${latinExact}a`).code, "PAYLOAD_TOO_LARGE");

  // Attachment rejects credentials and previews
  assert.equal(checkAttachment({ v: 1, accessToken: "secret" }).code, "ATTACHMENT_CREDENTIAL_FORBIDDEN");
  assert.equal(checkAttachment({ v: 1, refreshToken: "secret" }).code, "ATTACHMENT_CREDENTIAL_FORBIDDEN");
  assert.equal(checkAttachment({ v: 1, preview: "<h1>x</h1>" }).code, "PERSISTED_PREVIEW_FORBIDDEN");
  assert.equal(checkAttachment({ v: 1, sessionId: "ok", role: "editor" }).ok, true);

  // Hibernation close code sanitizer strips non-sendable codes
  assert.deepEqual(safeCloseArgs(1006, "abnormal"), []);
  assert.deepEqual(safeCloseArgs(4403, "Access revoked"), [4403, "Access revoked"]);
});

test("shared authorization and normalization policy has one import-free implementation reused by auth.js", async () => {
  const roomSource = await readFile(new URL("../src/room.js", import.meta.url), "utf8");
  assert.equal(/^\s*import\s/m.test(roomSource), false, "room.js must remain import-free for standalone DO harnesses");

  for (const name of [
    "BOARD_ROLES",
    "parseAllowedOrigins",
    "parseReadOnlyShares",
    "isReadOnlyByEnv",
    "resolveSessionRole",
    "isAuthOrShareDenial",
    "normalizeDesigns",
    "mergeBoardCards",
    "sha256Hex",
    "callMcpTool",
  ]) {
    assert.strictEqual(authMod[name], roomMod[name], `auth.js must reuse room.js's ${name} directly`);
  }
});
