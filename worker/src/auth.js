import {
  BOARD_ROLES,
  callMcpTool,
  isAuthOrShareDenial,
  isReadOnlyByEnv,
  mergeBoardCards,
  normalizeDesigns,
  normalizeOrigin,
  parseAllowedOrigins,
  parseReadOnlyShares,
  resolveSessionRole,
  sha256Hex,
} from "./room.js";

const PLUGIN_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SHARE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export {
  BOARD_ROLES,
  callMcpTool,
  isAuthOrShareDenial,
  isReadOnlyByEnv,
  mergeBoardCards,
  normalizeDesigns,
  parseAllowedOrigins,
  parseReadOnlyShares,
  resolveSessionRole,
  sha256Hex,
};

export function isWsEnabled(env) {
  return env?.BOARD_WS_ENABLED === "1" || env?.BOARD_WS_ENABLED === "true";
}

export function isDisposableTarget(env) {
  return env?.BOARD_DISPOSABLE_TARGET === "1" || env?.BOARD_DISPOSABLE_TARGET === "true";
}

/** Validates an incoming `site` query param against the explicit origin allowlist. */
export function validateSiteOrigin(siteParam, allowedOrigins) {
  if (!(allowedOrigins instanceof Set) || allowedOrigins.size === 0) {
    return { ok: false, error: "ORIGINS_NOT_CONFIGURED" };
  }
  const normalized = normalizeOrigin(siteParam);
  if (!normalized || !allowedOrigins.has(normalized)) {
    return { ok: false, error: "SITE_NOT_ALLOWED" };
  }
  return { ok: true, origin: normalized };
}

export function validatePluginId(value) {
  return typeof value === "string" && PLUGIN_ID_RE.test(value) ? value : null;
}

export function validateShareId(value) {
  return typeof value === "string" && SHARE_ID_RE.test(value) ? value : null;
}

/** Ensures discovered OAuth endpoints stay pinned to the allowlisted EmDash origin. */
export function assertSameOriginEndpoint(endpoint, siteOrigin) {
  if (typeof endpoint !== "string") throw new Error("INVALID_ENDPOINT");
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("INVALID_ENDPOINT");
  }
  if (url.origin !== siteOrigin || url.username || url.password) {
    throw new Error("CROSS_ORIGIN_ENDPOINT");
  }
  return url.href;
}

function base64Url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function rejectRedirect(response) {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw new Error("REDIRECT_REJECTED");
  }
}

async function fetchJson(fetchImpl, url, { method = "GET", body, headers } = {}) {
  const response = await fetchImpl(url, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  rejectRedirect(response);
  const data = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, data };
}

/** Starts EmDash OAuth authorization code + S256 PKCE requesting strictly `mcp:tools:<pluginId>`. */
export async function beginOAuth({ workerOrigin, siteOrigin, pluginId, shareId, fetchImpl = fetch }) {
  const protectedRes = await fetchJson(fetchImpl, `${siteOrigin}/.well-known/oauth-protected-resource`);
  if (!protectedRes.ok || !Array.isArray(protectedRes.data?.authorization_servers) || !protectedRes.data.authorization_servers[0]) {
    throw new Error("OAUTH_DISCOVERY_FAILED");
  }
  const issuerUrl = new URL(assertSameOriginEndpoint(protectedRes.data.authorization_servers[0], siteOrigin));
  const resource = typeof protectedRes.data.resource === "string"
    ? assertSameOriginEndpoint(protectedRes.data.resource, siteOrigin)
    : siteOrigin;

  const issuerPath = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname;
  const metaUrl = assertSameOriginEndpoint(
    `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    siteOrigin,
  );
  const metaRes = await fetchJson(fetchImpl, metaUrl);
  if (!metaRes.ok || !metaRes.data) throw new Error("OAUTH_METADATA_FAILED");

  const registrationEndpoint = assertSameOriginEndpoint(metaRes.data.registration_endpoint, siteOrigin);
  const authorizationEndpoint = assertSameOriginEndpoint(metaRes.data.authorization_endpoint, siteOrigin);
  const tokenEndpoint = assertSameOriginEndpoint(metaRes.data.token_endpoint, siteOrigin);
  const revokeEndpoint = metaRes.data.revocation_endpoint
    ? assertSameOriginEndpoint(metaRes.data.revocation_endpoint, siteOrigin)
    : `${siteOrigin}/_emdash/api/oauth/token/revoke`;

  const scope = `mcp:tools:${pluginId}`;
  const redirectUri = `${workerOrigin}/callback`;
  const clientRes = await fetchJson(fetchImpl, registrationEndpoint, {
    method: "POST",
    body: { client_name: "Canvas Board Worker", redirect_uris: [redirectUri], scope },
  });
  if (!clientRes.ok || typeof clientRes.data?.client_id !== "string") {
    throw new Error("OAUTH_REGISTRATION_FAILED");
  }

  const verifier = randomToken(32);
  const state = randomToken(24);
  const challenge = await pkceChallenge(verifier);
  const authorizeUrl = `${authorizationEndpoint}?${new URLSearchParams({
    response_type: "code",
    client_id: clientRes.data.client_id,
    redirect_uri: redirectUri,
    scope,
    state,
    resource,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })}`;

  return {
    authorizeUrl,
    pendingFlow: {
      state,
      siteOrigin,
      pluginId,
      shareId,
      verifier,
      clientId: clientRes.data.client_id,
      redirectUri,
      tokenEndpoint,
      revokeEndpoint,
      resource,
      scope,
    },
  };
}

/** Exchanges the authorization code with PKCE verifier on the pinned token endpoint. */
export async function finishOAuth({ flow, code, fetchImpl = fetch }) {
  const tokenEndpoint = assertSameOriginEndpoint(flow.tokenEndpoint, flow.siteOrigin);
  const tokenRes = await fetchJson(fetchImpl, tokenEndpoint, {
    method: "POST",
    body: {
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.verifier,
      resource: flow.resource,
    },
  });
  if (!tokenRes.ok || typeof tokenRes.data?.access_token !== "string") {
    throw new Error("OAUTH_TOKEN_FAILED");
  }
  if (typeof tokenRes.data.scope === "string" && tokenRes.data.scope !== flow.scope) {
    throw new Error("OAUTH_SCOPE_MISMATCH");
  }
  return {
    accessToken: tokenRes.data.access_token,
    refreshToken: typeof tokenRes.data.refresh_token === "string" ? tokenRes.data.refresh_token : null,
    scope: typeof tokenRes.data.scope === "string" ? tokenRes.data.scope : flow.scope,
    expiresIn: typeof tokenRes.data.expires_in === "number" ? tokenRes.data.expires_in : 3600,
  };
}

export async function revokeToken({ revokeEndpoint, siteOrigin, token, fetchImpl = fetch }) {
  if (!token) return;
  const endpoint = assertSameOriginEndpoint(revokeEndpoint, siteOrigin);
  await fetchJson(fetchImpl, endpoint, { method: "POST", body: { token } }).catch(() => null);
}
