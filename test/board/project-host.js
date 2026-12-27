// Loopback only. Both synthetic editors can edit this one test project.
// A second process receives only the database location, never the inputs.
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Kysely } from "kysely";
import { createDialect } from "emdash/db/sqlite";
import { ContentRepository, RevisionRepository } from "emdash";
import { canvas } from "../../src/index.js";
import { projectBoard } from "../../src/board/host.js";
import { store } from "../helpers/store.js";
import { projects } from "./projects.js";

const [, , file, mode] = process.argv;
const db = new Kysely({ dialect: createDialect({ url: "file:" + file }) });
const blockKey = "starter-store-hero";
const initial = mode === "start";
function setup(home) {
  const hero = home.data.layout.find(b => b._key === blockKey);
  Object.assign(hero, { image: { id: "sunrise", src: "/ridge.svg", alt: "Sunrise over the ridge" }, facts: [],
    eyebrow: "Northline  /  Field goods", deck: "Day packs and layers for the trail ahead.",
    primary_label: "Shop packs", secondary_label: "Explore gear" });
}
if (initial) await store({ after() {} }, db, { seed: "store", setup });
const pages = new ContentRepository(db);
const home = await pages.findBySlug("pages", "home");
const editors = new Map([["fixture=mira", "merchant"], ["fixture=jon", "other-editor"]]);
async function member(request) {
  const id = editors.get(request.headers.get("cookie"));
  if (!id) return null;
  const user = await db.selectFrom("users").select(["role", "disabled"]).where("id", "=", id).executeTakeFirst();
  return user && !user.disabled && { storeId: "demo", id, role: user.role, name: id === "merchant" ? "Mira" : "Jon" };
}
function editor(request) {
  return canvas({ db, blockKey, storeId: "demo", entryId: home.id, actor: () => member(request), coEditing: false });
}
function workspace(request) {
  return projects(db, async () => !!await member(request), async ref => !!await editor(request).open(ref));
}

async function prepare() {
  const { renderOptions } = await import("./render.js");
  const mira = new Request("https://example.test", { headers: { cookie: "fixture=mira" } });
  const port = editor(mira);
  const design = await port.save(await port.review((await port.open()).base, "A field guide to the outdoors"));
  const { base, headline: before, blockType, blockVersion } = await port.open(design);
  const target = { design, blockKey, blockType, blockVersion, base, before, field: "headline" };
  const pair = { resource: design, block: blockKey, base, options: [
    { id: "ridge", headline: "Find your trail", label: "Option A", by: "Mira", target },
    { id: "dawn", headline: "Out here early", label: "Option B", by: "Jon", target },
  ] };
  const { layout } = (await new RevisionRepository(db).findById(design.revision)).data;
  // A synthetic illustration available only during the initial render.
  const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 320" width="400" height="320">
    <path fill="#f0c489" d="M0 0h400v320H0z"/><circle cx="275" cy="92" r="53" fill="#fff4cf"/>
    <path fill="#bc613d" d="M0 210L132 52l120 128 80-63 68 79v124H0"/>
    <path fill="#305d54" d="M0 124l90 67 46-22 100 51 164-82v182H0"/>
    <path fill="#163336" d="M0 254l94-44 130 70 176-62v102H0"/>
  </svg>`;
  const previews = await renderOptions({ ...pair, layout }, true);
  for (const id of Object.keys(previews)) {
    previews[id] = previews[id].replace("/ridge.svg", "data:image/svg+xml;base64," + Buffer.from(art).toString("base64"));
  }
  await workspace(mira).create("Northline · Spring collection");
  return { pair, previews };
}

const source = initial && await prepare();
const text = path => readFile(path, "utf8");
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{margin:0}${await text("runs/workspace/src/projects.css")}${await text("src/board/view.css")}</style>
  <div data-workspace></div><div id="canvas"></div>
  <script type="module">
    ${await text("runs/workspace/src/projects.js")}
    ${await text("src/board/view.js")}
    const picker = document.querySelector("[data-workspace]");
    const call = async (op, ...params) => {
      const result = await fetch("/" + op, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params) });
      if (!result.ok) throw new Error("Project unavailable");
      return result.json();
    };
    let path;
    picker.addEventListener("resource-open", () => {
      picker.hidden = true;
      mountBoard(document.querySelector("#canvas"), connectBoard(path));
    });
    await mountProjects(picker, {
      list: () => call("list"), add: id => call("add", id),
      async open(id, ref) {
        const result = await call("open", id, ref);
        path = "/board/" + id;
        return result;
      },
      create: name => call("create", name), remove: (...args) => call("remove", ...args)
    }, ${JSON.stringify(source && source.pair.resource)});
  </script>`;

const boards = new Map();
function board(id, resource) {
  if (!boards.has(id)) boards.set(id, projectBoard({ db, member, workspace, projectId: id, resource, origin }));
  return boards.get(id);
}
const server = createServer(async (req, res) => {
  if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  res.setHeader("Cache-Control", "private, no-store");
  if (req.url === "/mira" || req.url === "/jon") {
    res.setHeader("Set-Cookie", "fixture=" + req.url.slice(1) + "; SameSite=Strict; HttpOnly; Path=/");
    return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  }
  if (req.method !== "POST" || req.headers.origin !== origin ||
      req.headers["content-type"] !== "application/json") return res.writeHead(403).end();
  const request = new Request(origin + req.url, { method: "POST", headers: req.headers, body: req, duplex: "half" });
  try {
    if (req.url.startsWith("/board/")) {
      const result = await boards.get(req.url.slice(7)).handle(request);
      return res.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
    }
    const ws = workspace(request);
    const [id, ref] = await request.json();
    const actions = {
      "/list": ws.list, "/create": () => ws.create(id), "/remove": () => ws.remove(id, ref),
      async "/open"() {
        const design = await ws.open(id, ref);
        board(id, design);
        return design;
      },
      "/add": () => board(id, source.pair.resource).save(request, source.pair, source.previews),
    };
    const result = await actions[req.url]();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result ?? null));
  } catch {
    res.writeHead(403).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const [project] = await workspace(new Request(origin, { headers: { cookie: "fixture=jon" } })).list();
const resource = initial ? source.pair.resource : project.resources[0];
process.send({ origin, live: home.liveRevisionId, revision: resource.revision });
process.on("message", async () => {
  server.close();
  server.closeAllConnections();
  await db.destroy();
  process.disconnect();
});
