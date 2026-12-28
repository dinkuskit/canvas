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

function createFakeEmDash(siteOrigin, { crossOriginMeta = false, scopeOverride = null, initialText = "Autumn Screening" } = {}) {
  const codes = new Map();
  const tokens = new Map();
  const revoked = [];
  const proposals = [];
  const calls = [];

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
    revoked,
    proposals,
    calls,
  };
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

test("full OAuth PKCE flow, scoped MCP board_open/board_propose, CSRF guard, CAS card moves, and sign-out revocation", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin, { initialText: "Autumn <script>alert(1)</script> Night" });
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const share = randomUUID();

  // 1. Start OAuth PKCE from /open -> requests strictly mcp:tools:dinkus-canvas
  const openRes = await worker.fetch(
    new Request(`${workerOrigin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${share}`),
    mock.env,
  );
  assert.equal(openRes.status, 302);
  const authUrl = new URL(openRes.headers.get("location"));
  assert.equal(authUrl.origin, siteOrigin);
  assert.equal(authUrl.searchParams.get("scope"), "mcp:tools:dinkus-canvas");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

  // 2. Callback exchanges PKCE code, sets HttpOnly cookie, and prevents state replay
  const { code, state } = fake.issueCode(authUrl.href, share);
  const cbRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`),
    mock.env,
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "/board");
  const setCookie = cbRes.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  const cookie = setCookie.split(";")[0];

  const replayRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`),
    mock.env,
  );
  assert.equal(replayRes.status, 403);

  // 3. GET /board renders escaped shared headline via board_open without leaking tokens,
  //    and uses Referrer-Policy: same-origin so native POST forms still send a real Origin header.
  const boardRes = await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env);
  assert.equal(boardRes.status, 200);
  assert.equal(boardRes.headers.get("referrer-policy"), "same-origin");
  const boardHtml = await boardRes.text();
  assert.ok(boardHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(boardHtml.includes("tok_"), false);

  // 4. CSRF check blocks cross-origin POST /api/propose and POST /api/state
  const crossPropose = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: "text=Bad+idea",
    }),
    mock.env,
  );
  assert.equal(crossPropose.status, 403);
  assert.equal(fake.proposals.length, 0);

  // 5. Same-origin POST /api/propose sends proposal via board_propose MCP tool
  const proposeRes = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/x-www-form-urlencoded" },
      body: "text=Harbor+Film+Night",
    }),
    mock.env,
  );
  assert.equal(proposeRes.status, 302);
  assert.deepEqual(fake.proposals.map(p => p.text), ["Harbor Film Night"]);

  // 6. Durable Object SQLite card placement CAS move persists & rejects stale version
  const move1 = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ move: { id: "shared-headline", version: null, x: 140, y: 92 } }),
    }),
    mock.env,
  )).json();
  assert.equal(move1.conflict, false);
  assert.deepEqual(move1.cards, [{ id: "shared-headline", x: 140, y: 92, version: 1 }]);

  const staleMove = await (await worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ move: { id: "shared-headline", version: null, x: 300, y: 300 } }),
    }),
    mock.env,
  )).json();
  assert.equal(staleMove.conflict, true);
  assert.deepEqual(staleMove.cards, [{ id: "shared-headline", x: 140, y: 92, version: 1 }]);

  // 7. Sign-out revokes token at EmDash and invalidates local session
  const signoutRes = await worker.fetch(
    new Request(`${workerOrigin}/api/signout`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin },
    }),
    mock.env,
  );
  assert.equal(signoutRes.status, 302);
  assert.equal(fake.revoked.length, 1);

  const afterSignout = await worker.fetch(new Request(`${workerOrigin}/board`, { headers: { Cookie: cookie } }), mock.env);
  assert.equal(afterSignout.status, 401);
});

test("unexpected broader OAuth token scope is rejected during callback", async t => {
  const siteOrigin = "https://events.example";
  const workerOrigin = "https://board.example";
  const fake = createFakeEmDash(siteOrigin, { scopeOverride: "content:write mcp:tools:dinkus-canvas" });
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });
  const mock = createMockEnv(siteOrigin);
  t.after(mock.close);
  const openRes = await worker.fetch(
    new Request(`${workerOrigin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${randomUUID()}`),
    mock.env,
  );
  const { code, state } = fake.issueCode(openRes.headers.get("location"), "s");
  const cbRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`),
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
