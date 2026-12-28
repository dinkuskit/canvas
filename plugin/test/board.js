// A minimal connected board on its own origin. It uses only EmDash's published
// OAuth discovery, registration, consent, token, revoke and MCP endpoints.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const escape = text => String(text).replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
const json = async (url, body, headers) => {
  const response = await fetch(url, body && {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

async function callMcp(site, token, method, params) {
  const response = await fetch(`${site}/_emdash/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data:"))?.slice(5);
  return { status: response.status, body: data ? JSON.parse(data) : null };
}

/** The tool's own JSON, or `{ denied }` when EmDash refused the call before the plugin ran. */
export async function callTool(site, token, name, args) {
  const { status, body } = await callMcp(site, token, "tools/call", { name, arguments: args });
  const text = body?.result?.content?.[0]?.text;
  if (status !== 200 || !body?.result || body.result.isError) return { denied: text ?? JSON.stringify(body?.error ?? body) };
  return JSON.parse(text);
}

/** `site` is the one EmDash site this board trusts; links naming another are refused. */
export async function startBoard(site) {
  const pending = new Map();
  const sessions = new Map();
  let origin;

  async function begin(plugin, share) {
    const resource = (await json(`${site}/.well-known/oauth-protected-resource`)).body;
    const issuer = new URL(resource.authorization_servers[0]);
    const server = (await json(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`)).body;
    const scope = `mcp:tools:${plugin}`;
    const redirect_uri = `${origin}/callback`;
    const client = await json(server.registration_endpoint, { client_name: "Test board", redirect_uris: [redirect_uri], scope });
    if (client.status !== 201) throw new Error(JSON.stringify(client));
    const verifier = randomBytes(32).toString("base64url");
    const state = randomUUID();
    pending.set(state, { plugin, share, verifier, client_id: client.body.client_id, redirect_uri, server, resource: resource.resource });
    return `${server.authorization_endpoint}?${new URLSearchParams({
      response_type: "code", client_id: client.body.client_id, redirect_uri, scope, state, resource: resource.resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    })}`;
  }

  async function finish(params) {
    const flow = pending.get(params.get("state"));
    pending.delete(params.get("state"));
    if (!flow || !params.get("code")) return null;
    const token = await json(flow.server.token_endpoint, {
      grant_type: "authorization_code", code: params.get("code"), redirect_uri: flow.redirect_uri,
      client_id: flow.client_id, code_verifier: flow.verifier, resource: flow.resource,
    });
    if (token.status !== 200) throw new Error(JSON.stringify(token));
    const id = randomUUID();
    sessions.set(id, { ...flow, token: token.body });
    return id;
  }

  const tool = async (session, name, args) => {
    const result = await callTool(site, session.token.access_token, `${session.plugin}__${name}`, args);
    return result.denied ? { error: "NO_ACCESS" } : result;
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin);
    const send = (status, body, headers) => response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers }).end(body);
    try {
      if (url.pathname === "/open") {
        if (new URL(url.searchParams.get("site")).origin !== site) return send(403, "Unknown site");
        return send(302, "", { Location: await begin(url.searchParams.get("plugin"), url.searchParams.get("share")) });
      }
      if (url.pathname === "/callback") {
        const id = await finish(url.searchParams);
        return id ? send(302, "", { Location: "/board", "Set-Cookie": `board=${id}; HttpOnly; SameSite=Lax; Path=/` }) : send(403, "<h1>Not connected</h1>");
      }
      const session = sessions.get(/board=([^;]+)/.exec(request.headers.cookie ?? "")?.[1]);
      if (url.pathname !== "/board" || !session) return send(404, "Not found");
      if (request.method === "POST") {
        let body = "";
        for await (const chunk of request) body += chunk;
        const result = await tool(session, "board_propose", { share: session.share, text: new URLSearchParams(body).get("text") });
        return send(200, `<p role="status">${escape(result.error ?? "Sent for approval")}</p><a href="/board">Back</a>`);
      }
      const shared = await tool(session, "board_open", { share: session.share });
      return send(200, shared.error ? `<h1>${escape(shared.error)}</h1>` : `<h1>${escape(shared.text)}</h1>
        <ul>${shared.proposals.map(item => `<li>${escape(item.text)} (${escape(item.status)})</li>`).join("")}</ul>
        <form method="post"><label>New wording <input name="text"></label><button>Send proposal</button></form>`);
    } catch (error) {
      send(500, escape(error.stack));
    }
  });
  await new Promise(done => server.listen(0, "localhost", done));
  origin = `http://localhost:${server.address().port}`;
  return {
    origin, sessions,
    revoke: token => json(`${site}/_emdash/api/oauth/token/revoke`, { token }),
    refresh: session => json(session.server.token_endpoint, { grant_type: "refresh_token", refresh_token: session.token.refresh_token, client_id: session.client_id }),
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  };
}
