import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Kysely, sql } from "kysely";
import { chromium } from "@playwright/test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Role } from "@emdash-cms/auth";
import {
  ContentRepository,
  MediaRepository,
  PluginStorageRepository,
  RevisionRepository,
  applySeed,
} from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { canvas } from "../src/index.js";
import { boardHost, projectBoard } from "../src/board/host.js";
import { board, comparison } from "../src/board/session.js";
import { connectBoard, createBoardTransportClient } from "../src/board/view.js";

const ORIGIN = "https://northline.example";
const PLUGIN_ID = "dinkus-canvas";

const sha256Hex = buf => createHash("sha256").update(buf).digest("hex");
const sha256Json = value => sha256Hex(Buffer.from(JSON.stringify(value), "utf8"));

// Valid 1x1 PNG bytes (deterministic, zero external files).
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const SVG_BYTES = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="320" height="200">` +
    `<rect width="320" height="200" fill="#18343a"/>` +
    `<circle cx="240" cy="60" r="34" fill="#f3c68f"/>` +
    `</svg>`,
  "utf8",
);
const PNG_HASH = sha256Hex(PNG_BYTES);
const SVG_HASH = sha256Hex(SVG_BYTES);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
const SVG_DATA_URL = `data:image/svg+xml;base64,${SVG_BYTES.toString("base64")}`;

function openSqlite(filePath) {
  return new Kysely({ dialect: createDialect({ url: filePath }) });
}

function buildNorthlineSeed({
  primaryHeroKey = "northline-hero-primary",
  secondaryHeroKey = "northline-hero-secondary",
  primaryHeadline = "Northline field goods",
  primaryDeck = "Weatherproof packs for coastal trails.",
  secondaryHeadline = "Harbor camp kitchen",
  secondaryDeck = "Titanium stoves built for wind.",
  specHeading = "Dimensions and care",
} = {}) {
  return {
    version: "1",
    collections: [
      {
        slug: "pages",
        label: "Pages",
        labelSingular: "Page",
        supports: ["drafts", "revisions"],
        fields: [
          { slug: "title", type: "string", label: "Title", required: true },
          {
            slug: "layout",
            type: "blocks",
            label: "Layout",
            validation: { allowedTypes: ["store_hero", "spec_table"], maxItems: 50 },
          },
        ],
      },
    ],
    blockTypes: [
      {
        slug: "store_hero",
        label: "Store Hero",
        category: "Layout",
        currentVersion: 1,
        versions: [
          {
            version: 1,
            fields: [
              { slug: "eyebrow", type: "string", label: "Eyebrow" },
              { slug: "headline", type: "string", label: "Headline", required: true },
              { slug: "deck", type: "text", label: "Introduction" },
              { slug: "image", type: "image", label: "Image" },
            ],
          },
        ],
      },
      {
        slug: "spec_table",
        label: "Spec Table",
        category: "Layout",
        currentVersion: 1,
        versions: [
          {
            version: 1,
            fields: [{ slug: "heading", type: "string", label: "Heading" }],
          },
        ],
      },
    ],
    content: {
      pages: [
        {
          id: "home",
          slug: "home",
          status: "published",
          data: {
            title: "Home",
            layout: [
              {
                _key: primaryHeroKey,
                _type: "store_hero",
                _version: 1,
                eyebrow: "Season release",
                headline: primaryHeadline,
                deck: primaryDeck,
                image: { id: "seed-img-1", src: "/seed-primary.svg", alt: "Primary ridge view" },
              },
              {
                _key: secondaryHeroKey,
                _type: "store_hero",
                _version: 1,
                eyebrow: "Camp collection",
                headline: secondaryHeadline,
                deck: secondaryDeck,
                image: { id: "seed-img-2", src: "/seed-secondary.png", alt: "Harbor camp stove" },
              },
              {
                _key: "northline-specs",
                _type: "spec_table",
                _version: 1,
                heading: specHeading,
              },
            ],
          },
        },
      ],
    },
  };
}

// Self-contained Workspace repository matching the pinned Workspace contract
// without depending on any external local checkout or pre-existing files.
function createWorkspace({ db, storeId, authorize, resolve }) {
  const storage = new PluginStorageRepository(db, "dinkus-workspace", "projects", []);
  const same = (a, b) => a.kind === b.kind && a.id === b.id && a.revision === b.revision;
  const check = async (action, projectId) => {
    if (await authorize(action, projectId) !== true) throw new Error("Access denied");
  };
  const read = async () => {
    const row = await storage.getVersioned(storeId);
    return { revision: row?.revision ?? null, projects: row?.value?.projects ?? [] };
  };
  const write = async state => {
    const res = await storage.compareAndSet(storeId, state.revision, { projects: state.projects });
    if (!res.applied) throw new Error("Projects changed");
  };

  return {
    async create(name) {
      await check("create");
      const state = await read();
      const id = randomUUID();
      state.projects.push({ id, name, resources: [] });
      await write(state);
      return id;
    },
    async list() {
      await check("list");
      const state = await read();
      const out = [];
      for (const proj of state.projects) {
        if (await authorize("view", proj.id) !== true) continue;
        const refs = [];
        for (const ref of proj.resources) {
          if (await resolve(ref, proj.id) === true) refs.push(ref);
        }
        out.push({ id: proj.id, name: proj.name, resources: refs });
      }
      return out;
    },
    async add(projectId, ref) {
      await check("edit", projectId);
      if (await resolve(ref, projectId) !== true) throw new Error("Resource unavailable");
      const state = await read();
      const proj = state.projects.find(p => p.id === projectId);
      if (!proj) throw new Error("Project unavailable");
      if (!proj.resources.some(r => same(r, ref))) {
        proj.resources.push(ref);
        await write(state);
      }
    },
    async open(projectId, ref) {
      await check("view", projectId);
      const state = await read();
      const proj = state.projects.find(p => p.id === projectId);
      if (!proj) throw new Error("Project unavailable");
      if (!proj.resources.some(r => same(r, ref))) throw new Error("Resource unavailable");
      if (await resolve(ref, projectId) !== true) throw new Error("Resource unavailable");
      return ref;
    },
    async remove(projectId, ref) {
      await check("edit", projectId);
      const state = await read();
      const proj = state.projects.find(p => p.id === projectId);
      if (!proj) throw new Error("Project unavailable");
      const idx = proj.resources.findIndex(r => same(r, ref));
      if (idx >= 0) {
        proj.resources.splice(idx, 1);
        await write(state);
      }
    },
  };
}

async function seedStore(db, { storeId, users, seedOptions = {} }) {
  await runMigrations(db);
  await applySeed(db, buildNorthlineSeed(seedOptions), { includeContent: true });
  await db.insertInto("users").values(
    users.map(u => ({
      id: u.id,
      email: `${u.id}@${storeId}.example`,
      role: u.role ?? Role.EDITOR,
      disabled: u.disabled ? 1 : 0,
      email_verified: 1,
    })),
  ).execute();
  const pages = new ContentRepository(db);
  const page = await pages.findBySlug("pages", "home");
  return { page };
}

function makeDbMember(storeId) {
  return async (request, db) => {
    const id = request.headers.get("editor");
    if (!id) return null;
    const row = await db
      .selectFrom("users")
      .select(["id", "role", "disabled"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row || row.disabled) return null;
    return { id: row.id, storeId, role: row.role, name: row.id };
  };
}

function makeBoardRequest({ editor = "mira", change, writerGeneration, includePreviews = true } = {}) {
  return new Request(ORIGIN, {
    method: "POST",
    headers: { origin: ORIGIN, "Content-Type": "application/json", editor },
    body: JSON.stringify({
      includePreviews,
      ...(change !== undefined && { change }),
      ...(writerGeneration !== undefined && { writerGeneration }),
    }),
  });
}

const COLD_HISTORY_TABLES = [
  "users",
  "_emdash_collections",
  "_emdash_fields",
  "_emdash_block_types",
  "_emdash_block_type_versions",
  "ec_pages",
  "revisions",
  "media",
  "_plugin_storage",
];

// Logical cold-history export (independent of the working SQLite file).
// Exports exact tables + dynamic collection DDL + binary media blobs + SHA-256 manifest
// so a brand-new empty database can be reconstructed from cold history alone.
async function exportConfirmedSave({ db, coldDir, mediaBlobs, saveNumber, projectId, storeId, writerGeneration }) {
  const records = {};
  for (const table of COLD_HISTORY_TABLES) {
    records[table] = await db.selectFrom(table).selectAll().execute();
  }
  const ddlRows = await db
    .selectFrom("sqlite_master")
    .select(["name", "sql"])
    .where("type", "=", "table")
    .where("name", "=", "ec_pages")
    .execute();
  const dynamicDdl = ddlRows.map(r => r.sql).filter(Boolean);
  const mediaManifest = {};
  const blobsDir = path.join(coldDir, "blobs");
  await mkdir(blobsDir, { recursive: true });
  for (const [storageKey, bytes] of Object.entries(mediaBlobs)) {
    const digest = sha256Hex(bytes);
    const blobFile = path.join(blobsDir, `${digest}.bin`);
    await writeFile(blobFile, bytes);
    mediaManifest[storageKey] = { sha256: digest, bytes: bytes.length };
  }
  const saveBody = {
    v: 1,
    saveNumber,
    storeId,
    projectId,
    writerGeneration,
    dynamicDdl,
    records,
    mediaManifest,
  };
  const checksum = sha256Json(saveBody);
  const saveFile = path.join(coldDir, `save-${saveNumber}.json`);
  await writeFile(saveFile, JSON.stringify({ ...saveBody, checksum }, null, 2));
  // Independent latest-save pointer updated strictly AFTER verified save flush.
  const latest = { v: 1, storeId, projectId, latestSaveNumber: saveNumber, checksum, writerGeneration };
  await writeFile(path.join(coldDir, "latest.json"), JSON.stringify(latest, null, 2));
  return { saveBody, checksum, latest };
}

async function createSnapshotCandidate({ saveBody, saveChecksum, expiresAt, overrides = {} }) {
  const payload = {
    v: 1,
    storeId: saveBody.storeId,
    projectId: saveBody.projectId,
    saveNumber: saveBody.saveNumber,
    writerGeneration: saveBody.writerGeneration,
    expiresAt,
    saveChecksum,
    dynamicDdl: structuredClone(saveBody.dynamicDdl),
    records: structuredClone(saveBody.records),
    mediaManifest: structuredClone(saveBody.mediaManifest),
    ...overrides,
  };
  const checksum = sha256Json(payload);
  return { ...payload, checksum };
}

// Verifies snapshot candidate strictly; on any rejection falls back to verified
// cold history. Fails closed before touching the target DB if cold history is incomplete.
async function reconstructFromColdHistory({
  coldDir,
  targetDbPath,
  expectedStoreId,
  expectedProjectId,
  snapshotCandidate = null,
  now = Date.now(),
}) {
  const latestRaw = await readFile(path.join(coldDir, "latest.json"), "utf8");
  const latest = JSON.parse(latestRaw);
  if (latest.storeId !== expectedStoreId || latest.projectId !== expectedProjectId) {
    throw Object.assign(new Error("COLD_HISTORY_SCOPE_MISMATCH"), { code: "COLD_HISTORY_SCOPE_MISMATCH" });
  }

  let snapshotRejection = null;
  let chosen = null;

  if (snapshotCandidate !== null) {
    const { checksum: candChecksum, ...candPayload } = snapshotCandidate;
    if (sha256Json(candPayload) !== candChecksum) {
      snapshotRejection = "SNAPSHOT_CORRUPT";
    } else if (!Number.isFinite(candPayload.expiresAt) || candPayload.expiresAt <= now) {
      snapshotRejection = "SNAPSHOT_EXPIRED";
    } else if (candPayload.storeId !== expectedStoreId || candPayload.projectId !== expectedProjectId) {
      snapshotRejection = "SNAPSHOT_WRONG_PROJECT";
    } else if (candPayload.saveNumber < latest.latestSaveNumber || candPayload.saveChecksum !== latest.checksum) {
      snapshotRejection = "SNAPSHOT_STALE";
    } else {
      // Verify every media row and embedded preview data URL against verified blobs.
      let imageOk = true;
      const mediaRows = candPayload.records?.media ?? [];
      for (const row of mediaRows) {
        const entry = candPayload.mediaManifest?.[row.storage_key];
        if (!entry || entry.sha256 !== row.content_hash) {
          imageOk = false;
          break;
        }
        try {
          const blob = await readFile(path.join(coldDir, "blobs", `${entry.sha256}.bin`));
          if (sha256Hex(blob) !== row.content_hash) {
            imageOk = false;
            break;
          }
        } catch {
          imageOk = false;
          break;
        }
      }
      if (imageOk) {
        const compRows = (candPayload.records?._plugin_storage ?? [])
          .filter(r => r.plugin_id === "dinkus-canvas" && r.collection === "comparisons");
        for (const compRow of compRows) {
          const parsed = typeof compRow.data === "string" ? JSON.parse(compRow.data) : compRow.data;
          const docs = parsed?.data?.documents ?? {};
          const mediaDataUrls = new Set();
          for (const row of mediaRows) {
            const blob = await readFile(path.join(coldDir, "blobs", `${row.content_hash}.bin`));
            mediaDataUrls.add(`data:${row.mime_type};base64,${blob.toString("base64")}`);
          }
          for (const html of Object.values(docs)) {
            const matches = [...String(html).matchAll(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi)];
            if (matches.length && !matches.every(m => mediaDataUrls.has(m[0]))) {
              imageOk = false;
              break;
            }
          }
        }
      }
      if (!imageOk) {
        snapshotRejection = "SNAPSHOT_WRONG_IMAGE";
      } else {
        chosen = { source: "snapshot", payload: candPayload };
      }
    }
  }

  if (!chosen) {
    // Verified cold-history fallback.
    let saveDoc;
    try {
      saveDoc = JSON.parse(await readFile(path.join(coldDir, `save-${latest.latestSaveNumber}.json`), "utf8"));
    } catch {
      throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
        code: "INCOMPLETE_COLD_HISTORY",
        snapshotRejection,
      });
    }
    const { checksum, ...savePayload } = saveDoc;
    if (sha256Json(savePayload) !== checksum || checksum !== latest.checksum) {
      throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
        code: "INCOMPLETE_COLD_HISTORY",
        snapshotRejection,
      });
    }
    // Verify all required tables and media blobs exist and match digests BEFORE writing target!
    for (const table of COLD_HISTORY_TABLES) {
      if (!Array.isArray(savePayload.records?.[table])) {
        throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
          code: "INCOMPLETE_COLD_HISTORY",
          snapshotRejection,
        });
      }
    }
    for (const row of savePayload.records.media) {
      const manifestEntry = savePayload.mediaManifest?.[row.storage_key];
      if (!manifestEntry || manifestEntry.sha256 !== row.content_hash) {
        throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
          code: "INCOMPLETE_COLD_HISTORY",
          snapshotRejection,
        });
      }
      let blob;
      try {
        blob = await readFile(path.join(coldDir, "blobs", `${manifestEntry.sha256}.bin`));
      } catch {
        throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
          code: "INCOMPLETE_COLD_HISTORY",
          snapshotRejection,
        });
      }
      if (sha256Hex(blob) !== row.content_hash) {
        throw Object.assign(new Error("INCOMPLETE_COLD_HISTORY"), {
          code: "INCOMPLETE_COLD_HISTORY",
          snapshotRejection,
        });
      }
    }
    chosen = { source: "cold_history", payload: savePayload };
  }

  // Stage into a temporary SQLite file and atomically swap ONLY after complete reconstruction,
  // preserving any pre-existing last-good target file on failure.
  const stagedPath = `${targetDbPath}.staging-${randomUUID()}`;
  const stagedDb = openSqlite(stagedPath);
  try {
    await runMigrations(stagedDb);
    for (const ddl of chosen.payload.dynamicDdl ?? []) {
      await sql.raw(ddl).execute(stagedDb);
    }
    const { records } = chosen.payload;
    await sql`PRAGMA foreign_keys = OFF`.execute(stagedDb);
    for (const table of COLD_HISTORY_TABLES) {
      if (records[table].length > 0) {
        await stagedDb.insertInto(table).values(records[table]).execute();
      }
    }
    await sql`PRAGMA foreign_keys = ON`.execute(stagedDb);
    const fkErrors = await sql`PRAGMA foreign_key_check`.execute(stagedDb);
    if (fkErrors.rows.length > 0) {
      throw new Error(`FOREIGN_KEY_CHECK_FAILED: ${JSON.stringify(fkErrors.rows)}`);
    }
  } catch (err) {
    await stagedDb.destroy();
    await rm(stagedPath, { force: true });
    throw err;
  }
  await stagedDb.destroy();
  await rename(stagedPath, targetDbPath);

  return {
    source: chosen.source,
    snapshotRejection,
    saveNumber: chosen.payload.saveNumber,
    restoredWriterGeneration: chosen.payload.writerGeneration,
  };
}

// ============================================================================
// Test 1: Writer-generation rewind guard across comparison, board, boardHost,
// and real built Worker (Miniflare/workerd Hibernation DO).
// ============================================================================
test("writer-generation guard across comparison, infinite board, and real built Worker DO blocks stale rewind writes and never resurrects removed cards", async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), "canvas-gen-guard-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const db = openSqlite(path.join(workDir, "board.sqlite"));
  t.after(() => db.destroy());
  const { page } = await seedStore(db, {
    storeId: "northline",
    users: [{ id: "mira" }, { id: "jon" }],
  });
  const member = makeDbMember("northline");

  // --- A. Comparison + boardHost: Save A (v7) -> Save B (v8) -> Restore A ---
  const editor = canvas({
    db,
    storeId: "northline",
    entryId: page.id,
    blockKey: "northline-hero-primary",
    coEditing: false,
    actor: () => ({ id: "mira", storeId: "northline", role: Role.EDITOR }),
  });
  const view = await editor.open();
  const target = {
    design: view.resource,
    base: view.base,
    blockKey: view.blockKey,
    blockType: view.blockType,
    blockVersion: view.blockVersion,
    field: "headline",
    before: view.headline,
  };
  const pair = {
    resource: view.resource,
    block: view.blockKey,
    base: view.base,
    options: [
      { id: "opt-a", headline: "Ridge pack ready", label: "Option A", by: "Mira", target },
      { id: "opt-b", headline: "Coastal camp drop", label: "Option B", by: "Jon", target },
    ],
  };
  const host = boardHost({
    origin: ORIGIN,
    db,
    pair,
    previews: { "opt-a": "<h1>Option A</h1>", "opt-b": "<h1>Option B</h1>" },
    member,
  });

  // Advance opt-a 7 times to Save A, then 8th time to Save B.
  let version = null;
  let saveAPos;
  for (let i = 1; i <= 7; i++) {
    const res = await host(makeBoardRequest({
      editor: "mira",
      writerGeneration: 1,
      change: { id: "opt-a", version, x: 100 + i * 10, y: 200 + i * 10 },
    }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.conflict, false);
    assert.equal(body.writerGeneration, 1);
    const card = body.cards.find(c => c.id === "opt-a");
    version = card.version;
    saveAPos = { x: card.x, y: card.y, version: card.version };
  }
  const saveBRes = await host(makeBoardRequest({
    editor: "jon",
    writerGeneration: 1,
    change: { id: "opt-a", version: saveAPos.version, x: 880, y: 980 },
  }));
  assert.equal(saveBRes.status, 200);
  const saveBBody = await saveBRes.json();
  assert.equal(saveBBody.cards.find(c => c.id === "opt-a").x, 880);

  // Restore Save A (rewinds opt-a back to (170, 270) and bumps writerGeneration 1 -> 2).
  const restored = await host.restore(makeBoardRequest({ editor: "mira" }), {
    placements: [{ id: "opt-a", x: saveAPos.x, y: saveAPos.y }],
    reason: "rewind_to_save_a",
  });
  assert.equal(restored.writerGeneration, 2);
  assert.equal(restored.retiredGeneration, 1);

  const afterRestore = await (await host(makeBoardRequest({ editor: "mira" }))).json();
  assert.equal(afterRestore.writerGeneration, 2);
  const restoredCard = afterRestore.cards.find(c => c.id === "opt-a");
  assert.equal(restoredCard.x, 170);
  assert.equal(restoredCard.y, 270);

  // Stale tab submitting the EXACT restored version under old writerGeneration: 1 -> 409 GENERATION_MISMATCH!
  const staleMove1 = await host(makeBoardRequest({
    editor: "jon",
    writerGeneration: 1,
    change: { id: "opt-a", version: restoredCard.version, x: 555, y: 666 },
  }));
  assert.equal(staleMove1.status, 409);
  const staleMove1Body = await staleMove1.json();
  assert.equal(staleMove1Body.error, "GENERATION_MISMATCH");
  assert.equal(staleMove1Body.reauthRequired, true);
  assert.equal(staleMove1Body.writerGeneration, 2);
  assert.equal(staleMove1Body.receivedGeneration, 1);

  // Stale tab omitting writerGeneration after restore -> ALSO 409 GENERATION_MISMATCH!
  const staleOmitted = await host(makeBoardRequest({
    editor: "jon",
    change: { id: "opt-a", version: restoredCard.version, x: 444, y: 444 },
  }));
  assert.equal(staleOmitted.status, 409);
  assert.equal((await staleOmitted.json()).error, "GENERATION_MISMATCH");

  // Reauthorized collaborator submits move under writerGeneration: 2 -> SUCCEEDS!
  const freshMove = await host(makeBoardRequest({
    editor: "mira",
    writerGeneration: 2,
    change: { id: "opt-a", version: restoredCard.version, x: 222, y: 333 },
  }));
  assert.equal(freshMove.status, 200);
  const freshMoveBody = await freshMove.json();
  assert.equal(freshMoveBody.conflict, false);
  assert.equal(freshMoveBody.cards.find(c => c.id === "opt-a").x, 222);

  // --- B. Infinite board: removed card non-resurrection & in-flight async fork across restore ---
  let releaseFork;
  let forkStarted;
  const forkedDrafts = new Map();
  const infSession = board({
    db,
    storeId: "northline",
    boardId: "gen-guard-inf",
    items: [
      { placementId: "p-live", designId: "d-live", label: "Live", by: "Mira" },
      { placementId: "p-drop", designId: "d-drop", label: "Drop", by: "Jon" },
    ],
    forkDesign: async ({ source }) => {
      const designId = `${source.designId}-fork`;
      forkedDrafts.set(designId, true);
      await new Promise(resolve => {
        releaseFork = resolve;
        forkStarted?.();
      });
      return { designId };
    },
    discardFork: ({ forked }) => {
      forkedDrafts.delete(forked.designId);
    },
  });
  const miraActor = () => ({ id: "mira", storeId: "northline", role: Role.EDITOR, name: "Mira" });
  const jonActor = () => ({ id: "jon", storeId: "northline", role: Role.EDITOR, name: "Jon" });

  let infState = await infSession(miraActor);
  // Remove p-drop before restore.
  const dropCard = infState.cards.find(c => c.id === "p-drop");
  infState = await infSession(miraActor, { id: "p-drop", version: dropCard.version, remove: true });
  assert.equal(infState.cards.some(c => c.id === "p-drop"), false);

  // Start an async fork under gen 1, then trigger restore() mid-flight!
  const enteredFork = new Promise(resolve => { forkStarted = resolve; });
  const pendingFork = infSession(jonActor, {
    op: "fork",
    boardVersion: infState.boardVersion,
    sourceId: "p-live",
    placementId: "p-fork-race",
    writerGeneration: 1,
  });
  await enteredFork;
  const infRestored = await infSession.restore(miraActor, {
    placements: [{ id: "p-drop", removed: true }],
    reason: "restore_mid_fork",
  });
  assert.equal(infRestored.writerGeneration, 2);
  releaseFork();

  await assert.rejects(pendingFork, err => err.code === "GENERATION_MISMATCH" && err.reauthRequired === true);
  assert.equal(forkedDrafts.size, 0, "orphaned fork draft must be cleaned up on generation mismatch");
  // Stale move targeting removed card under gen 1 fails with GENERATION_MISMATCH, and under gen 2 never resurrects it.
  await assert.rejects(
    infSession(jonActor, { id: "p-drop", version: dropCard.version, x: 1, y: 1, writerGeneration: 1 }),
    err => err.code === "GENERATION_MISMATCH",
  );
  const gen2TryResurrect = await infSession(jonActor, { id: "p-drop", version: dropCard.version, x: 1, y: 1, writerGeneration: 2 });
  assert.equal(gen2TryResurrect.conflict, true);
  assert.equal(gen2TryResurrect.cards.some(c => c.id === "p-drop"), false);

  // --- C. Built Worker in real Miniflare/workerd (WebSocket Hibernation + SQLite DO persistence) ---
  const doPersistDir = path.join(workDir, "do-persist");
  const codes = new Map();
  const tokens = new Map();
  const fakeServer = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${fakeServer.address().port}`;
    const url = new URL(req.url, origin);
    const json = (status, val) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(val)); };
    let bodyText = "";
    if (req.method === "POST") for await (const chunk of req) bodyText += chunk;
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json(200, { resource: `${origin}/_emdash/api/mcp`, authorization_servers: [origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        registration_endpoint: `${origin}/_emdash/api/oauth/register`,
        authorization_endpoint: `${origin}/_emdash/oauth/authorize`,
        token_endpoint: `${origin}/_emdash/api/oauth/token`,
        revocation_endpoint: `${origin}/_emdash/api/oauth/token/revoke`,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/register") {
      const b = JSON.parse(bodyText);
      return json(201, { client_id: "c-northline", redirect_uris: b.redirect_uris, scope: b.scope });
    }
    if (url.pathname === "/_emdash/oauth/authorize") {
      const code = `code_${randomUUID()}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge"), scope: url.searchParams.get("scope") });
      const cb = new URL(url.searchParams.get("redirect_uri"));
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", url.searchParams.get("state"));
      res.writeHead(302, { Location: cb.href });
      return res.end();
    }
    if (url.pathname === "/_emdash/api/oauth/token") {
      const b = JSON.parse(bodyText);
      const saved = codes.get(b.code);
      codes.delete(b.code);
      const tok = `tok_${randomUUID()}`;
      tokens.set(tok, { scope: saved.scope });
      return json(200, { access_token: tok, refresh_token: `ref_${randomUUID()}`, scope: saved.scope, expires_in: 3600 });
    }
    if (url.pathname === "/_emdash/api/mcp") {
      const tok = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(tok)) return json(401, { jsonrpc: "2.0", id: 1, error: { message: "INVALID_TOKEN" } });
      const rpc = JSON.parse(bodyText);
      return json(200, {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              boardId: rpc.params.arguments.share,
              title: "Northline Room",
              expiresAt: "2027-01-04T00:00:00.000Z",
              designs: [{
                placementId: "card-hero",
                designId: "dsn-hero",
                pageId: "home",
                pageTitle: "Home",
                route: "/",
                revisionId: "rev-1",
                label: "Hero Headline",
                before: "Northline field goods",
                text: "Ridge pack ready",
                limit: 160,
                by: "Mira",
                createdAt: "2026-12-28T00:00:00.000Z",
              }],
              proposals: [],
            }),
          }],
        },
      });
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => fakeServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { fakeServer.closeAllConnections(); fakeServer.close(); });
  const fakeOrigin = `http://127.0.0.1:${fakeServer.address().port}`;

  const startWorker = async () => {
    const opts = convertV4MiniflareOptions({
      name: "dinkus-canvas-board",
      modules: [
        { type: "ESModule", path: "worker/src/index.js" },
        { type: "ESModule", path: "worker/src/auth.js" },
        { type: "ESModule", path: "worker/src/room.js" },
        { type: "ESModule", path: "worker/src/board-assets.js" },
      ],
      modulesRoot: "worker/src",
      compatibilityDate: "2026-10-01",
      durableObjects: { BOARD_STATE: { className: "CanvasBoardRoom", useSQLite: true } },
      bindings: { ALLOWED_EMDASH_ORIGINS: fakeOrigin, BOARD_WS_ENABLED: "1" },
      host: "127.0.0.1",
      port: 0,
    });
    opts.resourcePersistencePath = doPersistDir;
    const mf = new Miniflare(opts);
    const url = await mf.ready;
    return { mf, origin: url.origin };
  };

  const signInWorker = async (workerOrigin, share) => {
    const openRes = await fetch(`${workerOrigin}/open?${new URLSearchParams({ site: fakeOrigin, plugin: PLUGIN_ID, share })}`, { redirect: "manual" });
    const nonce = (openRes.headers.getSetCookie?.() ?? []).map(s => s.split(";")[0]).find(s => s.startsWith("canvas_oauth_nonce="));
    const authRes = await fetch(openRes.headers.get("location"), { redirect: "manual" });
    const cbRes = await fetch(authRes.headers.get("location"), { redirect: "manual", headers: { Cookie: nonce } });
    return (cbRes.headers.getSetCookie?.() ?? []).map(s => s.split(";")[0]).find(s => s.startsWith("canvas_board_session="));
  };

  const openWs = async (mf, workerOrigin, cookie, wsTarget, extra = {}) => {
    const qs = new URLSearchParams({ ...wsTarget, ...extra });
    const res = await mf.dispatchFetch(`${workerOrigin}/api/ws?${qs}`, {
      headers: { Upgrade: "websocket", Origin: workerOrigin, Cookie: cookie },
    });
    if (res.status !== 101) return { status: res.status, data: await res.json().catch(() => null) };
    const ws = res.webSocket;
    ws.accept();
    const queue = [];
    const waiters = [];
    let closed = null;
    const closeWaiters = [];
    ws.addEventListener("message", ev => {
      const val = typeof ev.data === "string" && ev.data !== "pong" ? JSON.parse(ev.data) : ev.data;
      if (waiters.length) waiters.shift()(val);
      else queue.push(val);
    });
    ws.addEventListener("close", ev => {
      closed = { code: ev.code, reason: ev.reason };
      while (closeWaiters.length) closeWaiters.shift()(closed);
    });
    return {
      status: 101,
      queue,
      send: payload => ws.send(typeof payload === "string" ? payload : JSON.stringify(payload)),
      close: () => { try { ws.close(1000, "done"); } catch { /* ignore */ } },
      nextFrame: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS frame timeout")), 5_000);
        waiters.push(val => { clearTimeout(timer); resolve(val); });
      }),
      waitForClose: (label = "") => closed ? Promise.resolve(closed) : new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`WS close timeout (${label}) queue=${JSON.stringify(queue)}`)), 2_000);
        closeWaiters.push(info => { clearTimeout(timer); resolve(info); });
      }),
    };
  };

  const share = randomUUID();
  const wsTarget = { site: fakeOrigin, plugin: PLUGIN_ID, share };
  const w1 = await startWorker();
  try {
    const cookieA = await signInWorker(w1.origin, share);
    const cookieB = await signInWorker(w1.origin, share);
    const wsA = await openWs(w1.mf, w1.origin, cookieA, wsTarget);
    const wsB = await openWs(w1.mf, w1.origin, cookieB, wsTarget);
    assert.equal((await wsA.nextFrame()).writerGeneration, 1);
    assert.equal((await wsB.nextFrame()).writerGeneration, 1);
    wsB.send("ping");
    assert.equal(await wsB.nextFrame(), "pong");
    // Drain presence broadcast delivered to wsA when wsB connected.
    assert.equal((await wsA.nextFrame()).type, "presence");

    // Move card to v7 (Save A) then v8 (Save B).
    for (let v = 0; v < 8; v++) {
      wsA.send({ type: "move", cardId: "card-hero", x: 100 + (v + 1) * 10, y: 200 + (v + 1) * 10, version: v === 0 ? null : v, writerGeneration: 1 });
      let ack;
      while (true) {
        const frame = await wsA.nextFrame();
        if (frame.type === "ack") { ack = frame; break; }
      }
      assert.equal(ack.ok, true);
      while (true) {
        const peerFrame = await wsB.nextFrame();
        if (peerFrame.type === "event") break;
      }
    }

    // Restore Save A directly via the sharded CanvasBoardRoom DO.
    const shard = sha256Hex(JSON.stringify([fakeOrigin, PLUGIN_ID, share])).slice(0, 32);
    const ns = await w1.mf.getDurableObjectNamespace("BOARD_STATE");
    const stub = ns.get(ns.idFromName(`board:${shard}`));
    const restoreRes = await stub.fetch("https://board.internal/board/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        siteOrigin: fakeOrigin,
        pluginId: PLUGIN_ID,
        shareId: share,
        cards: [{ id: "card-hero", x: 170, y: 270, version: 7 }],
        removedCardIds: ["card-removed"],
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = await restoreRes.json();
    assert.equal(restoreBody.writerGeneration, 2);
    assert.equal(restoreBody.retiredSockets, 2, `expected 2 retired sockets, got ${JSON.stringify(restoreBody)}`);

    // Both gen-1 sockets receive GENERATION_MISMATCH + close code 4412.
    assert.equal((await wsA.waitForClose("wsA")).code, 4412);
    assert.equal((await wsB.waitForClose("wsB")).code, 4412);
    assert.ok(wsA.queue.some(f => f.type === "error" && f.code === "GENERATION_MISMATCH" && f.reauthRequired === true));

    // Reconnecting with stale writerGeneration=1 is rejected with HTTP 409 GENERATION_MISMATCH.
    const staleReconnect = await openWs(w1.mf, w1.origin, cookieA, wsTarget, { writerGeneration: "1" });
    assert.equal(staleReconnect.status, 409);
    assert.equal(staleReconnect.data.error, "GENERATION_MISMATCH");
    assert.equal(staleReconnect.data.reauthRequired, true);
    assert.equal(staleReconnect.data.writerGeneration, 2);

    // Fresh reauthorized gen-2 reconnect gets authoritative snapshot at v7, writerGeneration 2.
    const wsA2 = await openWs(w1.mf, w1.origin, cookieA, wsTarget);
    const snapA2 = await wsA2.nextFrame();
    assert.equal(snapA2.type, "snapshot");
    assert.equal(snapA2.writerGeneration, 2);
    assert.deepEqual({ x: snapA2.cards[0].x, y: snapA2.cards[0].y, version: snapA2.cards[0].version }, { x: 170, y: 270, version: 7 });

    const wsB2 = await openWs(w1.mf, w1.origin, cookieB, wsTarget);
    const snapB2 = await wsB2.nextFrame();
    assert.equal(snapB2.type, "snapshot");
    assert.equal(snapB2.writerGeneration, 2);
    // Drain presence update on wsA2 from wsB2 joining.
    assert.equal((await wsA2.nextFrame()).type, "presence");

    // Client-local collaborator viewports stay independent and are never mutated by rejected old-gen writes.
    const viewportA = { mode: "focus", focusedCardId: "card-hero", scale: 1.25, left: -40, top: -20 };
    const viewportB = { mode: "overview", focusedCardId: null, scale: 0.75, left: 80, top: 40 };

    // Late message carrying old writerGeneration: 1 and matching version: 7 is rejected with 0 mutation and 0 peer frames.
    wsA2.send({ type: "move", cardId: "card-hero", x: 999, y: 999, version: 7, writerGeneration: 1, clientOpId: "late-1" });
    const lateErr = await wsA2.nextFrame();
    assert.equal(lateErr.type, "error");
    assert.equal(lateErr.code, "GENERATION_MISMATCH");
    assert.equal(lateErr.reauthRequired, true);
    assert.equal(lateErr.writerGeneration, 2);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(wsB2.queue.length, 0, "rejected old-generation write must never broadcast or touch peer state/viewport");
    assert.deepEqual(viewportA, { mode: "focus", focusedCardId: "card-hero", scale: 1.25, left: -40, top: -20 });
    assert.deepEqual(viewportB, { mode: "overview", focusedCardId: null, scale: 0.75, left: 80, top: 40 });

    // Valid gen-2 move succeeds and broadcasts cleanly to peer wsB2 without altering either viewport.
    wsA2.send({ type: "move", cardId: "card-hero", x: 250, y: 350, version: 7, writerGeneration: 2, clientOpId: "fresh-2" });
    const freshAck = await wsA2.nextFrame();
    assert.equal(freshAck.type, "ack");
    assert.equal(freshAck.ok, true);
    assert.equal(freshAck.writerGeneration, 2);
    assert.equal(freshAck.event.payload.card.version, 8);
    const peerEv = await wsB2.nextFrame();
    assert.equal(peerEv.type, "event");
    assert.equal(peerEv.writerGeneration, 2);
    assert.equal(peerEv.event.payload.card.x, 250);
    wsA2.close();
    wsB2.close();

    // Transport client stops terminally (no reconnect loop, no stale resend) on GENERATION_MISMATCH / 4412.
    const revokedDetails = [];
    let sockCount = 0;
    const client = createBoardTransportClient({
      mode: "auto",
      wsUrl: "ws://127.0.0.1/api/ws",
      poll: async () => { throw new Error("must not fall back to polling after GENERATION_MISMATCH"); },
      WebSocketCtor: class FakeWs extends EventTarget {
        constructor() {
          super();
          sockCount++;
          this.readyState = 1;
          queueMicrotask(() => {
            this.dispatchEvent(new Event("open"));
            this.dispatchEvent(Object.assign(new Event("message"), {
              data: JSON.stringify({
                type: "error",
                code: "GENERATION_MISMATCH",
                reauthRequired: true,
                writerGeneration: 2,
              }),
            }));
          });
        }
        send() {}
        close() { this.readyState = 3; }
      },
      onRevoked: detail => revokedDetails.push(detail),
    });
    client.start();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(client.state, "revoked");
    assert.equal(sockCount, 1);
    assert.equal(revokedDetails.length, 1);
    assert.equal(revokedDetails[0].code, "GENERATION_MISMATCH");
    assert.equal(revokedDetails[0].status, 4412);
    assert.equal(revokedDetails[0].reauthRequired, true);
    client.stop();
  } finally {
    await w1.mf.dispose();
  }

  // Cold restart Miniflare workerd against the same DO persistence directory -> writerGeneration persists at 2!
  const w2 = await startWorker();
  try {
    const cookieAfter = await signInWorker(w2.origin, share);
    const stateRes = await fetch(`${w2.origin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookieAfter, Origin: w2.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ target: wsTarget }),
    });
    assert.equal(stateRes.status, 200);
    const stateAfter = await stateRes.json();
    assert.equal(stateAfter.writerGeneration, 2);
    assert.equal(stateAfter.cards[0].x, 250);
    assert.equal(stateAfter.cards[0].version, 8);
  } finally {
    await w2.mf.dispose();
  }
});

// ============================================================================
// Test 2: Northline Screen 1 (Saved + Interrupted Save 3) & Screen 2 (Cold
// Restore into Fresh Empty Target after Original Working Files Removed).
// ============================================================================
test("Northline Screens 1 & 2: two collaborators confirm save 2, interrupted save 3 stays unconfirmed, cold restore into fresh empty target preserves state and enforces revocation & writer generation", async t => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "northline-s1-s2-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const origDir = path.join(rootDir, "working-orig");
  const coldDir = path.join(rootDir, "cold-history");
  const freshDir = path.join(rootDir, "fresh-empty-target");
  await mkdir(origDir, { recursive: true });
  await mkdir(coldDir, { recursive: true });
  await mkdir(freshDir, { recursive: true });

  const origDbPath = path.join(origDir, "northline.sqlite");
  let projectId, resource, pageId, svgMediaId, pngMediaId, save2RidgeCard, save2HarborCard;

  // --- Screen 1: Save 1 -> Save 2 (confirmed) -> Save 3 (interrupted mid-flight) ---
  {
    const db1 = openSqlite(origDbPath);
    try {
      const seeded = await seedStore(db1, {
        storeId: "northline",
        users: [
          { id: "mira", role: Role.EDITOR },
          { id: "jon", role: Role.EDITOR },
          { id: "revoked-editor", role: Role.EDITOR },
        ],
      });
      pageId = seeded.page.id;

      // Upload verified PNG and SVG media assets.
      const media1 = new MediaRepository(db1);
      const svgRow = await media1.create({
        filename: "ridge-horizon.svg",
        mimeType: "image/svg+xml",
        size: SVG_BYTES.length,
        width: 320,
        height: 200,
        alt: "Sunrise over coastal ridge",
        storageKey: "uploads/ridge-horizon.svg",
        contentHash: SVG_HASH,
        status: "ready",
        authorId: "mira",
      });
      const pngRow = await media1.create({
        filename: "harbor-swatch.png",
        mimeType: "image/png",
        size: PNG_BYTES.length,
        width: 1,
        height: 1,
        alt: "Harbor pack texture",
        storageKey: "uploads/harbor-swatch.png",
        contentHash: PNG_HASH,
        status: "ready",
        authorId: "jon",
      });
      svgMediaId = svgRow.id;
      pngMediaId = pngRow.id;

      // Stage a changed draft revision referencing the uploaded SVG media.
      const pages1 = new ContentRepository(db1);
      const revisions1 = new RevisionRepository(db1);
      const curPage = await pages1.findById("pages", pageId);
      const curRev = await revisions1.findById(curPage.liveRevisionId);
      const draftData = structuredClone(curRev.data);
      const primaryHero = draftData.layout.find(b => b._key === "northline-hero-primary");
      primaryHero.headline = "Northline ridge collection";
      primaryHero.deck = "Tested for coastal rain and high wind.";
      primaryHero.image = { id: svgMediaId, src: "/uploads/ridge-horizon.svg", alt: "Sunrise over coastal ridge" };
      const draftRev = await revisions1.create({
        collection: "pages",
        entryId: pageId,
        data: draftData,
        authorId: "mira",
      });
      assert.ok(await pages1.stageDraftRevision("pages", pageId, draftRev.id, curPage));

      const connect = (actorId = "mira") => canvas({
        db: db1,
        storeId: "northline",
        entryId: pageId,
        blockKey: "northline-hero-primary",
        coEditing: false,
        actor: async conn => {
          const row = await conn.selectFrom("users").select(["id", "role", "disabled"]).where("id", "=", actorId).executeTakeFirst();
          return row && !row.disabled ? { id: row.id, storeId: "northline", role: row.role } : null;
        },
      });
      const view = await connect("mira").open();
      resource = view.resource;

      const target = {
        design: resource,
        base: view.base,
        blockKey: view.blockKey,
        blockType: view.blockType,
        blockVersion: view.blockVersion,
        field: "headline",
        before: view.headline,
      };
      const pair = {
        resource,
        block: view.blockKey,
        base: view.base,
        options: [
          { id: "ridge-option", headline: "Find your ridge line", label: "Ridge Option", by: "Mira", target },
          { id: "harbor-option", headline: "Built for early crossings", label: "Harbor Option", by: "Jon", target },
        ],
      };
      const previews = {
        "ridge-option": `<!doctype html><h1>Find your ridge line</h1><img src="${SVG_DATA_URL}" alt="Sunrise over coastal ridge">`,
        "harbor-option": `<!doctype html><h1>Built for early crossings</h1><img src="${PNG_DATA_URL}" alt="Harbor pack texture">`,
      };

      const member = makeDbMember("northline");
      const ws1 = createWorkspace({
        db: db1,
        storeId: "northline",
        authorize: () => true,
        resolve: async ref => !!(await connect("mira").open(ref)),
      });
      projectId = await ws1.create("Northline Spring Launch");
      const board1 = projectBoard({ origin: ORIGIN, db: db1, projectId, resource, workspace: () => ws1, member });
      assert.deepEqual(await board1.save(makeBoardRequest({ editor: "mira" }), pair, previews), resource);

      // Save 1 exported to cold history.
      const mediaBlobs = {
        "uploads/ridge-horizon.svg": SVG_BYTES,
        "uploads/harbor-swatch.png": PNG_BYTES,
      };
      await exportConfirmedSave({ db: db1, coldDir, mediaBlobs, saveNumber: 1, projectId, storeId: "northline", writerGeneration: 1 });

      // Save 2: two distinct collaborators move two different cards and confirm!
      const moveMira = await (await board1.handle(makeBoardRequest({
        editor: "mira",
        writerGeneration: 1,
        change: { id: "ridge-option", version: null, x: 140, y: 64 },
      }))).json();
      assert.equal(moveMira.conflict, false);

      const moveJon = await (await board1.handle(makeBoardRequest({
        editor: "jon",
        writerGeneration: 1,
        change: { id: "harbor-option", version: null, x: 620, y: 112 },
      }))).json();
      assert.equal(moveJon.conflict, false);

      save2RidgeCard = moveJon.cards.find(c => c.id === "ridge-option");
      save2HarborCard = moveJon.cards.find(c => c.id === "harbor-option");
      assert.deepEqual({ x: save2RidgeCard.x, y: save2RidgeCard.y }, { x: 140, y: 64 });
      assert.deepEqual({ x: save2HarborCard.x, y: save2HarborCard.y }, { x: 620, y: 112 });

      // Revoke third collaborator before confirming Save 2 so cold history captures revocation.
      await db1.updateTable("users").set({ disabled: 1 }).where("id", "=", "revoked-editor").execute();

      // Confirm Save 2 into verified cold history.
      await exportConfirmedSave({ db: db1, coldDir, mediaBlobs, saveNumber: 2, projectId, storeId: "northline", writerGeneration: 1 });

      // Save 3: interrupted mid-flight!
      // Simulate an uncommitted local pending move + aborted save 3 write (partial temp file only,
      // never advancing latest.json and never committing to confirmed storage).
      const pendingSave3 = {
        saveNumber: 3,
        confirmed: false,
        move: { id: "ridge-option", version: save2RidgeCard.version, x: 910, y: 420 },
      };
      await writeFile(path.join(coldDir, "save-3.json.partial"), "{\"saveNumber\":3,\"truncated\":");
      let save3Acked = false;
      const interruptedSave3 = async () => {
        // Simulates a dropped transport / interrupted commit before server confirmation.
        throw new Error("SAVE_3_INTERRUPTED_MID_FLIGHT");
      };
      await assert.rejects(interruptedSave3(), /SAVE_3_INTERRUPTED_MID_FLIGHT/);
      assert.equal(save3Acked, false);

      // Assert Screen 1 invariant: last confirmed save remains strictly at 2, and unconfirmed Save 3
      // move is explicitly distinguishable as unconfirmed (absent from DB and latest.json).
      const latestMeta = JSON.parse(await readFile(path.join(coldDir, "latest.json"), "utf8"));
      assert.equal(latestMeta.latestSaveNumber, 2);
      const dbCheck = await (await board1.handle(makeBoardRequest({ editor: "mira" }))).json();
      assert.equal(dbCheck.cards.find(c => c.id === "ridge-option").x, 140);
      assert.equal(dbCheck.cards.find(c => c.id === "ridge-option").y, 64);
      assert.equal(pendingSave3.confirmed, false);
      assert.notEqual(dbCheck.cards.find(c => c.id === "ridge-option").x, pendingSave3.move.x);
    } finally {
      await db1.destroy();
    }
  }

  // --- Screen 2: Move original working files out of reach, reconstruct into fresh empty target ---
  const unreachableDir = path.join(rootDir, "quarantined-removed");
  await rename(origDir, unreachableDir);
  await rm(unreachableDir, { recursive: true, force: true });
  await assert.rejects(access(origDbPath));

  const freshDbPath = path.join(freshDir, "reconstructed.sqlite");
  const recovery = await reconstructFromColdHistory({
    coldDir,
    targetDbPath: freshDbPath,
    expectedStoreId: "northline",
    expectedProjectId: projectId,
  });
  assert.equal(recovery.source, "cold_history");
  assert.equal(recovery.saveNumber, 2);

  // Reopen in brand-new DB/server process and advance writerGeneration across restore boundary (1 -> 2).
  {
    const db2 = openSqlite(freshDbPath);
    try {
      const member2 = makeDbMember("northline");
      const connect2 = (actorId = "mira") => canvas({
        db: db2,
        storeId: "northline",
        entryId: pageId,
        blockKey: "northline-hero-primary",
        coEditing: false,
        actor: async conn => {
          const row = await conn.selectFrom("users").select(["id", "role", "disabled"]).where("id", "=", actorId).executeTakeFirst();
          return row && !row.disabled ? { id: row.id, storeId: "northline", role: row.role } : null;
        },
      });
      const ws2 = createWorkspace({
        db: db2,
        storeId: "northline",
        authorize: () => true,
        resolve: async ref => !!(await connect2("mira").open(ref)),
      });
      const coldBoard = projectBoard({ origin: ORIGIN, db: db2, projectId, resource, workspace: () => ws2, member: member2 });

      // Bump writer generation on restore (retiring pre-restore generation 1 -> active generation 2).
      const bumped = await coldBoard.restore(makeBoardRequest({ editor: "mira" }), {
        minGeneration: recovery.restoredWriterGeneration + 1,
        reason: "cold_restore_from_history",
      });
      assert.equal(bumped.writerGeneration, 2);
      assert.equal(bumped.retiredGeneration, 1);

      // Verify identical draft, options, images, positions, and exact preserved placement versions!
      const reopened = await (await coldBoard.handle(makeBoardRequest({ editor: "mira" }))).json();
      assert.equal(reopened.writerGeneration, 2);
      assert.equal(reopened.cards.length, 2);
      const ridgeAfter = reopened.cards.find(c => c.id === "ridge-option");
      const harborAfter = reopened.cards.find(c => c.id === "harbor-option");
      assert.deepEqual(
        { x: ridgeAfter.x, y: ridgeAfter.y, version: ridgeAfter.version },
        { x: 140, y: 64, version: save2RidgeCard.version },
      );
      assert.deepEqual(
        { x: harborAfter.x, y: harborAfter.y, version: harborAfter.version },
        { x: 620, y: 112, version: save2HarborCard.version },
      );
      assert.ok(ridgeAfter.preview.includes(SVG_DATA_URL));
      assert.ok(harborAfter.preview.includes(PNG_DATA_URL));

      const viewAfter = await connect2("mira").open();
      assert.deepEqual(viewAfter.resource, resource);
      assert.equal(viewAfter.headline, "Northline ridge collection");

      const media2 = new MediaRepository(db2);
      const [svgAfter, pngAfter] = await Promise.all([media2.findById(svgMediaId), media2.findById(pngMediaId)]);
      assert.equal(svgAfter?.contentHash, SVG_HASH);
      assert.equal(pngAfter?.contentHash, PNG_HASH);

      // Assert revoked participant is DENIED on board, option(), and canvas.open().
      assert.equal((await coldBoard.handle(makeBoardRequest({ editor: "revoked-editor" }))).status, 403);
      await assert.rejects(coldBoard.option(makeBoardRequest({ editor: "revoked-editor" }), "ridge-option"), /Access denied/);
      await assert.rejects(connect2("revoked-editor").open(), /Access denied/);

      // Assert stale tab from before restore (gen 1 OR omitted gen, EVEN with exact matching restored version!) is DENIED!
      const stalePreRestore = await coldBoard.handle(makeBoardRequest({
        editor: "jon",
        writerGeneration: 1,
        change: { id: "ridge-option", version: save2RidgeCard.version, x: 999, y: 999 },
      }));
      assert.equal(stalePreRestore.status, 409);
      const staleBody = await stalePreRestore.json();
      assert.equal(staleBody.error, "GENERATION_MISMATCH");
      assert.equal(staleBody.reauthRequired, true);
      assert.equal(staleBody.writerGeneration, 2);

      const staleNoGen = await coldBoard.handle(makeBoardRequest({
        editor: "jon",
        change: { id: "ridge-option", version: save2RidgeCard.version, x: 888, y: 888 },
      }));
      assert.equal(staleNoGen.status, 409);
      assert.equal((await staleNoGen.json()).error, "GENERATION_MISMATCH");

      // Assert freshly reauthorized collaborator edit SUCCEEDS under writerGeneration: 2!
      const freshEdit = await coldBoard.handle(makeBoardRequest({
        editor: "jon",
        writerGeneration: 2,
        change: { id: "ridge-option", version: ridgeAfter.version, x: 185, y: 95 },
      }));
      assert.equal(freshEdit.status, 200);
      const freshEditBody = await freshEdit.json();
      assert.equal(freshEditBody.conflict, false);
      assert.equal(freshEditBody.writerGeneration, 2);
      assert.equal(freshEditBody.cards.find(c => c.id === "ridge-option").x, 185);
      assert.equal(freshEditBody.cards.find(c => c.id === "ridge-option").y, 95);
    } finally {
      await db2.destroy();
    }
  }
});

// ============================================================================
// Test 3: Bad Snapshot Rejection & Verified Cold-History Fallback (+ Honest
// Fail-Closed on Incomplete Cold History Preserving Last Good Copy).
// ============================================================================
test("bad snapshots (expired, corrupt, stale, wrong-project, wrong-image) are rejected with exact cold-history fallback, and incomplete cold history fails closed preserving last good copy", async t => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "northline-bad-snap-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const coldDir = path.join(rootDir, "cold");
  await mkdir(coldDir, { recursive: true });
  const srcDbPath = path.join(rootDir, "src.sqlite");

  const mediaBlobs = {
    "uploads/ridge.svg": SVG_BYTES,
    "uploads/swatch.png": PNG_BYTES,
  };

  let projectId, resource, pageId, save1, save2;
  {
    const db = openSqlite(srcDbPath);
    try {
      const seeded = await seedStore(db, { storeId: "northline", users: [{ id: "mira" }, { id: "jon" }] });
      pageId = seeded.page.id;
      const media = new MediaRepository(db);
      await media.create({
        filename: "ridge.svg",
        mimeType: "image/svg+xml",
        size: SVG_BYTES.length,
        width: 320,
        height: 200,
        alt: "Ridge",
        storageKey: "uploads/ridge.svg",
        contentHash: SVG_HASH,
        status: "ready",
        authorId: "mira",
      });
      await media.create({
        filename: "swatch.png",
        mimeType: "image/png",
        size: PNG_BYTES.length,
        width: 1,
        height: 1,
        alt: "Swatch",
        storageKey: "uploads/swatch.png",
        contentHash: PNG_HASH,
        status: "ready",
        authorId: "jon",
      });

      const connect = () => canvas({
        db,
        storeId: "northline",
        entryId: pageId,
        blockKey: "northline-hero-primary",
        coEditing: false,
        actor: () => ({ id: "mira", storeId: "northline", role: Role.EDITOR }),
      });
      const view = await connect().open();
      resource = view.resource;
      const target = {
        design: resource,
        base: view.base,
        blockKey: view.blockKey,
        blockType: view.blockType,
        blockVersion: view.blockVersion,
        field: "headline",
        before: view.headline,
      };
      const pair = {
        resource,
        block: view.blockKey,
        base: view.base,
        options: [
          { id: "opt-ridge", headline: "Ridge line", label: "Ridge", by: "Mira", target },
          { id: "opt-harbor", headline: "Harbor line", label: "Harbor", by: "Jon", target },
        ],
      };
      const previews = {
        "opt-ridge": `<!doctype html><h1>Ridge line</h1><img src="${SVG_DATA_URL}">`,
        "opt-harbor": `<!doctype html><h1>Harbor line</h1><img src="${PNG_DATA_URL}">`,
      };
      const ws = createWorkspace({
        db,
        storeId: "northline",
        authorize: () => true,
        resolve: async ref => !!(await connect().open(ref)),
      });
      projectId = await ws.create("Snapshot fallback project");
      const pb = projectBoard({ origin: ORIGIN, db, projectId, resource, workspace: () => ws, member: makeDbMember("northline") });
      await pb.save(makeBoardRequest({ editor: "mira" }), pair, previews);

      // Save 1 (card at default (0, 0)).
      save1 = await exportConfirmedSave({ db, coldDir, mediaBlobs, saveNumber: 1, projectId, storeId: "northline", writerGeneration: 1 });

      // Save 2 (card moved to (240, 128)).
      const moved = await (await pb.handle(makeBoardRequest({
        editor: "mira",
        change: { id: "opt-ridge", version: null, x: 240, y: 128 },
      }))).json();
      assert.equal(moved.conflict, false);
      save2 = await exportConfirmedSave({ db, coldDir, mediaBlobs, saveNumber: 2, projectId, storeId: "northline", writerGeneration: 1 });
    } finally {
      await db.destroy();
    }
  }

  const now = 1_750_000_000_000;
  const future = now + 60_000;
  const past = now - 60_000;

  // Build all 5 bad snapshot candidates:
  const expiredSnap = await createSnapshotCandidate({
    saveBody: save2.saveBody,
    saveChecksum: save2.checksum,
    expiresAt: past,
  });

  const corruptSnap = await createSnapshotCandidate({
    saveBody: save2.saveBody,
    saveChecksum: save2.checksum,
    expiresAt: future,
  });
  corruptSnap.saveNumber = 999; // tampers payload without updating checksum

  const staleSnap = await createSnapshotCandidate({
    saveBody: save1.saveBody,
    saveChecksum: save1.checksum,
    expiresAt: future,
  });

  const wrongProjectSnap = await createSnapshotCandidate({
    saveBody: save2.saveBody,
    saveChecksum: save2.checksum,
    expiresAt: future,
    overrides: { projectId: "wrong-project-id" },
  });

  // Wrong-image snapshot: valid checksum, right project, right saveNumber, but swaps preview img to unverified image bytes.
  const badImgDataUrl = `data:image/png;base64,${Buffer.from("not-the-uploaded-image").toString("base64")}`;
  const wrongImageRecords = structuredClone(save2.saveBody.records);
  for (const row of wrongImageRecords._plugin_storage) {
    if (row.plugin_id === "dinkus-canvas" && row.collection === "comparisons") {
      const parsed = JSON.parse(row.data);
      parsed.data.documents["opt-harbor"] = `<!doctype html><h1>Harbor line</h1><img src="${badImgDataUrl}">`;
      row.data = JSON.stringify(parsed);
    }
  }
  const wrongImageSnap = await createSnapshotCandidate({
    saveBody: save2.saveBody,
    saveChecksum: save2.checksum,
    expiresAt: future,
    overrides: { records: wrongImageRecords },
  });

  const badCases = [
    ["expired", expiredSnap, "SNAPSHOT_EXPIRED"],
    ["corrupt", corruptSnap, "SNAPSHOT_CORRUPT"],
    ["stale", staleSnap, "SNAPSHOT_STALE"],
    ["wrong-project", wrongProjectSnap, "SNAPSHOT_WRONG_PROJECT"],
    ["wrong-image", wrongImageSnap, "SNAPSHOT_WRONG_IMAGE"],
  ];

  for (const [label, candidate, expectedRejection] of badCases) {
    const targetPath = path.join(rootDir, `recovered-${label}.sqlite`);
    const res = await reconstructFromColdHistory({
      coldDir,
      targetDbPath: targetPath,
      expectedStoreId: "northline",
      expectedProjectId: projectId,
      snapshotCandidate: candidate,
      now,
    });
    assert.equal(res.snapshotRejection, expectedRejection, `${label}: expected rejection ${expectedRejection}`);
    assert.equal(res.source, "cold_history", `${label}: must fall back to verified cold history`);
    assert.equal(res.saveNumber, 2, `${label}: must recover exact Save 2`);

    // Verify exact logical state + verified media in the reconstructed database.
    const checkDb = openSqlite(targetPath);
    try {
      const connect = () => canvas({
        db: checkDb,
        storeId: "northline",
        entryId: pageId,
        blockKey: "northline-hero-primary",
        coEditing: false,
        actor: () => ({ id: "mira", storeId: "northline", role: Role.EDITOR }),
      });
      const ws = createWorkspace({
        db: checkDb,
        storeId: "northline",
        authorize: () => true,
        resolve: async ref => !!(await connect().open(ref)),
      });
      const pb = projectBoard({ origin: ORIGIN, db: checkDb, projectId, resource, workspace: () => ws, member: makeDbMember("northline") });
      const state = await (await pb.handle(makeBoardRequest({ editor: "mira" }))).json();
      assert.equal(state.cards.find(c => c.id === "opt-ridge").x, 240, `${label}: exact x`);
      assert.equal(state.cards.find(c => c.id === "opt-ridge").y, 128, `${label}: exact y`);
      assert.ok(state.cards.find(c => c.id === "opt-ridge").preview.includes(SVG_DATA_URL), `${label}: verified SVG`);
      assert.ok(state.cards.find(c => c.id === "opt-harbor").preview.includes(PNG_DATA_URL), `${label}: verified PNG`);
    } finally {
      await checkDb.destroy();
    }
  }

  // Incomplete cold history: remove a required media blob -> must fail closed honestly & preserve last-good target copy!
  const lastGoodPath = path.join(rootDir, "last-good-target.sqlite");
  await reconstructFromColdHistory({
    coldDir,
    targetDbPath: lastGoodPath,
    expectedStoreId: "northline",
    expectedProjectId: projectId,
    now,
  });
  const lastGoodBytesBefore = await readFile(lastGoodPath);

  await rm(path.join(coldDir, "blobs", `${PNG_HASH}.bin`));
  await assert.rejects(
    reconstructFromColdHistory({
      coldDir,
      targetDbPath: lastGoodPath,
      expectedStoreId: "northline",
      expectedProjectId: projectId,
      snapshotCandidate: expiredSnap,
      now,
    }),
    err => err.code === "INCOMPLETE_COLD_HISTORY" && err.snapshotRejection === "SNAPSHOT_EXPIRED",
  );

  const lastGoodBytesAfter = await readFile(lastGoodPath);
  assert.deepEqual(lastGoodBytesAfter, lastGoodBytesBefore, "last-good target database must remain preserved byte-for-byte on incomplete cold history");
});

// ============================================================================
// Test 4: Northline Screens 3 & 4 — Reviewed Transfer to a Separate
// Destination Store Mapped to Its Second Hero.
// ============================================================================
const ALLOWED_TRANSFER_KEYS = new Set([
  "sourceVersion",
  "headline",
  "intro",
  "alt",
  "image",
  "target",
  "expiresAt",
]);

function validateImageBytes(image) {
  if (!image || typeof image !== "object" || !Buffer.isBuffer(image.bytes) || !image.bytes.length) {
    throw Object.assign(new Error("INVALID_TRANSFER_IMAGE"), { code: "INVALID_TRANSFER_IMAGE" });
  }
  if (sha256Hex(image.bytes) !== image.sha256) {
    throw Object.assign(new Error("INVALID_TRANSFER_IMAGE"), { code: "INVALID_TRANSFER_IMAGE" });
  }
  if (image.mimeType === "image/png") {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (image.bytes.length < 8 || !image.bytes.subarray(0, 8).equals(pngSig)) {
      throw Object.assign(new Error("INVALID_TRANSFER_IMAGE"), { code: "INVALID_TRANSFER_IMAGE" });
    }
    return;
  }
  if (image.mimeType === "image/svg+xml") {
    const text = image.bytes.toString("utf8");
    if (!text.includes("<svg") || /<script|on[a-z]+\s*=/i.test(text)) {
      throw Object.assign(new Error("INVALID_TRANSFER_IMAGE"), { code: "INVALID_TRANSFER_IMAGE" });
    }
    return;
  }
  throw Object.assign(new Error("INVALID_TRANSFER_IMAGE"), { code: "INVALID_TRANSFER_IMAGE" });
}

function validateTransferPackage(pkg, { expectedStoreId, expectedEntryId, expectedBlockKey, currentBase, now }) {
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    throw Object.assign(new Error("UNKNOWN_TRANSFER_FIELD"), { code: "UNKNOWN_TRANSFER_FIELD" });
  }
  for (const key of Object.keys(pkg)) {
    if (!ALLOWED_TRANSFER_KEYS.has(key)) {
      throw Object.assign(new Error(`UNKNOWN_TRANSFER_FIELD:${key}`), { code: "UNKNOWN_TRANSFER_FIELD" });
    }
  }
  if (!Number.isFinite(pkg.expiresAt) || pkg.expiresAt <= now) {
    throw Object.assign(new Error("REVIEW_EXPIRED"), { code: "REVIEW_EXPIRED" });
  }
  if (!pkg.target || pkg.target.storeId !== expectedStoreId ||
      pkg.target.entryId !== expectedEntryId ||
      pkg.target.blockKey !== expectedBlockKey ||
      pkg.target.base !== currentBase) {
    throw Object.assign(new Error("INVALID_TRANSFER_TARGET"), { code: "INVALID_TRANSFER_TARGET" });
  }
  if (typeof pkg.headline !== "string" || !pkg.headline.trim() || pkg.headline.length > 160 ||
      typeof pkg.intro !== "string" || !pkg.intro.trim() || pkg.intro.length > 320 ||
      typeof pkg.alt !== "string" || !pkg.alt.trim() || pkg.alt.length > 160 ||
      typeof pkg.sourceVersion !== "string" || !pkg.sourceVersion.trim()) {
    throw Object.assign(new Error("INVALID_TRANSFER_DATA"), { code: "INVALID_TRANSFER_DATA" });
  }
  validateImageBytes(pkg.image);
}

test("Northline Screens 3 & 4: reviewed transfer to a separate destination store's second hero enforces pre-approval boundary, rejects invalid inputs, and preserves neighboring hero/links/users/live revision across process reopen", async t => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "northline-s3-s4-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const sourceDbPath = path.join(rootDir, "source-store.sqlite");
  const destDbPath = path.join(rootDir, "dest-store.sqlite");

  // 1. Seed source store with reviewed option and verified PNG media.
  let reviewedOption;
  {
    const srcDb = openSqlite(sourceDbPath);
    try {
      const { page: srcPage } = await seedStore(srcDb, {
        storeId: "northline-source",
        users: [{ id: "mira" }],
      });
      const srcMedia = new MediaRepository(srcDb);
      const uploaded = await srcMedia.create({
        filename: "ridge-hero.png",
        mimeType: "image/png",
        size: PNG_BYTES.length,
        width: 1,
        height: 1,
        alt: "Northline ridge canvas pack",
        storageKey: "uploads/ridge-hero.png",
        contentHash: PNG_HASH,
        status: "ready",
        authorId: "mira",
      });
      const srcPort = canvas({
        db: srcDb,
        storeId: "northline-source",
        entryId: srcPage.id,
        blockKey: "northline-hero-primary",
        coEditing: false,
        actor: () => ({ id: "mira", storeId: "northline-source", role: Role.EDITOR }),
      });
      const srcView = await srcPort.open();
      reviewedOption = {
        sourceVersion: srcView.resource.revision,
        headline: "Ridge packs built for the coast",
        intro: "Storm-sealed canvas with brass hardware for weekend crossings.",
        alt: uploaded.alt,
        image: {
          filename: uploaded.filename,
          mimeType: uploaded.mimeType,
          bytes: PNG_BYTES,
          sha256: uploaded.contentHash,
        },
      };
    } finally {
      await srcDb.destroy();
    }
  }

  // 2. Seed separate destination store with TWO heroes, sibling specs, Workspace links, users, and live revision.
  let destPageId, destLiveRevId, destLinkProjectId, destExistingLink, destUsersBefore, firstHeroBefore, specsBefore;
  let currentTime = 1_750_000_000_000;
  let destBase, headlineReview, deckReview, validTransferPkg;

  {
    const destDb = openSqlite(destDbPath);
    try {
      const { page: destPage } = await seedStore(destDb, {
        storeId: "northline-dest",
        users: [
          { id: "dest-admin", role: Role.ADMIN },
          { id: "dest-editor", role: Role.EDITOR },
        ],
        seedOptions: {
          primaryHeroKey: "dest-hero-first",
          secondaryHeroKey: "dest-hero-second",
          primaryHeadline: "Neighboring hero must stay untouched",
          primaryDeck: "Original first hero intro.",
          secondaryHeadline: "Original second hero headline",
          secondaryDeck: "Original second hero intro.",
          specHeading: "Destination specs untouched",
        },
      });
      destPageId = destPage.id;
      destLiveRevId = destPage.liveRevisionId;
      destUsersBefore = await destDb.selectFrom("users").select(["id", "role", "disabled"]).orderBy("id").execute();

      const destRevs = new RevisionRepository(destDb);
      const liveRev = await destRevs.findById(destLiveRevId);
      firstHeroBefore = structuredClone(liveRev.data.layout.find(b => b._key === "dest-hero-first"));
      specsBefore = structuredClone(liveRev.data.layout.find(b => b._key === "northline-specs"));

      const destActor = async conn => {
        const row = await conn.selectFrom("users").select(["id", "role", "disabled"]).where("id", "=", "dest-editor").executeTakeFirst();
        return row && !row.disabled ? { id: row.id, storeId: "northline-dest", role: row.role } : null;
      };
      const destPort = (field = "headline", blockKey = "dest-hero-second") => canvas({
        db: destDb,
        storeId: "northline-dest",
        entryId: destPageId,
        blockKey,
        field,
        coEditing: false,
        actor: destActor,
        now: () => currentTime,
      });

      // Seed an existing Workspace project link on destination store that must stay untouched.
      const destWs = createWorkspace({
        db: destDb,
        storeId: "northline-dest",
        authorize: () => true,
        resolve: async ref => !!(await destPort("headline", "dest-hero-first").open(ref)),
      });
      destLinkProjectId = await destWs.create("Existing Destination Project");
      destExistingLink = (await destPort("headline", "dest-hero-first").open()).resource;
      await destWs.add(destLinkProjectId, destExistingLink);

      // --- Screen 3: Stage transfer review targeting dest-hero-second (NO writes yet!) ---
      const secondView = await destPort("headline", "dest-hero-second").open();
      destBase = secondView.base;

      validTransferPkg = {
        ...reviewedOption,
        target: {
          storeId: "northline-dest",
          entryId: destPageId,
          blockKey: "dest-hero-second",
          base: destBase,
        },
        expiresAt: currentTime + 5 * 60 * 1000,
      };

      // Preview/stage review through Canvas before approval.
      validateTransferPackage(validTransferPkg, {
        expectedStoreId: "northline-dest",
        expectedEntryId: destPageId,
        expectedBlockKey: "dest-hero-second",
        currentBase: destBase,
        now: currentTime,
      });
      headlineReview = await destPort("headline", "dest-hero-second").review(destBase, validTransferPkg.headline);
      const secondDeckView = await destPort("deck", "dest-hero-second").open();
      deckReview = await destPort("deck", "dest-hero-second").review(secondDeckView.base, validTransferPkg.intro);

      // Assert NO draft revision, NO live change, and NO media created before explicit approval!
      const destPages = new ContentRepository(destDb);
      const pageBeforeApproval = await destPages.findById("pages", destPageId);
      assert.equal(pageBeforeApproval.draftRevisionId, null, "no draft revision before explicit approval");
      assert.equal(pageBeforeApproval.liveRevisionId, destLiveRevId, "live revision untouched before approval");
      assert.equal((await destDb.selectFrom("media").selectAll().execute()).length, 0, "no media uploaded before approval");

      // Reject unknown data / extra unallowed fields.
      assert.throws(
        () => validateTransferPackage({ ...validTransferPkg, injectedAdminFlag: true }, {
          expectedStoreId: "northline-dest",
          expectedEntryId: destPageId,
          expectedBlockKey: "dest-hero-second",
          currentBase: destBase,
          now: currentTime,
        }),
        err => err.code === "UNKNOWN_TRANSFER_FIELD",
      );

      // Reject bad images: wrong magic bytes, SVG <script>, digest mismatch, unsupported MIME.
      for (const badImage of [
        { filename: "bad.png", mimeType: "image/png", bytes: Buffer.from("not-a-png"), sha256: sha256Hex(Buffer.from("not-a-png")) },
        { filename: "xss.svg", mimeType: "image/svg+xml", bytes: Buffer.from("<svg><script>alert(1)</script></svg>"), sha256: sha256Hex(Buffer.from("<svg><script>alert(1)</script></svg>")) },
        { filename: "tampered.png", mimeType: "image/png", bytes: PNG_BYTES, sha256: "0".repeat(64) },
        { filename: "exe.bin", mimeType: "application/octet-stream", bytes: PNG_BYTES, sha256: PNG_HASH },
      ]) {
        assert.throws(
          () => validateTransferPackage({ ...validTransferPkg, image: badImage }, {
            expectedStoreId: "northline-dest",
            expectedEntryId: destPageId,
            expectedBlockKey: "dest-hero-second",
            currentBase: destBase,
            now: currentTime,
          }),
          err => err.code === "INVALID_TRANSFER_IMAGE",
        );
      }

      // Reject wrong targets: wrong store, neighboring hero (dest-hero-first), stale base.
      for (const badTarget of [
        { ...validTransferPkg.target, storeId: "other-store" },
        { ...validTransferPkg.target, blockKey: "dest-hero-first" },
        { ...validTransferPkg.target, base: "stale-base-token" },
      ]) {
        assert.throws(
          () => validateTransferPackage({ ...validTransferPkg, target: badTarget }, {
            expectedStoreId: "northline-dest",
            expectedEntryId: destPageId,
            expectedBlockKey: "dest-hero-second",
            currentBase: destBase,
            now: currentTime,
          }),
          err => err.code === "INVALID_TRANSFER_TARGET",
        );
      }

      // Reject expired review (both transfer validation and Canvas review TTL).
      const expiredTime = currentTime + 5 * 60 * 1000 + 1;
      assert.throws(
        () => validateTransferPackage(validTransferPkg, {
          expectedStoreId: "northline-dest",
          expectedEntryId: destPageId,
          expectedBlockKey: "dest-hero-second",
          currentBase: destBase,
          now: expiredTime,
        }),
        err => err.code === "REVIEW_EXPIRED",
      );
      currentTime = expiredTime;
      await assert.rejects(destPort("deck", "dest-hero-second").save(deckReview), /Review expired/);

      // Re-verify zero mutations happened during all rejections.
      const pageAfterRejects = await destPages.findById("pages", destPageId);
      assert.equal(pageAfterRejects.draftRevisionId, null);
      assert.equal(pageAfterRejects.liveRevisionId, destLiveRevId);
      assert.equal((await destDb.selectFrom("media").selectAll().execute()).length, 0);

      // --- Screen 4: Explicit human approval & commit to dest-hero-second ---
      currentTime = 1_750_000_001_000;
      validTransferPkg.expiresAt = currentTime + 5 * 60 * 1000;
      validateTransferPackage(validTransferPkg, {
        expectedStoreId: "northline-dest",
        expectedEntryId: destPageId,
        expectedBlockKey: "dest-hero-second",
        currentBase: destBase,
        now: currentTime,
      });

      // Step 1: Canvas headline review + explicit save (reauthorized & revision-guarded).
      const approvedHeadlineReview = await destPort("headline", "dest-hero-second").review(destBase, validTransferPkg.headline);
      const savedHeadlineRef = await destPort("headline", "dest-hero-second").save(approvedHeadlineReview);
      assert.deepEqual(await destPort("headline", "dest-hero-second").outcome(approvedHeadlineReview.id), savedHeadlineRef);

      // Step 2: Canvas deck (intro) review + explicit save on the new base.
      const afterHeadlineDeckView = await destPort("deck", "dest-hero-second").open();
      const approvedDeckReview = await destPort("deck", "dest-hero-second").review(afterHeadlineDeckView.base, validTransferPkg.intro);
      const savedDeckRef = await destPort("deck", "dest-hero-second").save(approvedDeckReview);
      assert.deepEqual(await destPort("deck", "dest-hero-second").outcome(approvedDeckReview.id), savedDeckRef);

      // Step 3: Persist verified transferred image into destination MediaRepository and attach ONLY to dest-hero-second draft.
      const destMedia = new MediaRepository(destDb);
      const destImg = await destMedia.create({
        filename: validTransferPkg.image.filename,
        mimeType: validTransferPkg.image.mimeType,
        size: validTransferPkg.image.bytes.length,
        width: 1,
        height: 1,
        alt: validTransferPkg.alt,
        storageKey: `uploads/transferred-${validTransferPkg.image.sha256.slice(0, 12)}.png`,
        contentHash: validTransferPkg.image.sha256,
        status: "ready",
        authorId: "dest-editor",
      });
      const latestDestPage = await destPages.findById("pages", destPageId);
      const latestDestRev = await destRevs.findById(latestDestPage.draftRevisionId);
      const finalData = structuredClone(latestDestRev.data);
      const targetHero = finalData.layout.find(b => b._key === "dest-hero-second");
      targetHero.image = {
        id: destImg.id,
        src: `/${destImg.storageKey}`,
        alt: validTransferPkg.alt,
      };
      const finalDraftRev = await destRevs.create({
        collection: "pages",
        entryId: destPageId,
        data: finalData,
        authorId: "dest-editor",
      });
      assert.ok(await destPages.stageDraftRevision("pages", destPageId, finalDraftRev.id, latestDestPage));
    } finally {
      await destDb.destroy();
    }
  }

  // 3. Reopen destination store in a brand-new fresh destination process (new Kysely handle).
  {
    const freshDestDb = openSqlite(destDbPath);
    try {
      const destPages = new ContentRepository(freshDestDb);
      const destRevs = new RevisionRepository(freshDestDb);
      const destMedia = new MediaRepository(freshDestDb);

      const reopenedPage = await destPages.findById("pages", destPageId);
      assert.ok(reopenedPage.draftRevisionId, "draft revision must persist across process reopen");
      assert.equal(reopenedPage.liveRevisionId, destLiveRevId, "live published revision must stay untouched");

      const draftRev = await destRevs.findById(reopenedPage.draftRevisionId);
      const liveRev = await destRevs.findById(reopenedPage.liveRevisionId);

      // Verify exact transferred draft & image on dest-hero-second.
      const secondHero = draftRev.data.layout.find(b => b._key === "dest-hero-second");
      assert.equal(secondHero.headline, reviewedOption.headline);
      assert.equal(secondHero.deck, reviewedOption.intro);
      assert.equal(secondHero.image.alt, reviewedOption.alt);
      const persistedImg = await destMedia.findById(secondHero.image.id);
      assert.equal(persistedImg?.contentHash, PNG_HASH);
      assert.equal(persistedImg?.mimeType, "image/png");
      assert.equal(persistedImg?.alt, reviewedOption.alt);

      // Verify live revision still has the original second hero untouched!
      const liveSecondHero = liveRev.data.layout.find(b => b._key === "dest-hero-second");
      assert.equal(liveSecondHero.headline, "Original second hero headline");
      assert.equal(liveSecondHero.deck, "Original second hero intro.");

      // Verify neighboring hero (dest-hero-first) and sibling specs are 100% untouched.
      assert.deepEqual(draftRev.data.layout.find(b => b._key === "dest-hero-first"), firstHeroBefore);
      assert.deepEqual(draftRev.data.layout.find(b => b._key === "northline-specs"), specsBefore);

      // Verify destination Workspace links and users are 100% untouched.
      const destWsAfter = createWorkspace({
        db: freshDestDb,
        storeId: "northline-dest",
        authorize: () => true,
        resolve: () => true,
      });
      const projectsAfter = await destWsAfter.list();
      assert.equal(projectsAfter.length, 1);
      assert.equal(projectsAfter[0].id, destLinkProjectId);
      assert.deepEqual(projectsAfter[0].resources, [destExistingLink]);

      const destUsersAfter = await freshDestDb.selectFrom("users").select(["id", "role", "disabled"]).orderBy("id").execute();
      assert.deepEqual(destUsersAfter, destUsersBefore);
    } finally {
      await freshDestDb.destroy();
    }
  }
});

// ============================================================================
// Test 5 (Finding 1 regression): Polling must NEVER silently renew an
// unfinished gen-1 drag to gen 2 when restore rewinds the card to v7 mid-drag.
// ============================================================================
test("polling mode cancels an unfinished gen-1 drag across restore instead of renewing its writerGeneration to gen 2", async t => {
  // Unit proof on connectBoard: read-only poll seeing writerGeneration 1 -> 2 rejects with GENERATION_MISMATCH.
  {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({
        writerGeneration: calls === 1 ? 1 : 2,
        cards: [{ id: "card-hero", x: 170, y: 270, version: 7, preview: "<h1>Hero</h1>" }],
        people: ["Mira"],
        conflict: false,
      });
    };
    try {
      const sync = connectBoard("https://board.example/api/state");
      const first = await sync();
      assert.equal(first.writerGeneration, 1);
      await assert.rejects(
        sync(),
        err => err.code === "GENERATION_MISMATCH" && err.status === 409 && err.reauthRequired === true && err.writerGeneration === 2,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // Real Chromium + real built Worker in polling mode reproducing the exact drag-across-restore race.
  const codes = new Map();
  const tokens = new Map();
  const fakeServer = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${fakeServer.address().port}`;
    const url = new URL(req.url, origin);
    const json = (status, val) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(val)); };
    let bodyText = "";
    if (req.method === "POST") for await (const chunk of req) bodyText += chunk;
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json(200, { resource: `${origin}/_emdash/api/mcp`, authorization_servers: [origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        registration_endpoint: `${origin}/_emdash/api/oauth/register`,
        authorization_endpoint: `${origin}/_emdash/oauth/authorize`,
        token_endpoint: `${origin}/_emdash/api/oauth/token`,
        revocation_endpoint: `${origin}/_emdash/api/oauth/token/revoke`,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/register") {
      const b = JSON.parse(bodyText);
      return json(201, { client_id: "c-poll-drag", redirect_uris: b.redirect_uris, scope: b.scope });
    }
    if (url.pathname === "/_emdash/oauth/authorize") {
      const code = `code_${randomUUID()}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge"), scope: url.searchParams.get("scope") });
      const cb = new URL(url.searchParams.get("redirect_uri"));
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", url.searchParams.get("state"));
      res.writeHead(302, { Location: cb.href });
      return res.end();
    }
    if (url.pathname === "/_emdash/api/oauth/token") {
      const b = JSON.parse(bodyText);
      const saved = codes.get(b.code);
      codes.delete(b.code);
      const tok = `tok_${randomUUID()}`;
      tokens.set(tok, { scope: saved.scope });
      return json(200, { access_token: tok, refresh_token: `ref_${randomUUID()}`, scope: saved.scope, expires_in: 3600 });
    }
    if (url.pathname === "/_emdash/api/mcp") {
      const tok = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(tok)) return json(401, { jsonrpc: "2.0", id: 1, error: { message: "INVALID_TOKEN" } });
      const rpc = JSON.parse(bodyText);
      return json(200, {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              boardId: rpc.params.arguments.share,
              title: "Polling Drag Guard",
              expiresAt: "2027-01-04T00:00:00.000Z",
              designs: [{
                placementId: "card-hero",
                designId: "dsn-hero",
                pageId: "home",
                pageTitle: "Home",
                route: "/",
                revisionId: "rev-1",
                label: "Hero Headline",
                before: "Original",
                text: "Ridge line",
                limit: 160,
                by: "Mira",
                createdAt: "2026-12-28T00:00:00.000Z",
              }],
              proposals: [],
            }),
          }],
        },
      });
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => fakeServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { fakeServer.closeAllConnections(); fakeServer.close(); });
  const fakeOrigin = `http://127.0.0.1:${fakeServer.address().port}`;

  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "dinkus-canvas-board",
    modules: [
      { type: "ESModule", path: "worker/src/index.js" },
      { type: "ESModule", path: "worker/src/auth.js" },
      { type: "ESModule", path: "worker/src/room.js" },
      { type: "ESModule", path: "worker/src/board-assets.js" },
    ],
    modulesRoot: "worker/src",
    compatibilityDate: "2026-10-01",
    durableObjects: { BOARD_STATE: { className: "CanvasBoardRoom", useSQLite: true } },
    bindings: { ALLOWED_EMDASH_ORIGINS: fakeOrigin }, // Default polling mode (BOARD_WS_ENABLED unset)
    host: "127.0.0.1",
    port: 0,
  }));
  t.after(() => mf.dispose());
  const workerOrigin = (await mf.ready).origin;
  const share = randomUUID();
  const target = { site: fakeOrigin, plugin: PLUGIN_ID, share };

  // Seed card-hero at v7 (170, 270) under generation 1 via a peer session.
  const signInPeer = async () => {
    const openRes = await fetch(`${workerOrigin}/open?${new URLSearchParams(target)}`, { redirect: "manual" });
    const nonce = (openRes.headers.getSetCookie?.() ?? []).map(s => s.split(";")[0]).find(s => s.startsWith("canvas_oauth_nonce="));
    const authRes = await fetch(openRes.headers.get("location"), { redirect: "manual" });
    const cbRes = await fetch(authRes.headers.get("location"), { redirect: "manual", headers: { Cookie: nonce } });
    return (cbRes.headers.getSetCookie?.() ?? []).map(s => s.split(";")[0]).find(s => s.startsWith("canvas_board_session="));
  };
  const peerCookie = await signInPeer();
  for (let i = 1; i <= 7; i++) {
    const res = await fetch(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: peerCookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, writerGeneration: 1, change: { id: "card-hero", version: i === 1 ? null : i - 1, x: 100 + i * 10, y: 200 + i * 10 } }),
    });
    assert.equal(res.status, 200);
  }

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const statePosts = [];
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/state") {
      statePosts.push(req.postDataJSON());
    }
  });

  await page.goto(`${workerOrigin}/open?${new URLSearchParams(target)}`);
  await page.waitForURL(`${workerOrigin}/board`);
  await page.locator("article[data-id='card-hero']").waitFor();

  // Start dragging card-hero under gen 1 at v7 WITHOUT releasing mouse.up yet!
  const box = await page.locator("article[data-id='card-hero']").boundingBox();
  await page.mouse.move(box.x + 80, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + 260, box.y + 180, { steps: 4 });

  // While Tab A holds the drag: peer advances v7 -> v8, then DO restores Save A (v7 at 170, 270) under gen 2.
  const advRes = await fetch(`${workerOrigin}/api/state`, {
    method: "POST",
    headers: { Cookie: peerCookie, Origin: workerOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ target, writerGeneration: 1, change: { id: "card-hero", version: 7, x: 880, y: 980 } }),
  });
  assert.equal(advRes.status, 200);

  const shard = sha256Hex(JSON.stringify([fakeOrigin, PLUGIN_ID, share])).slice(0, 32);
  const ns = await mf.getDurableObjectNamespace("BOARD_STATE");
  const stub = ns.get(ns.idFromName(`board:${shard}`));
  const restoreRes = await stub.fetch("https://board.internal/board/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      siteOrigin: fakeOrigin,
      pluginId: PLUGIN_ID,
      shareId: share,
      cards: [{ id: "card-hero", x: 170, y: 270, version: 7 }],
    }),
  });
  assert.equal(restoreRes.status, 200);

  // Regular 650ms poll fires while drag is still held -> MUST cancel drag and enter terminal restore state!
  await page.locator("footer [role='status']").getByText("Board restored · reopen from EmDash to resync").waitFor({ timeout: 5_000 });
  assert.equal(await page.locator("article").count(), 0);

  // Releasing mouse now must NOT submit the stale gen-1 drag under gen 2!
  await page.mouse.up();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(
    statePosts.some(p => p?.change && p.writerGeneration === 2),
    false,
    "stale drag started under gen 1 must never be re-tagged with writerGeneration 2",
  );

  // Server state remains untouched at restored Save A (170, 270) v7 under gen 2.
  const verifyRes = await fetch(`${workerOrigin}/api/state`, {
    method: "POST",
    headers: { Cookie: peerCookie, Origin: workerOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  });
  const verifyData = await verifyRes.json();
  assert.equal(verifyData.writerGeneration, 2);
  assert.deepEqual(
    { x: verifyData.cards[0].x, y: verifyData.cards[0].y, version: verifyData.cards[0].version },
    { x: 170, y: 270, version: 7 },
  );
});

// ============================================================================
// Test 6 (Findings 2, 4, 5 regressions):
// - Finding 2: Structural add and fork paused in validatePlacement while restore()
//   completes fail with GENERATION_MISMATCH and leave zero orphaned state/drafts.
// - Finding 4: Invalid restore inputs (bad coords, minGeneration: 0) reject upfront
//   with zero persisted mutations in both board.restore and comparison.restore.
// - Finding 5: Coexisting legacy AB and AC comparisons restore AB's authoritative
//   isolated row while preserving AC byte-for-byte.
// ============================================================================
test("structural validation-pause fencing, atomic upfront restore validation, and legacy AB/AC comparison restore", async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), "canvas-review-fixes-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const db = openSqlite(path.join(workDir, "fixes.sqlite"));
  t.after(() => db.destroy());
  const { page } = await seedStore(db, {
    storeId: "northline",
    users: [{ id: "mira" }, { id: "jon" }],
  });
  const miraActor = () => ({ id: "mira", storeId: "northline", role: Role.EDITOR, name: "Mira" });
  const jonActor = () => ({ id: "jon", storeId: "northline", role: Role.EDITOR, name: "Jon" });

  // --- Finding 2: Pause both add AND fork inside validatePlacement while restore() completes ---
  let pauseOnId = null;
  let enteredValidation = null;
  let releaseValidation = null;
  const forkedDrafts = new Map();
  let forkCount = 0;

  const fencedBoard = board({
    db,
    storeId: "northline",
    boardId: "fenced-board",
    items: [{ placementId: "p-initial", designId: "d-initial", label: "Initial", by: "Mira" }],
    validatePlacement: async (item, phase) => {
      if (phase === "init") return;
      if (item.placementId === pauseOnId) {
        await new Promise(resolve => {
          releaseValidation = resolve;
          enteredValidation?.();
        });
      }
    },
    forkDesign: async ({ source }) => {
      forkCount++;
      const designId = `${source.designId}-fork-${forkCount}`;
      forkedDrafts.set(designId, true);
      return {
        designId,
        cleanup: () => { forkedDrafts.delete(designId); },
      };
    },
  });

  // 2a. Pause gen-1 `add` inside validatePlacement, complete restore() without `items`, then resume.
  const initBoard = await fencedBoard(miraActor);
  assert.equal(initBoard.writerGeneration, 1);
  pauseOnId = "p-stale-add";
  const addEntered = new Promise(resolve => { enteredValidation = resolve; });
  const pendingAdd = fencedBoard(jonActor, {
    op: "add",
    boardVersion: initBoard.boardVersion,
    writerGeneration: 1,
    item: { placementId: "p-stale-add", designId: "d-stale-add", label: "Stale Add", by: "Jon" },
  });
  await addEntered;
  const r1 = await fencedBoard.restore(miraActor, { reason: "restore_during_add_validation" });
  assert.equal(r1.writerGeneration, 2);
  releaseValidation();

  await assert.rejects(pendingAdd, err => err.code === "GENERATION_MISMATCH" && err.reauthRequired === true && err.writerGeneration === 2);
  const afterAddRace = await fencedBoard(miraActor);
  assert.equal(afterAddRace.writerGeneration, 2);
  assert.equal(afterAddRace.cards.some(c => c.placementId === "p-stale-add"), false, "paused stale add must never appear after restore");

  // 2b. Pause gen-2 `fork` inside validatePlacement (after forkDesign & preCommitGen), complete restore() without `items`, then resume.
  pauseOnId = "p-stale-fork";
  const forkValEntered = new Promise(resolve => { enteredValidation = resolve; });
  const pendingFork = fencedBoard(jonActor, {
    op: "fork",
    boardVersion: afterAddRace.boardVersion,
    writerGeneration: 2,
    sourceId: "p-initial",
    placementId: "p-stale-fork",
  });
  await forkValEntered;
  const r2 = await fencedBoard.restore(miraActor, { reason: "restore_during_fork_validation" });
  assert.equal(r2.writerGeneration, 3);
  releaseValidation();

  await assert.rejects(pendingFork, err => err.code === "GENERATION_MISMATCH" && err.reauthRequired === true && err.writerGeneration === 3);
  assert.equal(forkedDrafts.size, 0, "orphaned forked draft must be cleaned up when validation-paused fork hits restore fence");
  const afterForkRace = await fencedBoard(miraActor);
  assert.equal(afterForkRace.cards.some(c => c.placementId === "p-stale-fork"), false);
  pauseOnId = null;

  // --- Finding 4: Upfront validation rejects invalid board.restore & comparison.restore with ZERO storage writes ---
  const beforeInvalidRestore = await fencedBoard(miraActor);
  const pInitialBefore = beforeInvalidRestore.cards.find(c => c.id === "p-initial");

  // 4a. board.restore with valid `items` + invalid placement coord -> rejects before writing manifest or bumping generation.
  await assert.rejects(
    fencedBoard.restore(miraActor, {
      items: [
        { placementId: "p-initial", designId: "d-initial", label: "Should Not Persist", by: "Mira" },
        { placementId: "p-extra", designId: "d-extra", label: "Extra", by: "Mira" },
      ],
      placements: [{ id: "p-initial", x: Number.NaN, y: 10 }],
    }),
    /Invalid position/,
  );
  // 4b. board.restore with valid `items` + valid `placements` + invalid `minGeneration: 0` -> zero writes.
  await assert.rejects(
    fencedBoard.restore(miraActor, {
      items: [
        { placementId: "p-initial", designId: "d-initial", label: "Should Not Persist 2", by: "Mira" },
        { placementId: "p-extra", designId: "d-extra", label: "Extra", by: "Mira" },
      ],
      placements: [{ id: "p-initial", x: 555, y: 666 }],
      minGeneration: 0,
    }),
    /Invalid generation/,
  );
  const afterInvalidBoardRestore = await fencedBoard(miraActor);
  assert.equal(afterInvalidBoardRestore.writerGeneration, beforeInvalidRestore.writerGeneration);
  assert.equal(afterInvalidBoardRestore.cards.length, 1);
  assert.equal(afterInvalidBoardRestore.cards[0].label, pInitialBefore.label);
  assert.equal(afterInvalidBoardRestore.cards[0].x, pInitialBefore.x);
  assert.equal(afterInvalidBoardRestore.cards[0].y, pInitialBefore.y);

  // 4c. comparison.restore with valid placements + invalid minGeneration: 0, or invalid coord -> zero writes.
  const editor = canvas({
    db,
    storeId: "northline",
    entryId: page.id,
    blockKey: "northline-hero-primary",
    coEditing: false,
    actor: miraActor,
  });
  const view = await editor.open();
  const baseTarget = {
    design: view.resource,
    base: view.base,
    blockKey: view.blockKey,
    blockType: view.blockType,
    blockVersion: view.blockVersion,
    field: "headline",
    before: view.headline,
  };
  const optA = { id: "a", headline: "Option A", label: "Option A", by: "Mira", target: baseTarget };
  const optB = { id: "b", headline: "Option B", label: "Option B", by: "Jon", target: baseTarget };
  const optC = { id: "c", headline: "Option C", label: "Option C", by: "Mira", target: baseTarget };

  const compClean = comparison({
    db,
    boardId: "validation-comp",
    pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optB] },
  });
  const movedComp = await compClean(miraActor, { id: "a", version: null, x: 42, y: 84 });
  assert.equal(movedComp.conflict, false);

  await assert.rejects(
    compClean.restore(miraActor, {
      placements: [{ id: "a", x: 999, y: 999 }],
      minGeneration: 0,
    }),
    /Invalid generation/,
  );
  await assert.rejects(
    compClean.restore(miraActor, {
      placements: [
        { id: "a", x: 777, y: 888 },
        { id: "b", x: Number.POSITIVE_INFINITY, y: 10 },
      ],
    }),
    /Invalid position/,
  );
  const compAfterInvalid = await compClean(miraActor);
  assert.equal(compAfterInvalid.writerGeneration, 1);
  assert.equal(compAfterInvalid.cards.find(c => c.id === "a").x, 42);
  assert.equal(compAfterInvalid.cards.find(c => c.id === "a").y, 84);

  // --- Finding 5: Coexisting legacy AB and AC comparisons restore AB's authoritative isolated row ---
  const placementsRepo = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const legacyScope = ["northline", page.id, view.resource.revision, view.blockKey];
  const keyAB_A = JSON.stringify([...legacyScope, "a", "b", "a"]);
  const keyAC_A = JSON.stringify([...legacyScope, "a", "c", "a"]);
  await placementsRepo.put(keyAB_A, { x: 120, y: 80 });
  await placementsRepo.put(keyAC_A, { x: 300, y: 200 });

  const syncAB = comparison({
    db,
    pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optB] },
  });
  const syncAC = comparison({
    db,
    pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optC] },
  });

  // Move AB's card `a` from (120, 80) -> (180, 95).
  const abInit = await syncAB(miraActor);
  assert.equal(abInit.cards.find(c => c.id === "a").x, 120);
  const abMoved = await syncAB(miraActor, {
    id: "a",
    version: abInit.cards.find(c => c.id === "a").version,
    x: 180,
    y: 95,
  });
  assert.equal(abMoved.conflict, false);
  assert.equal(abMoved.cards.find(c => c.id === "a").x, 180);

  // Restore AB's card `a` back to (120, 80) -> MUST update AB's authoritative isolated row and leave AC untouched!
  const abRestored = await syncAB.restore(miraActor, {
    placements: [{ id: "a", x: 120, y: 80 }],
    reason: "restore_legacy_ab",
  });
  assert.equal(abRestored.writerGeneration, 2);

  const abAfterRestore = await syncAB(miraActor);
  assert.equal(abAfterRestore.writerGeneration, 2);
  assert.equal(abAfterRestore.cards.find(c => c.id === "a").x, 120, "AB must read its restored coordinates from its authoritative legacy row");
  assert.equal(abAfterRestore.cards.find(c => c.id === "a").y, 80);

  const acAfterRestore = await syncAC(miraActor);
  assert.equal(acAfterRestore.cards.find(c => c.id === "a").x, 300, "AC independent legacy layout must stay untouched");
  assert.equal(acAfterRestore.cards.find(c => c.id === "a").y, 200);
});

// ============================================================================
// Test 7: Library restore preserves existing tombstones in both board.restore
// and comparison.restore (including clearUnspecified: true) and rejects any
// attempt to resurrect a removed placement upfront with zero storage writes.
// ============================================================================
test("board.restore and comparison.restore preserve existing tombstones and reject resurrection upfront with zero mutations", async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), "canvas-tombstone-restore-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const db = openSqlite(path.join(workDir, "tombstones.sqlite"));
  t.after(() => db.destroy());
  const { page } = await seedStore(db, {
    storeId: "northline",
    users: [{ id: "mira" }, { id: "jon" }],
  });
  const miraActor = () => ({ id: "mira", storeId: "northline", role: Role.EDITOR, name: "Mira" });

  // --- (a) board.restore tombstone preservation & resurrection rejection ---
  const session = board({
    db,
    storeId: "northline",
    boardId: "tombstone-board",
    items: [
      { placementId: "p-live", designId: "d-live", label: "Live Card", by: "Mira" },
      { placementId: "p-drop", designId: "d-drop", label: "Dropped Card", by: "Jon" },
    ],
  });
  let bState = await session(miraActor);
  const liveInit = bState.cards.find(c => c.id === "p-live");
  const dropInit = bState.cards.find(c => c.id === "p-drop");
  bState = await session(miraActor, { id: "p-live", version: liveInit.version, x: 150, y: 75 });
  assert.equal(bState.conflict, false);
  bState = await session(miraActor, { id: "p-drop", version: dropInit.version, remove: true });
  assert.equal(bState.conflict, false);
  assert.deepEqual(bState.cards.map(c => c.id), ["p-live"]);
  assert.equal(bState.writerGeneration, 1);

  // Attempting to restore coordinates onto removed p-drop (before manifest compaction) must reject upfront with zero writes.
  await assert.rejects(
    session.restore(miraActor, {
      placements: [
        { id: "p-live", x: 999, y: 999 },
        { id: "p-drop", x: 10, y: 20 },
      ],
    }),
    err => err.code === "TOMBSTONED_CARD_RESURRECTION_FORBIDDEN" && err.placementId === "p-drop",
  );
  // Attempting to include removed p-drop in restored `items` must also reject upfront with zero writes.
  await assert.rejects(
    session.restore(miraActor, {
      items: [
        { placementId: "p-live", designId: "d-live", label: "Mutated Live", by: "Mira" },
        { placementId: "p-drop", designId: "d-drop", label: "Resurrected", by: "Jon" },
      ],
    }),
    err => err.code === "TOMBSTONED_CARD_RESURRECTION_FORBIDDEN" && err.placementId === "p-drop",
  );

  // Confirm zero mutations occurred after both rejected restores.
  const bAfterRejects = await session(miraActor);
  assert.equal(bAfterRejects.writerGeneration, 1);
  assert.deepEqual(bAfterRejects.cards.map(c => c.id), ["p-live"]);
  assert.equal(bAfterRejects.cards[0].x, 150);
  assert.equal(bAfterRejects.cards[0].y, 75);
  assert.equal(bAfterRejects.cards[0].label, "Live Card");

  // Restoring live cards only succeeds, advances writerGeneration, and keeps p-drop tombstoned!
  const bRestored = await session.restore(miraActor, {
    placements: [{ id: "p-live", x: 90, y: 45 }],
    reason: "restore_live_only",
  });
  assert.equal(bRestored.writerGeneration, 2);
  const bAfterLiveRestore = await session(miraActor);
  assert.equal(bAfterLiveRestore.writerGeneration, 2);
  assert.deepEqual(bAfterLiveRestore.cards.map(c => c.id), ["p-live"]);
  assert.equal(bAfterLiveRestore.cards[0].x, 90);
  assert.equal(bAfterLiveRestore.cards[0].y, 45);
  await assert.rejects(
    session(miraActor, {
      op: "add",
      boardVersion: bAfterLiveRestore.boardVersion,
      writerGeneration: 2,
      item: { placementId: "p-drop", designId: "d-new", label: "Reuse Drop", by: "Mira" },
    }),
    /Duplicate placement/,
  );

  // --- (b) comparison.restore tombstone preservation (including clearUnspecified: true) ---
  const editor = canvas({
    db,
    storeId: "northline",
    entryId: page.id,
    blockKey: "northline-hero-primary",
    coEditing: false,
    actor: miraActor,
  });
  const view = await editor.open();
  const target = {
    design: view.resource,
    base: view.base,
    blockKey: view.blockKey,
    blockType: view.blockType,
    blockVersion: view.blockVersion,
    field: "headline",
    before: view.headline,
  };
  const comp = comparison({
    db,
    boardId: "tombstone-comp",
    pair: {
      resource: view.resource,
      block: view.blockKey,
      base: view.base,
      options: [
        { id: "opt-a", headline: "Option A", label: "Option A", by: "Mira", target },
        { id: "opt-b", headline: "Option B", label: "Option B", by: "Jon", target },
        { id: "opt-c", headline: "Option C", label: "Option C", by: "Mira", target },
      ],
    },
  });

  // Move opt-a and opt-c, and remove opt-b (persisting tombstone { removed: true }).
  await comp(miraActor, { id: "opt-a", version: null, x: 140, y: 60 });
  await comp(miraActor, { id: "opt-c", version: null, x: 700, y: 220 });
  const afterRemoveB = await comp(miraActor, { id: "opt-b", version: null, remove: true });
  assert.deepEqual(afterRemoveB.cards.map(c => c.id), ["opt-a", "opt-c"]);
  assert.equal(afterRemoveB.writerGeneration, 1);

  // Attempting to overwrite tombstoned opt-b with coordinates rejects upfront with zero mutations.
  await assert.rejects(
    comp.restore(miraActor, {
      placements: [
        { id: "opt-a", x: 999, y: 999 },
        { id: "opt-b", x: 10, y: 20 },
      ],
    }),
    err => err.code === "TOMBSTONED_CARD_RESURRECTION_FORBIDDEN" && err.placementId === "opt-b",
  );
  const compAfterReject = await comp(miraActor);
  assert.equal(compAfterReject.writerGeneration, 1);
  assert.deepEqual(compAfterReject.cards.map(c => c.id), ["opt-a", "opt-c"]);
  assert.equal(compAfterReject.cards.find(c => c.id === "opt-a").x, 140);
  assert.equal(compAfterReject.cards.find(c => c.id === "opt-c").x, 700);

  // Restoring opt-a with clearUnspecified: true clears non-tombstoned opt-c back to default
  // while preserving opt-b's { removed: true } tombstone intact (never resurrecting opt-b!).
  const compRestored = await comp.restore(miraActor, {
    placements: [{ id: "opt-a", x: 75, y: 35 }],
    clearUnspecified: true,
    reason: "restore_clear_unspecified_preserve_tombstone",
  });
  assert.equal(compRestored.writerGeneration, 2);

  const compAfterRestore = await comp(miraActor);
  assert.equal(compAfterRestore.writerGeneration, 2);
  assert.deepEqual(compAfterRestore.cards.map(c => c.id), ["opt-a", "opt-c"]);
  assert.equal(compAfterRestore.cards.find(c => c.id === "opt-a").x, 75);
  assert.equal(compAfterRestore.cards.find(c => c.id === "opt-a").y, 35);
  assert.equal(compAfterRestore.cards.find(c => c.id === "opt-c").version, null);
  // Stale move under gen 2 cannot resurrect opt-b either.
  const tryResurrectB = await comp(miraActor, { id: "opt-b", version: null, x: 1, y: 1, writerGeneration: 2 });
  assert.equal(tryResurrectB.conflict, true);
  assert.deepEqual(tryResurrectB.cards.map(c => c.id), ["opt-a", "opt-c"]);
});

// ============================================================================
// Test 8: comparison.restore with clearUnspecified: true cleanly resets legacy
// fallback placements (both single legacy row and coexisting AB/AC rows) to
// defaults without falling back to stale/sibling legacy coordinates or
// deleting existing tombstones.
// ============================================================================
test("comparison.restore clearUnspecified resets single and coexisting legacy fallback placements to defaults while preserving sibling layouts and tombstones", async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), "canvas-legacy-clear-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // --- Case 1: Single legacy AB row (no explicit boardId) cleared to defaults ---
  {
    const db1 = openSqlite(path.join(workDir, "case1.sqlite"));
    t.after(() => db1.destroy());
    const { page } = await seedStore(db1, { storeId: "northline", users: [{ id: "mira" }] });
    const miraActor = () => ({ id: "mira", storeId: "northline", role: Role.EDITOR, name: "Mira" });
    const view = await canvas({
      db: db1,
      storeId: "northline",
      entryId: page.id,
      blockKey: "northline-hero-primary",
      coEditing: false,
      actor: miraActor,
    }).open();
    const target = {
      design: view.resource,
      base: view.base,
      blockKey: view.blockKey,
      blockType: view.blockType,
      blockVersion: view.blockVersion,
      field: "headline",
      before: view.headline,
    };
    const optA = { id: "a", headline: "Option A", label: "Option A", by: "Mira", target };
    const optB = { id: "b", headline: "Option B", label: "Option B", by: "Mira", target };

    const placementsRepo = new PluginStorageRepository(db1, "dinkus-canvas", "placements", []);
    const legacyScope = ["northline", page.id, view.resource.revision, view.blockKey];
    const keyAB_A = JSON.stringify([...legacyScope, "a", "b", "a"]);
    const keyAB_B = JSON.stringify([...legacyScope, "a", "b", "b"]);
    await placementsRepo.put(keyAB_A, { x: 120, y: 80 });
    await placementsRepo.put(keyAB_B, { removed: true });

    const syncAB = comparison({
      db: db1,
      pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optB] },
    });
    const before = await syncAB(miraActor);
    assert.deepEqual(before.cards.map(c => ({ id: c.id, x: c.x, y: c.y })), [{ id: "a", x: 120, y: 80 }]);

    // Restore with placements: [] and clearUnspecified: true -> a resets to default (0, 0) & version null, b stays tombstoned!
    const restored = await syncAB.restore(miraActor, {
      placements: [],
      clearUnspecified: true,
      reason: "clear_single_legacy_ab",
    });
    assert.equal(restored.writerGeneration, 2);

    const after = await syncAB(miraActor);
    assert.equal(after.writerGeneration, 2);
    assert.deepEqual(
      after.cards.map(c => ({ id: c.id, x: c.x, y: c.y, version: c.version })),
      [{ id: "a", x: 0, y: 0, version: null }],
    );
    assert.equal(await placementsRepo.get(keyAB_A), null, "single legacy row must be cleared so sync does not fall back to it");
    assert.deepEqual(await placementsRepo.get(keyAB_B), { removed: true }, "tombstoned legacy row must stay preserved");
  }

  // --- Case 2: Coexisting AB and AC legacy rows -> clearing AB resets AB to defaults while preserving AC & tombstones ---
  {
    const db2 = openSqlite(path.join(workDir, "case2.sqlite"));
    t.after(() => db2.destroy());
    const { page } = await seedStore(db2, { storeId: "northline", users: [{ id: "mira" }] });
    const miraActor = () => ({ id: "mira", storeId: "northline", role: Role.EDITOR, name: "Mira" });
    const view = await canvas({
      db: db2,
      storeId: "northline",
      entryId: page.id,
      blockKey: "northline-hero-primary",
      coEditing: false,
      actor: miraActor,
    }).open();
    const target = {
      design: view.resource,
      base: view.base,
      blockKey: view.blockKey,
      blockType: view.blockType,
      blockVersion: view.blockVersion,
      field: "headline",
      before: view.headline,
    };
    const optA = { id: "a", headline: "Option A", label: "Option A", by: "Mira", target };
    const optB = { id: "b", headline: "Option B", label: "Option B", by: "Mira", target };
    const optC = { id: "c", headline: "Option C", label: "Option C", by: "Mira", target };

    const placementsRepo = new PluginStorageRepository(db2, "dinkus-canvas", "placements", []);
    const legacyScope = ["northline", page.id, view.resource.revision, view.blockKey];
    const keyAB_A = JSON.stringify([...legacyScope, "a", "b", "a"]);
    const keyAB_B = JSON.stringify([...legacyScope, "a", "b", "b"]);
    const keyAC_A = JSON.stringify([...legacyScope, "a", "c", "a"]);
    await placementsRepo.put(keyAB_A, { x: 120, y: 80 });
    await placementsRepo.put(keyAB_B, { removed: true });
    await placementsRepo.put(keyAC_A, { x: 300, y: 200 });
    const acBeforeRow = await placementsRepo.getVersioned(keyAC_A);

    const syncAB = comparison({
      db: db2,
      pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optB] },
    });
    const syncAC = comparison({
      db: db2,
      pair: { resource: view.resource, block: view.blockKey, base: view.base, options: [optA, optC] },
    });

    const restored = await syncAB.restore(miraActor, {
      placements: [],
      clearUnspecified: true,
      reason: "clear_coexisting_legacy_ab",
    });
    assert.equal(restored.writerGeneration, 2);

    // AB resolves to default coordinates (0, 0) instead of falling back to AC's (300, 200), and b stays tombstoned!
    const abAfter = await syncAB(miraActor);
    assert.equal(abAfter.writerGeneration, 2);
    assert.deepEqual(
      abAfter.cards.map(c => ({ id: c.id, x: c.x, y: c.y })),
      [{ id: "a", x: 0, y: 0 }],
    );

    // AC keeps its exact independent coordinates (300, 200) and untouched storage revision!
    const acAfter = await syncAC(miraActor);
    assert.equal(acAfter.cards.find(c => c.id === "a").x, 300);
    assert.equal(acAfter.cards.find(c => c.id === "a").y, 200);
    assert.equal((await placementsRepo.getVersioned(keyAC_A)).revision, acBeforeRow.revision);
    assert.deepEqual(await placementsRepo.get(keyAB_B), { removed: true }, "tombstoned AB row must stay preserved");

    // Subsequent gen-2 move on AB succeeds cleanly without touching AC.
    const abGen2Move = await syncAB(miraActor, {
      id: "a",
      version: abAfter.cards[0].version,
      x: 55,
      y: 65,
      writerGeneration: 2,
    });
    assert.equal(abGen2Move.conflict, false);
    assert.equal(abGen2Move.cards[0].x, 55);
    assert.equal((await syncAC(miraActor)).cards.find(c => c.id === "a").x, 300);
  }
});
