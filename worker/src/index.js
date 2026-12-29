import {
  BOARD_ROLES,
  beginOAuth,
  callMcpTool,
  finishOAuth,
  isAuthOrShareDenial,
  isDisposableTarget,
  isWsEnabled,
  mergeBoardCards,
  normalizeDesigns,
  parseAllowedOrigins,
  randomToken,
  resolveSessionRole,
  revokeToken,
  sha256Hex,
  validatePluginId,
  validateShareId,
  validateSiteOrigin,
} from "./auth.js";
import { BOARD_VIEW_CSS, BOARD_VIEW_JS } from "./board-assets.js";
import { boardKeyFor } from "./room.js";

export { CanvasBoardRoom, boardKeyFor } from "./room.js";

const COOKIE_NAME = "canvas_board_session";
const OAUTH_NONCE_COOKIE = "canvas_oauth_nonce";
const SHARD_PREFIX_RE = /^([0-9a-f]{32})\./;
const MAX_CONNECT_HEADER_BYTES = 8_192;
const BOARD_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self'; child-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const SIMPLE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, ch =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=") || null;
  }
  return null;
}

function securityHeaders(isHtml = false, csp = SIMPLE_CSP) {
  return {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...(isHtml && {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
    }),
  };
}

function html(status, body, extraHeaders) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canvas Board</title><style>
      *{box-sizing:border-box}
      body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f4f3ee;color:#1d2b30}
      main{max-width:960px;margin:0 auto;padding:24px 16px}
      .card{background:#fff;border:1px solid #d5d7d0;border-radius:14px;padding:18px;margin-bottom:16px}
      .meta{font-size:12px;color:#526168;margin-bottom:4px}
      h1{font-size:20px;margin:0 0 8px}
      h2{font-size:16px;margin:0 0 8px}
      a{color:#1d2b30}
    </style></head><body><main>${body}</main></body></html>`,
    { status, headers: { ...securityHeaders(true, SIMPLE_CSP), ...extraHeaders } },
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

function getOAuthRoom(env, state) {
  return env.BOARD_STATE.get(env.BOARD_STATE.idFromName(`oauth:${state}`));
}

async function boardShardFor(siteOrigin, pluginId, shareId) {
  return (await sha256Hex(boardKeyFor(siteOrigin, pluginId, shareId))).slice(0, 32);
}

function getBoardRoom(env, shard) {
  return env.BOARD_STATE.get(env.BOARD_STATE.idFromName(`board:${shard}`));
}

function getLegacyRoom(env) {
  return env.BOARD_STATE.get(env.BOARD_STATE.idFromName("board-v1"));
}

function getSessionRoom(env, sessionId) {
  const match = typeof sessionId === "string" ? SHARD_PREFIX_RE.exec(sessionId) : null;
  if (match) return getBoardRoom(env, match[1]);
  return getLegacyRoom(env);
}

/** Ensures pre-upgrade board-v1 card placements are migrated once into the canonical board shard. */
async function resolveBoardRoom(env, session, migratedCache) {
  const shard = await boardShardFor(session.siteOrigin, session.pluginId, session.shareId);
  const boardRoom = getBoardRoom(env, shard);
  const cacheKey = `${shard}:${boardKeyFor(session.siteOrigin, session.pluginId, session.shareId)}`;
  if (migratedCache.has(cacheKey)) return boardRoom;
  const target = {
    siteOrigin: session.siteOrigin,
    pluginId: session.pluginId,
    shareId: session.shareId,
  };
  const status = await roomCall(boardRoom, "/board/migration-status", target);
  if (!status.data?.migrated) {
    const legacy = await roomCall(getLegacyRoom(env), "/board/export", target);
    await roomCall(boardRoom, "/board/migrate", { ...target, cards: legacy.data?.cards ?? [] });
  }
  migratedCache.add(cacheKey);
  return boardRoom;
}

async function deleteSessionAndPresence(sessionRoom, boardRoom, sessionId) {
  await roomCall(sessionRoom, "/session/delete", { sessionId });
  if (boardRoom && !SHARD_PREFIX_RE.test(sessionId)) {
    await roomCall(boardRoom, "/presence/delete", { sessionId });
    await roomCall(boardRoom, "/ws/revoke", { sessionId });
  }
}

function requireSameOriginJson(request, url) {
  if (request.headers.get("origin") !== url.origin) return false;
  const ct = request.headers.get("content-type") ?? "";
  return ct.startsWith("application/json");
}

function matchesSessionTarget(session, target) {
  return Boolean(
    target &&
    target.site === session.siteOrigin &&
    target.plugin === session.pluginId &&
    target.share === session.shareId,
  );
}

function proposalErrorMessage(code, fallback) {
  if (code === "FORBIDDEN_READ_ONLY") {
    return "You have view-only access to this board.";
  }
  if (code === "INVALID_TEXT") {
    return "Enter new wording that differs from the current shared headline and stays within the character limit.";
  }
  if (code === "STALE_REVISION") {
    return "This page revision changed in EmDash. Refresh the board before sending a proposal.";
  }
  if (code === "DESIGN_UNAVAILABLE") {
    return "That shared design is no longer on this board. Refresh and choose another design.";
  }
  if (code === "TOO_MANY_PROPOSALS") {
    return "This page already has the maximum number of open proposals. Review, approve, or decline existing proposals in EmDash before sending another.";
  }
  if (code === "SHARE_UNAVAILABLE") {
    return "This share has expired or was stopped in EmDash. Ask an editor to share the headline again.";
  }
  if (code === "BOARD_TARGET_MISMATCH") {
    return "This tab is showing a different board than your current session. Reopen the board from EmDash before sending a proposal.";
  }
  if (code === "GENERATION_MISMATCH") {
    return "This board was restored to another checkpoint. Reopen or refresh the board before sending a proposal.";
  }
  if (code === "INVALID_INPUT") {
    return "This proposal could not be read. Return to the board and try again.";
  }
  return fallback ? `Could not send proposal (${fallback}). Please try again.` : "Could not send proposal. Please try again.";
}

function proposalErrorStatus(result) {
  const code = result.data?.error;
  if (code === "STALE_REVISION" || code === "BOARD_TARGET_MISMATCH") return 409;
  if (code === "SHARE_UNAVAILABLE" || code === "FORBIDDEN_READ_ONLY") return 403;
  if (code === "DESIGN_UNAVAILABLE" || code === "INVALID_TEXT" || code === "TOO_MANY_PROPOSALS" || code === "INVALID_INPUT") {
    return 400;
  }
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return 403;
    if (result.status >= 500 || result.status === 429) return 503;
    return 403;
  }
  return 400;
}

async function verifySessionAccess(session, sessionId, sessionRoom, boardRoom, fetchImpl) {
  let shared;
  try {
    shared = await callMcpTool({
      siteOrigin: session.siteOrigin,
      accessToken: session.accessToken,
      pluginId: session.pluginId,
      toolName: "board_open",
      args: { share: session.shareId },
      fetchImpl,
    });
  } catch {
    return { ok: false, status: 503, retryable: true, error: "UPSTREAM_UNAVAILABLE" };
  }
  if (!shared.ok || shared.data?.error) {
    if (isAuthOrShareDenial(shared)) {
      await deleteSessionAndPresence(sessionRoom, boardRoom, sessionId);
      return { ...shared, denied: true };
    }
    return { ...shared, retryable: true, status: 503 };
  }
  return shared;
}

/** Escaped preview document containing strictly authorized shared design fields. */
function renderCardPreview(design) {
  const showBefore = design.before && design.before !== design.text;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;padding:28px 24px;display:flex;flex-direction:column;justify-content:center;gap:14px;background:linear-gradient(155deg,#fcfbf7,#f0eee6);color:#172427;font:15px/1.45 system-ui,-apple-system,sans-serif}
    .bar{display:flex;align-items:center;justify-content:space-between;gap:8px;font:600 12px/1.2 system-ui,sans-serif;color:#51615c;border-bottom:1px solid #d9ddd7;padding-bottom:10px}
    .route{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#e6ece9;color:#233439;padding:3px 7px;border-radius:6px}
    .kicker{font:600 11px/1.2 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#62706b}
    h1{margin:0;font:700 30px/1.15 system-ui,-apple-system,sans-serif;letter-spacing:-.02em;word-break:break-word}
    .before{margin:0;font-size:13px;color:#5f6d68}
    .before s{color:#7c8884}
  </style></head><body>
    <div class="bar"><span>${escapeHtml(design.pageTitle)}</span>${design.route ? `<span class="route">${escapeHtml(design.route)}</span>` : ""}</div>
    <div class="kicker">${escapeHtml(design.label)}</div>
    <h1>${escapeHtml(design.text)}</h1>
    ${showBefore ? `<p class="before">Current: <s>${escapeHtml(design.before)}</s></p>` : ""}
  </body></html>`;
}

const BOARD_APP_JS = `import { connectBoard, mountBoard } from "/assets/board.js";

const bootstrapEl = document.getElementById("board-bootstrap");
const root = document.getElementById("root");
if (bootstrapEl && root) {
  const bootstrap = JSON.parse(bootstrapEl.textContent || "{}");
  const target = bootstrap.target;

  const drawer = document.createElement("div");
  drawer.className = "worker-drawer";
  drawer.innerHTML = \`
    <div class="drawer-head">
      <strong>Proposals</strong>
      <form method="post" action="/api/signout" class="signout-form">
        <input type="hidden" name="site">
        <input type="hidden" name="plugin">
        <input type="hidden" name="share">
        <button type="submit" class="drawer-secondary">Sign out</button>
      </form>
    </div>
    <p class="drawer-note">An editor must approve and apply proposals in EmDash. This board cannot save drafts or publish.</p>
    <form class="propose-form" method="post" action="/api/propose">
      <input type="hidden" name="site">
      <input type="hidden" name="plugin">
      <input type="hidden" name="share">
      <input type="hidden" name="writerGeneration">
      <label class="drawer-field">
        <span>Shared design</span>
        <select name="designId" aria-label="Shared design"></select>
      </label>
      <label class="drawer-field">
        <span>New wording</span>
        <input type="text" name="text" aria-label="New wording" required>
      </label>
      <button type="submit" class="drawer-primary">Send proposal</button>
      <p class="drawer-status" role="status"></p>
    </form>
    <div class="drawer-list-wrap">
      <h3>Board proposals</h3>
      <ul class="proposal-list"></ul>
    </div>
  \`;

  for (const form of drawer.querySelectorAll("form")) {
    form.querySelector('input[name="site"]').value = target.site;
    form.querySelector('input[name="plugin"]').value = target.plugin;
    form.querySelector('input[name="share"]').value = target.share;
  }

  const proposeForm = drawer.querySelector(".propose-form");
  const designSelect = drawer.querySelector('select[name="designId"]');
  const textInput = drawer.querySelector('input[name="text"]');
  const submitBtn = drawer.querySelector('button[type="submit"].drawer-primary');
  const drawerStatus = drawer.querySelector(".drawer-status");
  const proposalList = drawer.querySelector(".proposal-list");
  if (bootstrap.notice) drawerStatus.textContent = bootstrap.notice;

  let latestCards = Array.isArray(bootstrap.cards) ? bootstrap.cards : [];
  let latestProposals = Array.isArray(bootstrap.proposals) ? bootstrap.proposals : [];
  let currentRole = bootstrap.role === "viewer" ? "viewer" : "editor";
  const currentWriterGeneration = Number.isInteger(bootstrap.writerGeneration) && bootstrap.writerGeneration >= 1
    ? bootstrap.writerGeneration
    : 1;
  proposeForm.querySelector('input[name="writerGeneration"]').value = String(currentWriterGeneration);
  let ended = false;

  function applyRoleUi(role) {
    currentRole = role === "viewer" ? "viewer" : "editor";
    const readOnly = ended || currentRole === "viewer";
    textInput.disabled = readOnly;
    designSelect.disabled = readOnly;
    submitBtn.disabled = readOnly || latestCards.length === 0;
    if (!ended && currentRole === "viewer" && !drawerStatus.textContent) {
      drawerStatus.textContent = "View-only access";
    }
  }

  function syncDesignOptions(cards) {
    latestCards = cards;
    const prev = designSelect.value;
    const nextKey = cards.map(c => (c.designId || "") + "|" + (c.revisionId || "") + "|" + c.id + "|" + c.text).join("\\n");
    if (designSelect.dataset.key !== nextKey) {
      designSelect.dataset.key = nextKey;
      designSelect.replaceChildren();
      for (const card of cards) {
        const opt = document.createElement("option");
        opt.value = card.designId || "";
        opt.dataset.cardId = card.id;
        opt.dataset.revisionId = card.revisionId || "";
        opt.dataset.limit = String(card.limit || 160);
        opt.textContent = (card.page || card.route || "Page") + " · " + (card.text || card.label);
        designSelect.append(opt);
      }
      if (prev && cards.some(c => (c.designId || "") === prev)) {
        designSelect.value = prev;
      }
    }
    const chosen = cards.find(c => (c.designId || "") === designSelect.value) || cards[0];
    textInput.maxLength = chosen?.limit || 160;
    applyRoleUi(currentRole);
  }

  function renderProposals(list) {
    latestProposals = list;
    proposalList.replaceChildren();
    if (!list.length) {
      const empty = document.createElement("li");
      empty.className = "drawer-empty";
      empty.textContent = "No proposals sent from this board yet.";
      proposalList.append(empty);
      return;
    }
    for (const item of list) {
      const li = document.createElement("li");
      const strong = document.createElement("strong");
      strong.textContent = item.text;
      const meta = document.createElement("small");
      meta.textContent = " (" + (item.by || "Collaborator") + " · " + (item.status || "open") + ")";
      li.append(strong, meta);
      proposalList.append(li);
    }
  }

  syncDesignOptions(latestCards);
  renderProposals(latestProposals);
  applyRoleUi(currentRole);

  designSelect.addEventListener("change", () => {
    const chosen = latestCards.find(c => (c.designId || "") === designSelect.value);
    if (chosen?.limit) textInput.maxLength = chosen.limit;
  });

  const transportMode = bootstrap.transport?.mode === "auto" || bootstrap.transport?.mode === "websocket"
    ? bootstrap.transport.mode
    : "polling";
  let wsUrl = null;
  if (transportMode !== "polling") {
    const u = new URL("/api/ws", location.href);
    u.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    u.search = new URLSearchParams(target).toString();
    wsUrl = u.href;
  }

  const sync = connectBoard("/api/state", {
    target,
    transport: transportMode,
    wsUrl,
    writerGeneration: currentWriterGeneration,
    pollIntervalMs: 650,
    onState(state) {
      if (state.role) applyRoleUi(state.role);
      if (Array.isArray(state.cards)) syncDesignOptions(state.cards);
      if (Array.isArray(state.proposals)) renderProposals(state.proposals);
    },
  });

  proposeForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (ended || currentRole === "viewer") return;
    const chosen = latestCards.find(c => (c.designId || "") === designSelect.value) || latestCards[0];
    const text = textInput.value.trim();
    if (!chosen || !text) return;
    submitBtn.disabled = true;
    drawerStatus.textContent = "Sending proposal…";
    try {
      const payload = { target, text, writerGeneration: currentWriterGeneration };
      if (chosen.designId) payload.designId = chosen.designId;
      if (chosen.revisionId) payload.revisionId = chosen.revisionId;
      const res = await fetch("/api/propose", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        drawerStatus.textContent = data.message || data.error || "Proposal not sent.";
        return;
      }
      textInput.value = "";
      drawerStatus.textContent = "Proposal sent for approval in EmDash.";
      await sync().catch(() => {});
    } catch {
      drawerStatus.textContent = "Could not reach board server. Try again.";
    } finally {
      applyRoleUi(currentRole);
    }
  });

  mountBoard(root, sync, null, {
    title: bootstrap.title || "Canvas Board",
    allowRemove: false,
    pollIntervalMs: 650,
    readOnly: currentRole === "viewer",
    chat: drawer,
    onAccessEnded(status) {
      ended = true;
      latestCards = [];
      latestProposals = [];
      proposalList.replaceChildren();
      designSelect.replaceChildren();
      applyRoleUi("viewer");
      drawerStatus.textContent = status === 4412
        ? "Board restored · reopen from EmDash to resync"
        : (status === 409 || status === 4409
          ? "Board changed in another tab · reopen from EmDash"
          : "Access removed · check project permissions");
    },
  });
}
`;

function renderBoardHtml(session, sharedData, boardState, notice, { role, transport }) {
  const designs = normalizeDesigns(sharedData);
  const cards = mergeBoardCards(designs, boardState.cards, null, boardState.removedCardIds);
  const proposals = Array.isArray(sharedData?.proposals) ? sharedData.proposals : [];
  const title = sharedData?.title || "Canvas Board";
  const target = { site: session.siteOrigin, plugin: session.pluginId, share: session.shareId };

  const fallbackCards = cards.map(c =>
    `<article data-id="${escapeHtml(c.id)}"${c.designId ? ` data-design-id="${escapeHtml(c.designId)}"` : ""} data-page-id="${escapeHtml(c.pageId)}"${c.revisionId ? ` data-revision-id="${escapeHtml(c.revisionId)}"` : ""} data-x="${Math.round(c.x)}" data-y="${Math.round(c.y)}"><h2>${escapeHtml(c.text)}</h2><p>${escapeHtml(c.page)}${c.route ? ` (${escapeHtml(c.route)})` : ""} · ${escapeHtml(c.label)}</p></article>`).join("");
  const fallbackProposals = proposals.length
    ? `<ul>${proposals.map(p => `<li><strong>${escapeHtml(p.text)}</strong> (${escapeHtml(p.by)} · ${escapeHtml(p.status)})</li>`).join("")}</ul>`
    : `<p>No proposals sent from this board yet.</p>`;

  const bootstrap = safeJson({
    target,
    title,
    role,
    transport,
    writerGeneration: boardState.writerGeneration ?? 1,
    expiresAt: sharedData?.expiresAt ?? null,
    cards,
    proposals,
    notice: notice ?? null,
  });

  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<link rel="stylesheet" href="/assets/board.css"><style>
      html,body,#root{height:100%;margin:0}
      .worker-drawer{display:flex;flex-direction:column;gap:12px;height:100%}
      .drawer-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .drawer-note,.drawer-status,.drawer-empty{margin:0;font-size:12px;color:#526168}
      .propose-form{display:grid;gap:10px}
      .drawer-field{display:grid;gap:4px;font-size:12px;font-weight:600;color:#233439}
      .drawer-field select,.drawer-field input{box-sizing:border-box;min-width:0;max-width:100%;font:13px/1.35 system-ui,sans-serif;padding:8px 10px;border:1px solid #c6cdc9;border-radius:8px;background:#fff;color:#1d2b30;width:100%}
      .drawer-primary{font:600 13px system-ui,sans-serif;padding:8px 12px;border-radius:8px;border:1px solid #233439;background:#233439;color:#fff;cursor:pointer}
      .drawer-secondary{font:600 12px system-ui,sans-serif;padding:6px 10px;border-radius:8px;border:1px solid #c6cdc9;background:#fff;color:#233439;cursor:pointer}
      .drawer-primary:disabled{opacity:.5;cursor:not-allowed}
      .drawer-list-wrap h3{margin:4px 0 6px;font-size:13px}
      .proposal-list{margin:0;padding-left:18px;display:grid;gap:6px;font-size:13px}
      .fallback-shell{max-width:960px;margin:0 auto;padding:24px 16px;font:14px/1.45 system-ui,sans-serif}
    </style></head><body>` +
    `<div id="root"><div class="fallback-shell"><h1>${escapeHtml(title)}</h1>${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ""}${fallbackCards}<section><h2>Board proposals</h2>${fallbackProposals}</section></div></div>` +
    `<script id="board-bootstrap" type="application/json">${bootstrap}</script>` +
    `<script type="module" src="/assets/app.js"></script></body></html>`,
    { status: 200, headers: securityHeaders(true, BOARD_CSP) },
  );
}

export function createWorkerHandler({ fetchImpl = fetch } = {}) {
  const migratedBoards = new Set();
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const allowedOrigins = parseAllowedOrigins(env.ALLOWED_EMDASH_ORIGINS);
      const secureAttr = url.protocol === "https:" ? "; Secure" : "";

      if (url.pathname === "/health" && request.method === "GET") {
        const rawRevision = typeof env.BOARD_BUILD_REVISION === "string" ? env.BOARD_BUILD_REVISION.trim() : "";
        const revision = /^[0-9a-f]{40}$/i.test(rawRevision) ? rawRevision.toLowerCase() : null;
        const disposable = isDisposableTarget(env);
        return Response.json(
          {
            ok: true,
            service: "dinkus-canvas-board",
            originsConfigured: allowedOrigins.size > 0,
            wsEnabled: isWsEnabled(env),
            ...(revision && { revision }),
            ...(disposable && { disposable: true }),
          },
          { headers: securityHeaders(false) },
        );
      }

      if (url.pathname === "/assets/board.css" && request.method === "GET") {
        return new Response(BOARD_VIEW_CSS, {
          status: 200,
          headers: { ...securityHeaders(false), "Content-Type": "text/css; charset=utf-8" },
        });
      }

      if (url.pathname === "/assets/board.js" && request.method === "GET") {
        return new Response(BOARD_VIEW_JS, {
          status: 200,
          headers: { ...securityHeaders(false), "Content-Type": "text/javascript; charset=utf-8" },
        });
      }

      if (url.pathname === "/assets/app.js" && request.method === "GET") {
        return new Response(BOARD_APP_JS, {
          status: 200,
          headers: { ...securityHeaders(false), "Content-Type": "text/javascript; charset=utf-8" },
        });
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
          const browserNonce = randomToken(32);
          const oauthRoom = getOAuthRoom(env, pendingFlow.state);
          await roomCall(oauthRoom, "/pending/put", { ...pendingFlow, browserNonce });
          return new Response(null, {
            status: 302,
            headers: {
              ...securityHeaders(false),
              Location: authorizeUrl,
              "Set-Cookie": `${OAUTH_NONCE_COOKIE}=${browserNonce}; HttpOnly; SameSite=Lax; Max-Age=600; Path=/callback${secureAttr}`,
            },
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
        const browserNonce = parseCookie(request.headers.get("cookie"), OAUTH_NONCE_COOKIE);
        if (!browserNonce) {
          return html(403, `<div class="card"><h1>Sign-in blocked</h1><p>This sign-in link must be completed in the browser that started it.</p></div>`);
        }
        const oauthRoom = getOAuthRoom(env, state);
        let consumed = await roomCall(oauthRoom, "/pending/consume", { state, browserNonce });
        if (!consumed.data?.flow && !consumed.data?.error) {
          consumed = await roomCall(getLegacyRoom(env), "/pending/consume", { state, browserNonce });
        }
        const flow = consumed.data?.flow;
        if (!flow) {
          const msg = consumed.data?.error === "NONCE_MISMATCH"
            ? "This sign-in link does not belong to this browser."
            : "Reopen the share link from EmDash to try again.";
          return html(403, `<div class="card"><h1>Sign-in expired</h1><p>${escapeHtml(msg)}</p></div>`);
        }
        if (!allowedOrigins.has(flow.siteOrigin)) {
          return html(403, `<div class="card"><h1>Site not allowed</h1><p>Origin is no longer allowlisted.</p></div>`);
        }
        const clearNonce = `${OAUTH_NONCE_COOKIE}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/callback${secureAttr}`;
        try {
          const token = await finishOAuth({ flow, code, fetchImpl });
          const shard = await boardShardFor(flow.siteOrigin, flow.pluginId, flow.shareId);
          const sessionId = `${shard}.${randomToken(32)}`;
          const boardRoom = getBoardRoom(env, shard);
          await roomCall(boardRoom, "/session/put", {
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
          const headers = new Headers(securityHeaders(false));
          headers.set("Location", "/board");
          headers.append("Set-Cookie", `${COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Lax; Path=/${secureAttr}`);
          headers.append("Set-Cookie", clearNonce);
          return new Response(null, { status: 302, headers });
        } catch (err) {
          return html(
            502,
            `<div class="card"><h1>Could not complete sign-in</h1><p>${escapeHtml(err?.message ?? "Token exchange failed")}</p></div>`,
            { "Set-Cookie": clearNonce },
          );
        }
      }

      const sessionId = parseCookie(request.headers.get("cookie"), COOKIE_NAME);
      const sessionRoom = sessionId ? getSessionRoom(env, sessionId) : null;
      const session = sessionId && sessionRoom
        ? (await roomCall(sessionRoom, "/session/get", { sessionId })).data?.session
        : null;
      const boardRoom = session ? await resolveBoardRoom(env, session, migratedBoards) : null;

      if (url.pathname === "/api/ws" && request.method === "GET") {
        if (!isWsEnabled(env)) {
          return Response.json({ error: "WEBSOCKET_DISABLED" }, { status: 404, headers: securityHeaders(false) });
        }
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return Response.json({ error: "UPGRADE_REQUIRED" }, { status: 426, headers: securityHeaders(false) });
        }
        if (request.headers.get("origin") !== url.origin) {
          return Response.json({ error: "FORBIDDEN" }, { status: 403, headers: securityHeaders(false) });
        }
        if (!session) {
          return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: securityHeaders(false) });
        }
        if (!allowedOrigins.has(session.siteOrigin)) {
          await deleteSessionAndPresence(sessionRoom, boardRoom, sessionId);
          return Response.json({ error: "ACCESS_REVOKED" }, { status: 403, headers: securityHeaders(false) });
        }
        const target = {
          site: url.searchParams.get("site") ?? "",
          plugin: url.searchParams.get("plugin") ?? "",
          share: url.searchParams.get("share") ?? "",
        };
        if (!matchesSessionTarget(session, target)) {
          return Response.json({ error: "BOARD_TARGET_MISMATCH" }, { status: 409, headers: securityHeaders(false) });
        }
        const reconnect = url.searchParams.get("reconnect") === "1";
        let sinceSeq;
        if (url.searchParams.has("sinceSeq")) {
          const parsedSeq = Number(url.searchParams.get("sinceSeq"));
          if (!Number.isInteger(parsedSeq) || parsedSeq < 0) {
            return Response.json({ error: "INVALID_SINCE_SEQ" }, { status: 400, headers: securityHeaders(false) });
          }
          sinceSeq = parsedSeq;
        }
        let writerGeneration;
        if (url.searchParams.has("writerGeneration")) {
          const parsedGen = Number(url.searchParams.get("writerGeneration"));
          if (!Number.isInteger(parsedGen) || parsedGen < 1) {
            return Response.json({ error: "INVALID_GENERATION" }, { status: 400, headers: securityHeaders(false) });
          }
          writerGeneration = parsedGen;
        }
        const authCheck = await verifySessionAccess(session, sessionId, sessionRoom, boardRoom, fetchImpl);
        if (authCheck.retryable) {
          return Response.json(
            { error: "UPSTREAM_UNAVAILABLE", retryable: true },
            { status: 503, headers: securityHeaders(false) },
          );
        }
        if (!authCheck.ok || authCheck.data?.error) {
          return Response.json(
            { error: authCheck.data?.error ?? authCheck.error ?? "ACCESS_REVOKED" },
            { status: 403, headers: securityHeaders(false) },
          );
        }

        const role = resolveSessionRole(session, authCheck.data, env);
        const actorId = (await sha256Hex(sessionId)).slice(0, 16);
        const designs = normalizeDesigns(authCheck.data);
        const proposals = Array.isArray(authCheck.data.proposals) ? authCheck.data.proposals : [];
        const baseMeta = {
          siteOrigin: session.siteOrigin,
          pluginId: session.pluginId,
          shareId: session.shareId,
          sessionId,
          actorId,
          label: `Collaborator ${sessionId.slice(-4)}`,
          role,
          expiresAt: Number.isFinite(session.expiresAt) ? session.expiresAt : Date.now() + 3600_000,
          reconnect,
          ...(sinceSeq !== undefined && { sinceSeq }),
          ...(writerGeneration !== undefined && { writerGeneration }),
        };
        const fullHeader = asciiJson({ ...baseMeta, designs, proposals });
        const connectHeader = fullHeader.length <= MAX_CONNECT_HEADER_BYTES
          ? fullHeader
          : asciiJson(baseMeta);

        return boardRoom.fetch(new Request("https://board.internal/ws/connect", {
          method: "GET",
          headers: {
            Upgrade: "websocket",
            "X-Board-Connect": connectHeader,
          },
        }));
      }

      if (url.pathname === "/board" && request.method === "GET") {
        if (!session) return html(401, `<div class="card"><h1>Not signed in</h1><p>Open the board link from EmDash to sign in.</p></div>`);
        if (!allowedOrigins.has(session.siteOrigin)) {
          return html(403, `<div class="card"><h1>Site not allowed</h1><p>Origin is no longer allowlisted.</p></div>`);
        }
        const shared = await verifySessionAccess(session, sessionId, sessionRoom, boardRoom, fetchImpl);
        if (shared.retryable) {
          return html(503, `<div class="card"><h1>Temporarily unavailable</h1><p>Could not reach EmDash to verify access. Please reload in a moment.</p></div>`);
        }
        if (!shared.ok) {
          return html(403, `<div class="card"><h1>Access unavailable</h1><p>${escapeHtml(shared.error)}</p></div>`);
        }
        if (shared.data?.error) {
          return html(404, `<div class="card"><h1>Share unavailable</h1><p>This share may have expired or been stopped in EmDash.</p></div>`);
        }
        const role = resolveSessionRole(session, shared.data, env);
        const wsEnabled = isWsEnabled(env);
        const forcePolling = url.searchParams.get("transport") === "polling";
        const transport = {
          mode: wsEnabled && !forcePolling ? "auto" : "polling",
          wsEnabled,
        };
        const boardRes = await roomCall(boardRoom, "/board/state", {
          siteOrigin: session.siteOrigin,
          pluginId: session.pluginId,
          shareId: session.shareId,
          sessionId,
          label: `Collaborator ${sessionId.slice(-4)}`,
        });
        const notice = url.searchParams.get("sent") === "1" ? "Proposal sent for approval in EmDash." : null;
        return renderBoardHtml(session, shared.data, boardRes.data, notice, { role, transport });
      }

      if (url.pathname === "/api/state" && request.method === "POST") {
        if (!requireSameOriginJson(request, url)) {
          return Response.json({ error: "FORBIDDEN" }, { status: 403, headers: securityHeaders(false) });
        }
        if (!session || !allowedOrigins.has(session.siteOrigin)) {
          return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: securityHeaders(false) });
        }
        const body = await request.json().catch(() => null);
        if (!matchesSessionTarget(session, body?.target)) {
          return Response.json({ error: "BOARD_TARGET_MISMATCH" }, { status: 409, headers: securityHeaders(false) });
        }
        const authCheck = await verifySessionAccess(session, sessionId, sessionRoom, boardRoom, fetchImpl);
        if (authCheck.retryable) {
          return Response.json(
            { error: "UPSTREAM_UNAVAILABLE", retryable: true },
            { status: 503, headers: securityHeaders(false) },
          );
        }
        if (!authCheck.ok || authCheck.data?.error) {
          return Response.json(
            { error: authCheck.data?.error ?? authCheck.error ?? "ACCESS_REVOKED" },
            { status: 403, headers: securityHeaders(false) },
          );
        }
        const role = resolveSessionRole(session, authCheck.data, env);
        const change = body?.change ?? body?.move ?? null;
        if (change && role !== BOARD_ROLES.EDITOR) {
          return Response.json(
            { error: "FORBIDDEN_READ_ONLY" },
            { status: 403, headers: securityHeaders(false) },
          );
        }
        const designs = normalizeDesigns(authCheck.data);
        const validCardIds = designs.map(d => d.placementId);
        const actorId = change ? (await sha256Hex(sessionId)).slice(0, 16) : undefined;
        const writerGeneration = body?.writerGeneration !== undefined
          ? body.writerGeneration
          : change?.writerGeneration;
        const roomRes = await roomCall(boardRoom, "/board/state", {
          siteOrigin: session.siteOrigin,
          pluginId: session.pluginId,
          shareId: session.shareId,
          sessionId,
          label: `Collaborator ${sessionId.slice(-4)}`,
          validCardIds,
          ...(actorId && { actorId }),
          ...(writerGeneration !== undefined && { writerGeneration }),
          ...(change && { change }),
        });
        if (roomRes.status !== 200) {
          return Response.json(roomRes.data, { status: roomRes.status, headers: securityHeaders(false) });
        }
        const cards = mergeBoardCards(
          designs,
          roomRes.data.cards,
          body?.includePreviews ? renderCardPreview : null,
          roomRes.data.removedCardIds,
        );
        return Response.json({
          boardId: authCheck.data.boardId ?? session.shareId,
          title: authCheck.data.title ?? "Canvas Board",
          expiresAt: authCheck.data.expiresAt,
          role,
          seq: roomRes.data.seq ?? 0,
          writerGeneration: roomRes.data.writerGeneration ?? 1,
          cards,
          proposals: Array.isArray(authCheck.data.proposals) ? authCheck.data.proposals : [],
          people: roomRes.data.people,
          conflict: roomRes.data.conflict,
          saved: true,
          current: true,
          ...(isDisposableTarget(env) && roomRes.data.telemetry && { telemetry: roomRes.data.telemetry }),
        }, { status: 200, headers: securityHeaders(false) });
      }

      if (url.pathname === "/api/propose" && request.method === "POST") {
        const isJson = (request.headers.get("content-type") ?? "").startsWith("application/json");
        const respondError = (status, code, extra = {}) => {
          const msg = proposalErrorMessage(code, extra.fallback ?? code);
          if (isJson) {
            return Response.json(
              {
                error: code,
                message: msg,
                ...(extra.reauthRequired && { reauthRequired: true }),
                ...(extra.writerGeneration !== undefined && { writerGeneration: extra.writerGeneration }),
                ...(extra.currentRevisionId && { currentRevisionId: extra.currentRevisionId }),
              },
              { status, headers: securityHeaders(false) },
            );
          }
          return html(status, `<div class="card"><h1>Proposal not sent</h1><p>${escapeHtml(msg)}</p><a href="/board">Back</a></div>`);
        };

        if (request.headers.get("origin") !== url.origin) {
          return isJson
            ? Response.json({ error: "FORBIDDEN" }, { status: 403, headers: securityHeaders(false) })
            : html(403, `<div class="card"><h1>Forbidden</h1><p>Cross-origin request rejected.</p></div>`);
        }
        if (!session || !allowedOrigins.has(session.siteOrigin)) {
          return isJson
            ? Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: securityHeaders(false) })
            : html(401, `<div class="card"><h1>Not signed in</h1></div>`);
        }

        let target, text, designId, revisionId, writerGeneration;
        if (isJson) {
          const body = await request.json().catch(() => null);
          target = body?.target;
          text = typeof body?.text === "string" ? body.text.trim() : "";
          designId = typeof body?.designId === "string" && body.designId.trim() ? body.designId.trim() : undefined;
          revisionId = typeof body?.revisionId === "string" && body.revisionId.trim() ? body.revisionId.trim() : undefined;
          writerGeneration = body?.writerGeneration;
        } else {
          const form = await request.formData();
          target = {
            site: String(form.get("site") ?? ""),
            plugin: String(form.get("plugin") ?? ""),
            share: String(form.get("share") ?? ""),
          };
          text = String(form.get("text") ?? "").trim();
          const rawDesign = String(form.get("designId") ?? "").trim();
          const rawRevision = String(form.get("revisionId") ?? "").trim();
          const rawGen = form.get("writerGeneration");
          if (rawGen !== null && String(rawGen).trim() !== "") {
            const trimmedGen = String(rawGen).trim();
            writerGeneration = /^[1-9]\d*$/.test(trimmedGen) ? Number(trimmedGen) : NaN;
          }
          designId = rawDesign || undefined;
          revisionId = rawRevision || undefined;
        }

        if (!matchesSessionTarget(session, target)) {
          return respondError(409, "BOARD_TARGET_MISMATCH");
        }
        const genRes = await roomCall(boardRoom, "/board/generation", {
          siteOrigin: session.siteOrigin,
          pluginId: session.pluginId,
          shareId: session.shareId,
        });
        const currentGen = genRes.data?.writerGeneration ?? 1;
        if (writerGeneration !== undefined) {
          if (typeof writerGeneration !== "number" || !Number.isInteger(writerGeneration) || writerGeneration < 1) {
            return respondError(400, "INVALID_GENERATION");
          }
          if (writerGeneration !== currentGen) {
            return respondError(409, "GENERATION_MISMATCH", {
              reauthRequired: true,
              writerGeneration: currentGen,
            });
          }
        } else if (currentGen > 1) {
          return respondError(409, "GENERATION_MISMATCH", {
            reauthRequired: true,
            writerGeneration: currentGen,
          });
        }
        if (resolveSessionRole(session, null, env) !== BOARD_ROLES.EDITOR) {
          return respondError(403, "FORBIDDEN_READ_ONLY");
        }
        if (!text) {
          return respondError(400, "INVALID_TEXT");
        }

        // Recheck current access and server-enforced viewer role via EmDash board_open before proposing.
        let openCheck;
        try {
          openCheck = await callMcpTool({
            siteOrigin: session.siteOrigin,
            accessToken: session.accessToken,
            pluginId: session.pluginId,
            toolName: "board_open",
            args: { share: session.shareId },
            fetchImpl,
          });
        } catch {
          return respondError(503, "UPSTREAM_UNAVAILABLE");
        }
        if (!openCheck.ok || openCheck.data?.error) {
          const openErr = openCheck.data?.error;
          if (isAuthOrShareDenial(openCheck)) {
            await deleteSessionAndPresence(sessionRoom, boardRoom, sessionId);
            return respondError(403, openErr ?? "SHARE_UNAVAILABLE", { fallback: openCheck.error });
          }
          if (openErr !== "INVALID_TEXT" && openErr !== "TOO_MANY_PROPOSALS" &&
              openErr !== "STALE_REVISION" && openErr !== "DESIGN_UNAVAILABLE") {
            return respondError(503, "UPSTREAM_UNAVAILABLE");
          }
        } else if (resolveSessionRole(session, openCheck.data, env) !== BOARD_ROLES.EDITOR) {
          return respondError(403, "FORBIDDEN_READ_ONLY");
        }

        let result;
        try {
          result = await callMcpTool({
            siteOrigin: session.siteOrigin,
            accessToken: session.accessToken,
            pluginId: session.pluginId,
            toolName: "board_propose",
            args: {
              share: session.shareId,
              text,
              ...(designId && { designId }),
              ...(revisionId && { revisionId }),
            },
            fetchImpl,
          });
        } catch {
          return respondError(503, "UPSTREAM_UNAVAILABLE");
        }
        if (!result.ok || result.data?.error) {
          const code = result.data?.error ?? (result.status >= 500 || result.status === 429 ? "UPSTREAM_UNAVAILABLE" : "SHARE_UNAVAILABLE");
          const status = proposalErrorStatus(result);
          if (status === 403 && isAuthOrShareDenial(result)) {
            await deleteSessionAndPresence(sessionRoom, boardRoom, sessionId);
          }
          return respondError(status, code, {
            fallback: result.error,
            currentRevisionId: result.data?.currentRevisionId,
          });
        }
        if (isJson) {
          return Response.json({ ok: true, ...result.data }, { status: 200, headers: securityHeaders(false) });
        }
        return new Response(null, { status: 302, headers: { ...securityHeaders(false), Location: "/board?sent=1" } });
      }

      if (url.pathname === "/api/signout" && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin) {
          return html(403, `<div class="card"><h1>Forbidden</h1></div>`);
        }
        const form = await request.formData().catch(() => null);
        if (session && form) {
          const target = {
            site: String(form.get("site") ?? ""),
            plugin: String(form.get("plugin") ?? ""),
            share: String(form.get("share") ?? ""),
          };
          if (!matchesSessionTarget(session, target)) {
            return html(409, `<div class="card"><h1>Board changed</h1><p>This tab is showing a different board than your current session.</p></div>`);
          }
        }
        if (session) {
          await revokeToken({
            revokeEndpoint: session.revokeEndpoint,
            siteOrigin: session.siteOrigin,
            token: session.accessToken,
            fetchImpl,
          });
          await deleteSessionAndPresence(sessionRoom, boardRoom, sessionId);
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
