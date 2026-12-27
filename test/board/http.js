import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { boardHost } from "../../src/board/host.js";

export async function alternatives(connect, page) {
  const { resource, base, headline } = await connect().open();
  return {
    resource, base, original: headline, layout: page.data.layout, block: "store-home-opener",
    options: [
      { id: "weekend", label: "Option A", by: "Mira", headline: "Made for the weekend" },
      { id: "daily", label: "Option B", by: "Pi fixture · Draft only", headline: "Everyday goods, chosen well" },
    ],
  };
}

// Synthetic identities on loopback only. Never expose this fixture to a network.
export async function listen(db, pair, previews, members) {
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const server = createServer(async (req, res) => {
    if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
    if (req.url === "/mira" || req.url === "/jon") {
      res.setHeader("Set-Cookie", "fixture=" + req.url.slice(1) + "; SameSite=Strict; HttpOnly; Path=/");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}${css}</style><div id="root"></div>
        <script type="module">${script}
        mountBoard(document.querySelector("#root"), connectBoard("/comparison"));</script>`);
    }
    if (req.url !== "/comparison" || req.method !== "POST") return res.writeHead(404).end();
    const response = await handle(new Request(origin + req.url, {
      method: req.method, headers: req.headers, body: req, duplex: "half",
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const handle = boardHost({ origin, db, pair, previews,
    member: request => members.get(request.headers.get("cookie"))?.(),
  });
  return { origin, close: () => server.close() };
}
