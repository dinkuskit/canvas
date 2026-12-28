import {
  beginOAuth,
  callMcpTool,
  finishOAuth,
  parseAllowedOrigins,
  randomToken,
  revokeToken,
  validatePluginId,
  validateShareId,
  validateSiteOrigin,
} from "./auth.js";

export { CanvasBoardRoom } from "./room.js";

const COOKIE_NAME = "canvas_board_session";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=") || null;
  }
  return null;
}

function securityHeaders(isHtml = false) {
  return {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(isHtml && {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    }),
  };
}

function html(status, body, extraHeaders) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canvas Board</title><style>
      *{box-sizing:border-box}
      body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f4f3ee;color:#1d2b30}
      main{max-width:960px;margin:0 auto;padding:24px 16px}
      header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
      .card{background:#fff;border:1px solid #d5d7d0;border-radius:14px;padding:18px;margin-bottom:16px}
      .board-surface{position:relative;min-height:360px;background:radial-gradient(#c7cbc4 1px,transparent 1px) #fafaf6 0 0/20px 20px;border:1px solid #d5d7d0;border-radius:14px;overflow:hidden;margin-bottom:16px}
      .tile{position:absolute;width:280px;padding:14px;background:#fff;border:1px solid #9eaaa5;border-radius:12px;box-shadow:0 4px 14px #19322e14;cursor:grab;user-select:none}
      .tile:active{cursor:grabbing}
      .meta{font-size:12px;color:#526168;margin-bottom:4px}
      h1{font-size:20px;margin:0}
      h2{font-size:16px;margin:0 0 8px}
      form{display:grid;gap:8px}
      input[type=text]{font:inherit;padding:10px 12px;border:1px solid #bfc7c3;border-radius:10px;width:100%}
      button{font:600 14px system-ui,sans-serif;padding:9px 14px;border-radius:10px;border:1px solid #233439;background:#233439;color:#fff;cursor:pointer}
      button.secondary{background:#fff;color:#233439;border-color:#c6cdc9}
      ul{margin:8px 0 0;padding-left:18px}
      .status{font-size:13px;color:#475752}
    </style></head><body><main>${body}</main></body></html>`,
    { status, headers: { ...securityHeaders(true), ...extraHeaders } },
  );
}

async function roomCall(room, path, payload) {
  const res = await room.fetch(new Request(`https://board.internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }));
  return { status: res.status, data: await res.json() };
}

function getRoom(env) {
  return env.BOARD_STATE.get(env.BOARD_STATE.idFromName("board-v1"));
}

function requireSameOriginJson(request, url) {
  if (request.headers.get("origin") !== url.origin) return false;
  const ct = request.headers.get("content-type") ?? "";
  return ct.startsWith("application/json");
}

function renderBoardPage(shared, boardState, message) {
  const proposalsHtml = Array.isArray(shared.proposals) && shared.proposals.length
    ? `<ul>${shared.proposals.map(p => `<li><strong>${escapeHtml(p.text)}</strong> <span class="meta">(${escapeHtml(p.by)} · ${escapeHtml(p.status)})</span></li>`).join("")}</ul>`
    : `<p class="meta">No proposals sent from this board yet.</p>`;
  const initialCards = JSON.stringify(boardState.cards).replaceAll("<", "\\u003c");
  const initialPeople = escapeHtml((boardState.people ?? []).join(" · "));
  const currentCard = {
    id: "shared-headline",
    label: shared.label,
    text: shared.text,
  };
  const cardPos = boardState.cards.find(c => c.id === currentCard.id) ?? { x: 24, y: 24, version: null };

  return `<header>
      <div>
        <h1>Canvas Board</h1>
        <div class="status">Presence: <span id="people">${initialPeople || "You"}</span> · <span id="sync-status">Connected</span></div>
      </div>
      <form method="post" action="/api/signout">
        <button type="submit" class="secondary">Sign out</button>
      </form>
    </header>
    ${message ? `<div class="card" role="status">${escapeHtml(message)}</div>` : ""}
    <div class="board-surface" id="surface">
      <div class="tile" id="tile-shared" data-id="${escapeHtml(currentCard.id)}" style="transform:translate(${Math.round(cardPos.x)}px,${Math.round(cardPos.y)}px)">
        <div class="meta">${escapeHtml(currentCard.label)} · shared until ${escapeHtml(String(shared.expiresAt).slice(0, 10))}</div>
        <h2>${escapeHtml(currentCard.text)}</h2>
      </div>
    </div>
    <section class="card">
      <h2>Send wording proposal</h2>
      <p class="meta">An editor must approve and apply it inside EmDash. This board cannot save drafts or publish.</p>
      <form method="post" action="/api/propose">
        <label>New wording <input type="text" name="text" maxlength="${escapeHtml(shared.limit ?? 160)}" required></label>
        <button type="submit">Send proposal</button>
      </form>
    </section>
    <section class="card">
      <h2>Board proposals</h2>
      ${proposalsHtml}
    </section>
    <script>
      (() => {
        const cards = ${initialCards};
        const tile = document.getElementById("tile-shared");
        const statusEl = document.getElementById("sync-status");
        const peopleEl = document.getElementById("people");
        let cur = cards.find(c => c.id === "shared-headline") || { id: "shared-headline", x: 24, y: 24, version: null };
        let drag = null;
        const paint = c => { tile.style.transform = "translate(" + Math.round(c.x) + "px," + Math.round(c.y) + "px)"; };
        async function sync(move) {
          try {
            const res = await fetch("/api/state", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(move ? { move } : {}),
            });
            if (!res.ok) { statusEl.textContent = res.status === 401 ? "Session ended" : "Offline"; return; }
            const data = await res.json();
            const next = data.cards.find(c => c.id === "shared-headline");
            if (next && !drag) { cur = next; paint(cur); }
            if (Array.isArray(data.people)) peopleEl.textContent = data.people.join(" · ");
            statusEl.textContent = data.conflict ? "Moved elsewhere · synced" : "Connected";
          } catch { statusEl.textContent = "Offline"; }
        }
        tile.addEventListener("pointerdown", e => {
          drag = { x: e.clientX, y: e.clientY, startX: cur.x, startY: cur.y, moved: false };
          tile.setPointerCapture(e.pointerId);
        });
        tile.addEventListener("pointermove", e => {
          if (!drag) return;
          const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
          if (Math.hypot(dx, dy) > 3) drag.moved = true;
          paint({ x: drag.startX + dx, y: drag.startY + dy });
        });
        tile.addEventListener("pointerup", e => {
          if (!drag) return;
          const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
          const wasMoved = drag.moved;
          const move = { id: cur.id, version: cur.version, x: drag.startX + dx, y: drag.startY + dy };
          drag = null;
          if (wasMoved) sync(move);
        });
      })();
    </script>`;
}

export function createWorkerHandler({ fetchImpl = fetch } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const allowedOrigins = parseAllowedOrigins(env.ALLOWED_EMDASH_ORIGINS);
      const room = getRoom(env);
      const secureAttr = url.protocol === "https:" ? "; Secure" : "";

      if (url.pathname === "/health" && request.method === "GET") {
        return Response.json(
          { ok: true, service: "dinkus-canvas-board", originsConfigured: allowedOrigins.size > 0 },
          { headers: securityHeaders(false) },
        );
      }

      if (url.pathname === "/" && request.method === "GET") {
        const stateText = allowedOrigins.size
          ? `Configured for ${allowedOrigins.size} EmDash origin${allowedOrigins.size === 1 ? "" : "s"}.`
          : "Setup required: set ALLOWED_EMDASH_ORIGINS to your EmDash site origin (for example https://example.com).";
        return html(200, `<div class="card"><h1>Canvas Board Worker</h1><p>${escapeHtml(stateText)}</p><p class="meta">Paste <code>${escapeHtml(url.origin)}/open</code> into Canvas settings in EmDash and enable Canvas MCP tools.</p></div>`);
      }

      if (url.pathname === "/open" && request.method === "GET") {
        const siteCheck = validateSiteOrigin(url.searchParams.get("site"), allowedOrigins);
        if (!siteCheck.ok) {
          const msg = siteCheck.error === "ORIGINS_NOT_CONFIGURED"
            ? "ALLOWED_EMDASH_ORIGINS is not configured on this Worker yet."
            : "This EmDash site origin is not in ALLOWED_EMDASH_ORIGINS.";
          return html(403, `<div class="card"><h1>Site not allowed</h1><p>${escapeHtml(msg)}</p></div>`);
        }
        const pluginId = validatePluginId(url.searchParams.get("plugin"));
        const shareId = validateShareId(url.searchParams.get("share"));
        if (!pluginId || !shareId) {
          return html(400, `<div class="card"><h1>Invalid share link</h1><p>Missing or invalid plugin or share identifier.</p></div>`);
        }
        try {
          const { authorizeUrl, pendingFlow } = await beginOAuth({
            workerOrigin: url.origin,
            siteOrigin: siteCheck.origin,
            pluginId,
            shareId,
            fetchImpl,
          });
          await roomCall(room, "/pending/put", pendingFlow);
          return new Response(null, {
            status: 302,
            headers: { ...securityHeaders(false), Location: authorizeUrl },
          });
        } catch (err) {
          return html(502, `<div class="card"><h1>Could not start sign-in</h1><p>${escapeHtml(err?.message ?? "OAuth error")}</p></div>`);
        }
      }

      if (url.pathname === "/callback" && request.method === "GET") {
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || !state) {
          return html(400, `<div class="card"><h1>Sign-in cancelled</h1><p>Missing authorization code or state.</p></div>`);
        }
        const consumed = await roomCall(room, "/pending/consume", { state });
        const flow = consumed.data?.flow;
        if (!flow) {
          return html(403, `<div class="card"><h1>Sign-in expired</h1><p>Reopen the share link from EmDash to try again.</p></div>`);
        }
        if (!allowedOrigins.has(flow.siteOrigin)) {
          return html(403, `<div class="card"><h1>Site not allowed</h1><p>Origin is no longer allowlisted.</p></div>`);
        }
        try {
          const token = await finishOAuth({ flow, code, fetchImpl });
          const sessionId = randomToken(32);
          await roomCall(room, "/session/put", {
            sessionId,
            siteOrigin: flow.siteOrigin,
            pluginId: flow.pluginId,
            shareId: flow.shareId,
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            tokenEndpoint: flow.tokenEndpoint,
            revokeEndpoint: flow.revokeEndpoint,
            clientId: flow.clientId,
            scope: token.scope,
            expiresIn: token.expiresIn,
          });
          return new Response(null, {
            status: 302,
            headers: {
              ...securityHeaders(false),
              Location: "/board",
              "Set-Cookie": `${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Lax; Path=/${secureAttr}`,
            },
          });
        } catch (err) {
          return html(502, `<div class="card"><h1>Could not complete sign-in</h1><p>${escapeHtml(err?.message ?? "Token exchange failed")}</p></div>`);
        }
      }

      const sessionId = parseCookie(request.headers.get("cookie"), COOKIE_NAME);
      const session = sessionId
        ? (await roomCall(room, "/session/get", { sessionId })).data?.session
        : null;

      if (url.pathname === "/board" && request.method === "GET") {
        if (!session) return html(401, `<div class="card"><h1>Not signed in</h1><p>Open the board link from EmDash to sign in.</p></div>`);
        if (!allowedOrigins.has(session.siteOrigin)) {
          return html(403, `<div class="card"><h1>Site not allowed</h1><p>Origin is no longer allowlisted.</p></div>`);
        }
        const shared = await callMcpTool({
          siteOrigin: session.siteOrigin,
          accessToken: session.accessToken,
          pluginId: session.pluginId,
          toolName: "board_open",
          args: { share: session.shareId },
          fetchImpl,
        });
        if (!shared.ok) {
          return html(403, `<div class="card"><h1>Access unavailable</h1><p>${escapeHtml(shared.error)}</p></div>`);
        }
        if (shared.data?.error) {
          return html(404, `<div class="card"><h1>Share unavailable</h1><p>This share may have expired or been stopped in EmDash.</p></div>`);
        }
        const boardRes = await roomCall(room, "/board/state", { shareId: session.shareId, sessionId });
        const notice = url.searchParams.get("sent") === "1" ? "Proposal sent for approval in EmDash." : null;
        return html(200, renderBoardPage(shared.data, boardRes.data, notice));
      }

      if (url.pathname === "/api/state" && request.method === "POST") {
        if (!requireSameOriginJson(request, url)) {
          return Response.json({ error: "FORBIDDEN" }, { status: 403, headers: securityHeaders(false) });
        }
        if (!session || !allowedOrigins.has(session.siteOrigin)) {
          return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: securityHeaders(false) });
        }
        const body = await request.json().catch(() => ({}));
        const res = await roomCall(room, "/board/state", {
          shareId: session.shareId,
          sessionId,
          ...(body?.move && { move: body.move }),
        });
        return Response.json(res.data, { status: res.status, headers: securityHeaders(false) });
      }

      if (url.pathname === "/api/propose" && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin) {
          return html(403, `<div class="card"><h1>Forbidden</h1><p>Cross-origin request rejected.</p></div>`);
        }
        if (!session || !allowedOrigins.has(session.siteOrigin)) {
          return html(401, `<div class="card"><h1>Not signed in</h1></div>`);
        }
        const form = await request.formData();
        const text = String(form.get("text") ?? "").trim();
        if (!text) return html(400, `<div class="card"><h1>Invalid text</h1><a href="/board">Back</a></div>`);
        const result = await callMcpTool({
          siteOrigin: session.siteOrigin,
          accessToken: session.accessToken,
          pluginId: session.pluginId,
          toolName: "board_propose",
          args: { share: session.shareId, text },
          fetchImpl,
        });
        if (!result.ok || result.data?.error) {
          return html(400, `<div class="card"><h1>Proposal not sent</h1><p>${escapeHtml(result.data?.error ?? result.error)}</p><a href="/board">Back</a></div>`);
        }
        return new Response(null, { status: 302, headers: { ...securityHeaders(false), Location: "/board?sent=1" } });
      }

      if (url.pathname === "/api/signout" && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin) {
          return html(403, `<div class="card"><h1>Forbidden</h1></div>`);
        }
        if (session) {
          await revokeToken({
            revokeEndpoint: session.revokeEndpoint,
            siteOrigin: session.siteOrigin,
            token: session.accessToken,
            fetchImpl,
          });
          await roomCall(room, "/session/delete", { sessionId });
        }
        return new Response(null, {
          status: 302,
          headers: {
            ...securityHeaders(false),
            Location: "/",
            "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/${secureAttr}`,
          },
        });
      }

      return html(404, `<div class="card"><h1>Not found</h1></div>`);
    },
  };
}

export default createWorkerHandler();
