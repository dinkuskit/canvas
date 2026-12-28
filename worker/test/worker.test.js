import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseAllowedOrigins, validateSiteOrigin } from "../src/auth.js";
import { CanvasBoardRoom, createWorkerHandler } from "../src/index.js";

function createMockEnv(allowedOrigins) {
  const db = new DatabaseSync(":memory:");
  const sql = {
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
  const room = new CanvasBoardRoom({ storage: { sql } }, {});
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
        const entry = { id: randomUUID(), text: rpc.params.arguments.text, by: "Collaborator", status: "open" };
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

  // GET /board renders escaped headline, uses Referrer-Policy: same-origin, includes idle heartbeat, hides tokens
  const boardRes = await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookieA } }), mock.env);
  assert.equal(boardRes.status, 200);
  assert.equal(boardRes.headers.get("referrer-policy"), "same-origin");
  const boardHtml = await boardRes.text();
  assert.ok(boardHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(boardHtml.includes("tok_"), false);
  assert.match(boardHtml, /setInterval\(/);
  assert.match(boardHtml, /visibilitychange/);
  assert.match(boardHtml, /touch-action:none/);
  assert.match(boardHtml, /pointercancel/);
  assert.match(boardHtml, /lostpointercapture/);
  assert.match(boardHtml, /overflow:auto/);
  assert.match(boardHtml, /id="center-btn"/);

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

  // Move card on site A
  const moveA = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetA, move: { id: "shared-headline", version: null, x: 140, y: 92 } }),
    }),
    mock.env,
  )).json();
  assert.equal(moveA.conflict, false);
  assert.deepEqual(moveA.cards, [{ id: "shared-headline", x: 140, y: 92, version: 1 }]);

  // Stale move on site A conflicts
  const staleA = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: targetA, move: { id: "shared-headline", version: null, x: 300, y: 300 } }),
    }),
    mock.env,
  )).json();
  assert.equal(staleA.conflict, true);
  assert.deepEqual(staleA.cards, [{ id: "shared-headline", x: 140, y: 92, version: 1 }]);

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
  assert.deepEqual(stateB.cards, []);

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

  // Far-right and negative saved positions remain reachable inside scrollable surface while preserving shared coordinates
  mode = "ok";
  await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, move: { id: "shared-headline", version: null, x: 500, y: 24 } }),
    }),
    mock.env,
  );
  const farHtml = await (await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env)).text();
  assert.match(farHtml, /data-x="500" data-y="24"/);
  assert.match(farHtml, /min-width:812px/);

  await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, move: { id: "shared-headline", version: 1, x: -200, y: -80 } }),
    }),
    mock.env,
  );
  const negHtml = await (await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env)).text();
  assert.match(negHtml, /data-x="-200" data-y="-80"/);
  assert.match(negHtml, /translate\(16px,16px\)/);
});
