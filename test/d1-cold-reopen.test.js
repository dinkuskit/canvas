import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Kysely } from "kysely";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { ContentRepository, MediaRepository, RevisionRepository } from "emdash";
import { canvas } from "../src/index.js";
import { projectBoard } from "../src/board/host.js";
import { renderOptions } from "./board/render.js";
import { projects } from "./board/projects.js";
import { store } from "./helpers/store.js";

// Bridge only the Workers environment import; all SQL runs on disposable workerd D1.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "cloudflare:workers"
      ? { shortCircuit: true, url: "data:text/javascript,export const env = {}" }
      : next(specifier, context);
  },
});
const { env } = await import("cloudflare:workers");
const { createDialect, createRequestScopedDb } = await import("@emdash-cms/cloudflare/db/d1");
hooks.deregister();

const sha256 = buffer => createHash("sha256").update(buffer).digest("hex");

function cookieJar() {
  const map = new Map();
  return {
    get: name => (map.has(name) ? { value: map.get(name) } : undefined),
    set: (name, value) => map.set(name, value),
    has: name => map.has(name),
  };
}

function openD1(persistDir) {
  return new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: ["DB"],
      cf: false,
    }),
    resourcePersistencePath: persistDir,
  });
}

function requestScoped({ cookies, isWrite = false, coalesce = false }) {
  const scoped = createRequestScopedDb({
    config: { binding: "DB", session: "primary-first", coalesce },
    isAuthenticated: true,
    isWrite,
    cookies,
    url: new URL("https://example.test"),
  });
  assert.ok(scoped, "Expected createRequestScopedDb to return a session-backed D1 client");
  return scoped;
}

const SVG_BYTES = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 320" width="400" height="320">
    <path fill="#f0c489" d="M0 0h400v320H0z"/><circle cx="275" cy="92" r="53" fill="#fff4cf"/>
    <path fill="#163336" d="M0 254l94-44 130 70 176-62v102H0"/>
  </svg>`,
  "utf8",
);
// Valid 1x1 PNG image.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const SVG_DATA_URL = `data:image/svg+xml;base64,${SVG_BYTES.toString("base64")}`;
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
const SVG_HASH = sha256(SVG_BYTES);
const PNG_HASH = sha256(PNG_BYTES);

const BLOCK_KEY = "starter-store-hero";
const ORIGIN = "https://example.test";

function makeReq(change, editor = "merchant") {
  return new Request(ORIGIN, {
    method: "POST",
    headers: { origin: ORIGIN, "Content-Type": "application/json", editor },
    body: JSON.stringify({ includePreviews: true, change }),
  });
}

test("D1 request-scoped sessions preserve project comparisons, option(), multi-section blocks, and uploaded media across cold restart", async t => {
  const persistDir = await mkdtemp(path.join(tmpdir(), "canvas-d1-reopen-"));
  t.after(() => rm(persistDir, { recursive: true, force: true }));

  const cookies = cookieJar();
  let pageId, liveRevisionId, user, projectId, resource, svgMediaId, pngMediaId, movedCard, expectedChoice;

  // Phase 1: warm D1 isolate seeds mixed sections + uploaded media and saves a comparison.
  {
    const mf1 = openD1(persistDir);
    try {
      env.DB = await mf1.getD1Database("DB");
      const rawDb = new Kysely({ dialect: createDialect({ binding: "DB" }) });
      const seeded = await store({ after() {} }, rawDb, {
        seed: "store",
        setup(home) {
          const hero = home.data.layout.find(b => b._key === BLOCK_KEY);
          Object.assign(hero, {
            image: { id: "pending", src: "/ridge.svg", alt: "Sunrise over the ridge" },
            facts: [],
            eyebrow: "Field goods",
            deck: "Day packs and layers for the trail ahead.",
            primary_label: "Shop packs",
            secondary_label: "Explore gear",
          });
        },
      });
      pageId = seeded.page.id;
      liveRevisionId = seeded.page.liveRevisionId;
      user = seeded.user;

      const scoped1 = requestScoped({ cookies, isWrite: true });
      const db1 = scoped1.db;
      const media = new MediaRepository(db1);
      const svgRow = await media.create({
        filename: "ridge.svg",
        mimeType: "image/svg+xml",
        size: SVG_BYTES.length,
        width: 400,
        height: 320,
        alt: "Sunrise over the ridge",
        storageKey: "uploads/ridge.svg",
        contentHash: SVG_HASH,
        status: "ready",
        authorId: user.id,
      });
      const pngRow = await media.create({
        filename: "swatch.png",
        mimeType: "image/png",
        size: PNG_BYTES.length,
        width: 1,
        height: 1,
        alt: "Canvas swatch",
        storageKey: "uploads/swatch.png",
        contentHash: PNG_HASH,
        status: "ready",
        authorId: user.id,
      });
      svgMediaId = svgRow.id;
      pngMediaId = pngRow.id;

      // Attach the uploaded SVG media ID to StoreHero in a new draft revision.
      const pages1 = new ContentRepository(db1);
      const revisions1 = new RevisionRepository(db1);
      const currentPage = await pages1.findById("pages", pageId);
      const currentRev = await revisions1.findById(currentPage.liveRevisionId);
      const nextData = structuredClone(currentRev.data);
      const heroBlock = nextData.layout.find(b => b._key === BLOCK_KEY);
      heroBlock.image = { id: svgMediaId, src: "/ridge.svg", alt: "Sunrise over the ridge" };
      nextData.layout.push(
        { _key: "product-specs", _type: "spec_table", _version: 1, heading: "Dimensions and care" },
        { _key: "shipping-notes", _type: "collapsible_section", _version: 1, heading: "Shipping details" },
        { _key: "featured-gear", _type: "query_card", _version: 1, heading: "Featured packs" },
      );
      const draftWithMedia = await revisions1.create({
        collection: "pages",
        entryId: pageId,
        data: nextData,
        authorId: user.id,
      });
      assert.ok(await pages1.stageDraftRevision("pages", pageId, draftWithMedia.id, currentPage));

      const makePort = (db, opts = {}) => canvas({
        db,
        storeId: "demo",
        entryId: pageId,
        blockKey: BLOCK_KEY,
        coEditing: false,
        actor: () => user,
        ...opts,
      });
      const view = await makePort(db1).open();
      resource = view.resource;
      const target = {
        design: resource,
        base: view.base,
        blockKey: BLOCK_KEY,
        blockType: view.blockType,
        blockVersion: view.blockVersion,
        field: "headline",
        before: view.headline,
      };
      const pair = {
        resource,
        block: BLOCK_KEY,
        base: view.base,
        options: [
          { id: "ridge", headline: "Find your trail", label: "Option A", by: "Mira", note: "internal", target },
          { id: "dawn", headline: "Out here early", label: "Option B", by: "Jon", target },
        ],
      };

      const previews = await renderOptions({ ...pair, layout: nextData.layout }, true);
      previews.ridge = previews.ridge.replace("/ridge.svg", SVG_DATA_URL);
      previews.dawn = previews.dawn.replace("/ridge.svg", PNG_DATA_URL);

      const ws1 = projects(db1, () => true, async ref => !!(await makePort(db1).open(ref)));
      projectId = await ws1.create("Cold reopen with media");
      const member = async (request, db) => {
        const id = request.headers.get("editor");
        const row = await db.selectFrom("users").select(["role", "disabled"]).where("id", "=", id).executeTakeFirst();
        return row && !row.disabled ? { id, storeId: "demo", role: row.role, name: id } : null;
      };
      const board1 = projectBoard({ origin: ORIGIN, db: db1, projectId, resource, workspace: () => ws1, member });
      assert.deepEqual(await board1.save(makeReq(), pair, previews), resource);

      const moved = await (await board1.handle(makeReq({ id: "ridge", version: null, x: 88, y: -24 }))).json();
      assert.equal(moved.conflict, false);
      movedCard = moved.cards.find(c => c.id === "ridge");
      assert.equal(movedCard.x, 88);
      assert.equal(movedCard.y, -24);

      expectedChoice = await board1.option(makeReq(), "ridge");
      assert.equal("note" in expectedChoice, false);
      assert.equal(expectedChoice.headline, "Find your trail");

      scoped1.commit();
      assert.ok(cookies.has("__em_d1_bookmark"), "Expected D1 session bookmark cookie after commit");
      await db1.destroy();
      await rawDb.destroy();
    } finally {
      await mf1.dispose();
    }
  }

  // Phase 2: cold restart into a fresh Miniflare isolate sharing only d1Persist + bookmark cookie.
  {
    const mf2 = openD1(persistDir);
    try {
      env.DB = await mf2.getD1Database("DB");
      const readScoped = requestScoped({ cookies, isWrite: false, coalesce: true });
      const dbRead = readScoped.db;
      t.after(() => dbRead.destroy());

      // Verify uploaded media rows and digests survive cold restart on a coalescing D1 session.
      const media2 = new MediaRepository(dbRead);
      const [svgAfter, pngAfter] = await Promise.all([
        media2.findById(svgMediaId),
        media2.findById(pngMediaId),
      ]);
      assert.equal(svgAfter?.contentHash, SVG_HASH);
      assert.equal(svgAfter?.mimeType, "image/svg+xml");
      assert.equal(pngAfter?.contentHash, PNG_HASH);
      assert.equal(pngAfter?.mimeType, "image/png");

      const makePort2 = (db, opts = {}) => canvas({
        db,
        storeId: "demo",
        entryId: pageId,
        blockKey: BLOCK_KEY,
        coEditing: false,
        actor: () => user,
        ...opts,
      });
      const ws2 = projects(dbRead, () => true, async ref => !!(await makePort2(dbRead).open(ref)));
      const member2 = async (request, db) => {
        const id = request.headers.get("editor");
        const row = await db.selectFrom("users").select(["role", "disabled"]).where("id", "=", id).executeTakeFirst();
        return row && !row.disabled ? { id, storeId: "demo", role: row.role, name: id } : null;
      };
      const coldBoard = projectBoard({ origin: ORIGIN, db: dbRead, projectId, resource, workspace: () => ws2, member: member2 });

      const reopened = await (await coldBoard.handle(makeReq())).json();
      assert.equal(reopened.cards.length, 2);
      const ridgeCard = reopened.cards.find(c => c.id === "ridge");
      const dawnCard = reopened.cards.find(c => c.id === "dawn");
      assert.equal(ridgeCard.x, 88);
      assert.equal(ridgeCard.y, -24);
      assert.equal(ridgeCard.version, movedCard.version);
      assert.ok(ridgeCard.preview.includes("img-src data:"));
      assert.ok(ridgeCard.preview.includes(SVG_DATA_URL));
      assert.ok(dawnCard.preview.includes(PNG_DATA_URL));
      assert.equal(ridgeCard.note, undefined);

      // Re-resolve option() cleanly after cold restart and enforce live account revocation.
      assert.deepEqual(await coldBoard.option(makeReq(), "ridge"), expectedChoice);
      assert.equal(await coldBoard.option(makeReq(), "missing"), null);
      assert.equal(await coldBoard.option(makeReq(), "__proto__"), null);

      const writeScoped = requestScoped({ cookies, isWrite: true, coalesce: true });
      const dbWrite = writeScoped.db;
      t.after(() => dbWrite.destroy());

      await dbWrite.updateTable("users").set({ disabled: 1 }).where("id", "=", "merchant").execute();
      assert.equal((await coldBoard.handle(makeReq())).status, 403);
      await assert.rejects(coldBoard.option(makeReq(), "ridge"), /Access denied/);
      await dbWrite.updateTable("users").set({ disabled: 0 }).where("id", "=", "merchant").execute();

      // Preview and save the cold-reopened option on a coalescing request-scoped D1 session.
      const wsWrite = projects(dbWrite, () => true, async ref => !!(await makePort2(dbWrite).open(ref)));
      const writeBoard = projectBoard({ origin: ORIGIN, db: dbWrite, projectId, resource, workspace: () => wsWrite, member: member2 });
      const editor = makePort2(dbWrite, { resolveOption: id => writeBoard.option(makeReq(), id) });
      const currentView = await editor.open();
      const review = await editor.reviewOption(currentView.base, "ridge");
      const saved = await editor.save(review);
      assert.deepEqual(await editor.outcome(review.id), saved);

      // Keyed sections, uploaded media reference, and live revision remain intact.
      const savedRev = await new RevisionRepository(dbWrite).findById(saved.revision);
      const savedHero = savedRev.data.layout.find(b => b._key === BLOCK_KEY);
      assert.equal(savedHero.headline, "Find your trail");
      assert.equal(savedHero.image.id, svgMediaId);
      assert.equal(
        savedRev.data.layout.find(b => b._key === "product-specs").heading,
        "Dimensions and care",
      );
      assert.equal(
        savedRev.data.layout.find(b => b._key === "shipping-notes").heading,
        "Shipping details",
      );
      assert.equal(
        savedRev.data.layout.find(b => b._key === "featured-gear").heading,
        "Featured packs",
      );
      const finalPage = await new ContentRepository(dbWrite).findById("pages", pageId);
      assert.equal(finalPage.liveRevisionId, liveRevisionId);

      writeScoped.commit();
      readScoped.commit();
    } finally {
      await mf2.dispose();
    }
  }
});
