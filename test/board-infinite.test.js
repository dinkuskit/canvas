import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely } from "kysely";
import { createDialect } from "emdash/db/sqlite";
import { PluginStorageRepository } from "emdash";
import { board, boardStorageKey, comparison } from "../src/board/session.js";
import { boardHost, projectBoard } from "../src/board/host.js";
import { alternatives } from "./board/http.js";
import { projects } from "./board/projects.js";
import { store } from "./helpers/store.js";

test("comparison supports safe empty state (0 designs) and 1..N without moving existing cards", async t => {
  const { db, connect, user, page } = await store(t);
  const basePair = await alternatives(connect, page);
  const mira = () => ({ ...user, name: "Mira" });

  // Safe empty state: 0 designs
  const emptySync = comparison({ db, pair: { ...basePair, options: [] } });
  const emptyState = await emptySync(mira);
  assert.deepEqual(emptyState.cards, []);
  assert.equal(emptyState.conflict, false);
  assert.equal(emptyState.current, true);
  assert.deepEqual(emptyState.people, ["Mira"]);
  await assert.rejects(emptySync(mira, { id: "weekend", version: null, x: 10, y: 20 }), /Unknown placement/);

  // 2 options A and B; move A to (120, 80) and B to (640, 140)
  const pairAB = {
    ...basePair,
    options: [
      { id: "opt-a", label: "Home A", by: "Mira", headline: "Midnight Sale — 20% off camp mugs" },
      { id: "opt-b", label: "Home B", by: "Jon", headline: "Black Friday field gear, ready now" },
    ],
  };
  const syncAB = comparison({ db, pair: pairAB });
  const movedA = await syncAB(mira, { id: "opt-a", version: null, x: 120, y: 80 });
  assert.equal(movedA.conflict, false);
  const movedB = await syncAB(mira, { id: "opt-b", version: null, x: 640, y: 140 });
  assert.equal(movedB.conflict, false);
  const cardA = movedB.cards.find(c => c.id === "opt-a");
  const cardB = movedB.cards.find(c => c.id === "opt-b");
  assert.equal(cardA.x, 120);
  assert.equal(cardA.y, 80);
  assert.equal(cardB.x, 640);
  assert.equal(cardB.y, 140);

  // Verify placement coordinates are stored under [boardId, placementId] (NOT ordered pair keys)
  const storage = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const storedRows = (await storage.query({ limit: 50 })).items;
  assert.equal(storedRows.length, 2);
  for (const row of storedRows) {
    const parsed = JSON.parse(row.id);
    assert.equal(parsed.length, 2);
    assert.ok(Array.isArray(parsed[0]));
    assert.ok(["opt-a", "opt-b"].includes(parsed[1]));
    assert.equal(parsed[0].includes("opt-a"), false);
    assert.equal(parsed[0].includes("opt-b"), false);
  }

  // Add 3rd homepage variant C without moving A (120, 80) or B (640, 140)
  const pairABC = {
    ...pairAB,
    options: [
      ...pairAB.options,
      { id: "opt-c", label: "Home C", by: "Sora", headline: "Weekend packs built for winter trails" },
    ],
  };
  const syncABC = comparison({ db, pair: pairABC });
  const stateABC = await syncABC(mira);
  assert.equal(stateABC.cards.length, 3);
  assert.deepEqual(
    stateABC.cards.map(({ id, x, y, version }) => ({ id, x, y, version })),
    [
      { id: "opt-a", x: 120, y: 80, version: cardA.version },
      { id: "opt-b", x: 640, y: 140, version: cardB.version },
      { id: "opt-c", x: 1040, y: 0, version: null },
    ],
  );

  // Saved projectComparison supports 0 and 3 options cleanly
  const ws = projects(db, () => true, async ref => !!(await connect().open(ref)));
  const emptyProject = await ws.create("Empty board project");
  const threeProject = await ws.create("Three variant project");
  const origin = "https://board.example";
  const req = change => new Request(origin, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  });

  const emptyBoard = projectBoard({
    origin, db, projectId: emptyProject, resource: basePair.resource,
    workspace: () => ws, member: () => mira(),
  });
  await emptyBoard.save(req(), { ...basePair, options: [] }, {});
  const reopenedEmpty = await (await emptyBoard.handle(req())).json();
  assert.deepEqual(reopenedEmpty.cards, []);

  const threeBoard = projectBoard({
    origin, db, projectId: threeProject, resource: basePair.resource,
    workspace: () => ws, member: () => mira(),
  });
  await threeBoard.save(req(), pairABC, {
    "opt-a": "<h1>Home A</h1>",
    "opt-b": "<h1>Home B</h1>",
    "opt-c": "<h1>Home C</h1>",
  });
  const reopenedThree = await (await threeBoard.handle(req())).json();
  assert.equal(reopenedThree.cards.length, 3);
  assert.equal((await threeBoard.option(req(), "opt-c")).headline, "Weekend packs built for winter trails");
});

test("legacy AB placement key fallback reopens exact (120, 80) across AB, BA, AC, and ABC", async t => {
  const { db, connect, user, page } = await store(t);
  const basePair = await alternatives(connect, page);
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });

  // Seed legacy ordered-pair key [...placementScope, "a", "b", "a"] directly in storage
  const storage = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const legacyScope = ["demo", page.id, basePair.resource.revision];
  const legacyKeyA = JSON.stringify([...legacyScope, "a", "b", "a"]);
  const legacyKeyB = JSON.stringify([...legacyScope, "a", "b", "b"]);
  await storage.put(legacyKeyA, { x: 120, y: 80 });
  await storage.put(legacyKeyB, { x: 580, y: 40 });
  const legacyRevA = (await storage.getVersioned(legacyKeyA)).revision;

  const optA = { id: "a", label: "Variant A", by: "Mira", headline: "Midnight Sale — Camp Essentials" };
  const optB = { id: "b", label: "Variant B", by: "Jon", headline: "Black Friday Trail Drop" };
  const optC = { id: "c", label: "Variant C", by: "Sora", headline: "Winter Layers — Save 20%" };

  for (const [label, options] of [
    ["AB", [optA, optB]],
    ["BA", [optB, optA]],
    ["AC", [optA, optC]],
    ["ABC", [optA, optB, optC]],
  ]) {
    const sync = comparison({ db, pair: { ...basePair, options } });
    const state = await sync(mira);
    const cardA = state.cards.find(c => c.id === "a");
    assert.equal(cardA.x, 120, `${label}: A.x must match 120`);
    assert.equal(cardA.y, 80, `${label}: A.y must match 80`);
    assert.equal(cardA.version, legacyRevA, `${label}: A.version must bind legacy revision`);
  }

  // Stale write with version: null must conflict against legacy row
  const syncAC = comparison({ db, pair: { ...basePair, options: [optA, optC] } });
  const stale = await syncAC(mira, { id: "a", version: null, x: 999, y: 999 });
  assert.equal(stale.conflict, true);
  assert.equal(stale.cards.find(c => c.id === "a").x, 120);
  assert.equal(stale.cards.find(c => c.id === "a").y, 80);

  // Concurrent fresh writers migrating legacy A to canonical [boardId, "a"]: exactly one wins
  const race = await Promise.all([
    syncAC(mira, { id: "a", version: legacyRevA, x: 240, y: 110 }),
    syncAC(jon, { id: "a", version: legacyRevA, x: 310, y: 150 }),
  ]);
  assert.equal(race.filter(r => !r.conflict).length, 1);
  assert.equal(race.filter(r => r.conflict).length, 1);
  const winner = race.find(r => !r.conflict).cards.find(c => c.id === "a");
  const canonicalKey = boardStorageKey(legacyScope, "a");
  const canonicalRow = await storage.getVersioned(canonicalKey);
  assert.deepEqual(canonicalRow.value, { x: winner.x, y: winner.y });
});

test("infinite board: empty state, add, reorder, duplicate designId, fork new designId, unlink, CAS conflicts, and revocation", async t => {
  const { db, user } = await store(t);
  let time = 1000;
  let accessAllowed = true;
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });
  let forkSeq = 0;

  const session = board({
    db,
    storeId: "demo",
    boardId: "black-friday-overview",
    projectId: "proj-bf",
    title: "Black Friday Storefront",
    items: [],
    resolveAccess: () => accessAllowed,
    forkDesign: async ({ source }) => {
      forkSeq++;
      return {
        designId: `${source.designId}-fork-${forkSeq}`,
        revisionId: `rev-fork-${forkSeq}`,
        label: `${source.label} · Fork ${forkSeq}`,
      };
    },
    now: () => time,
  });

  // 1. Safe empty state (0 designs)
  const empty = await session(mira);
  assert.deepEqual(empty.cards, []);
  assert.equal(empty.boardVersion, null);
  assert.equal(empty.conflict, false);

  // 2. Add A (Home) and B (Products)
  const addedA = await session(mira, {
    op: "add",
    boardVersion: empty.boardVersion,
    item: {
      placementId: "place-home-a",
      designId: "design-home-v1",
      revisionId: "rev-home-1",
      label: "Home · Midnight Sale A",
      by: "Mira",
      page: "Home",
      route: "/",
      group: "home",
      kind: "page",
      resource: { v: 1, storeId: "demo", owner: "canvas", kind: "design", id: "design-home-v1", revision: "rev-home-1" },
    },
    x: 120,
    y: 80,
  });
  assert.equal(addedA.conflict, false);
  assert.equal(addedA.cards.length, 1);
  assert.equal(addedA.cards[0].x, 120);
  assert.equal(addedA.cards[0].y, 80);

  const addedB = await session(mira, {
    op: "add",
    boardVersion: addedA.boardVersion,
    item: {
      placementId: "place-products",
      designId: "design-products-v1",
      revisionId: "rev-products-1",
      label: "Products · Camp Gear",
      by: "Jon",
      page: "Products",
      route: "/products",
      group: "products",
      kind: "page",
    },
    x: 640,
    y: 80,
  });
  assert.equal(addedB.conflict, false);
  assert.equal(addedB.cards.length, 2);

  // Add 3rd card C without moving A (120, 80) or B (640, 80)
  const verA = addedB.cards[0].version;
  const verB = addedB.cards[1].version;
  const addedC = await session(jon, {
    op: "add",
    boardVersion: addedB.boardVersion,
    item: {
      placementId: "place-home-c",
      designId: "design-home-v3",
      revisionId: "rev-home-3",
      label: "Home · Midnight Sale C",
      by: "Jon",
      page: "Home",
      route: "/",
      group: "home",
      kind: "page",
    },
  });
  assert.equal(addedC.conflict, false);
  assert.equal(addedC.cards.length, 3);
  assert.equal(addedC.cards[0].x, 120);
  assert.equal(addedC.cards[0].y, 80);
  assert.equal(addedC.cards[0].version, verA);
  assert.equal(addedC.cards[1].x, 640);
  assert.equal(addedC.cards[1].y, 80);
  assert.equal(addedC.cards[1].version, verB);

  // 3. Reorder [C, A, B] without rewriting or moving coordinates
  const reordered = await session(mira, {
    op: "reorder",
    boardVersion: addedC.boardVersion,
    order: ["place-home-c", "place-home-a", "place-products"],
  });
  assert.equal(reordered.conflict, false);
  assert.deepEqual(reordered.cards.map(c => c.placementId), ["place-home-c", "place-home-a", "place-products"]);
  const homeAfterReorder = reordered.cards.find(c => c.placementId === "place-home-a");
  assert.equal(homeAfterReorder.x, 120);
  assert.equal(homeAfterReorder.y, 80);
  assert.equal(homeAfterReorder.version, verA);

  // Invalid reorder rejected
  await assert.rejects(
    session(mira, { op: "reorder", boardVersion: reordered.boardVersion, order: ["place-home-c"] }),
    /Invalid order/,
  );

  // 4. Duplicate reference: two placements point to the SAME designId
  const duplicated = await session(mira, {
    op: "duplicate",
    boardVersion: reordered.boardVersion,
    sourceId: "place-home-a",
    placementId: "place-home-a-dup",
    label: "Home · Midnight Sale A (Ref)",
    x: 120,
    y: 520,
  });
  assert.equal(duplicated.conflict, false);
  const origA = duplicated.cards.find(c => c.placementId === "place-home-a");
  const dupA = duplicated.cards.find(c => c.placementId === "place-home-a-dup");
  assert.equal(dupA.designId, origA.designId);
  assert.equal(dupA.revisionId, origA.revisionId);
  assert.notEqual(dupA.placementId, origA.placementId);
  assert.equal(dupA.x, 120);
  assert.equal(dupA.y, 520);

  // 5. Fork creates a NEW designId without altering original or duplicate placements
  const forked = await session(jon, {
    op: "fork",
    boardVersion: duplicated.boardVersion,
    sourceId: "place-home-a",
    placementId: "place-home-a-fork",
    x: 640,
    y: 520,
  });
  assert.equal(forked.conflict, false);
  const forkCard = forked.cards.find(c => c.placementId === "place-home-a-fork");
  assert.equal(forkCard.designId, "design-home-v1-fork-1");
  assert.notEqual(forkCard.designId, origA.designId);
  assert.equal(forkCard.revisionId, "rev-fork-1");
  assert.deepEqual(forkCard.forkedFrom, {
    placementId: "place-home-a",
    designId: "design-home-v1",
    revisionId: "rev-home-1",
  });
  assert.equal(forked.cards.find(c => c.placementId === "place-home-a").designId, "design-home-v1");
  assert.equal(forked.cards.find(c => c.placementId === "place-home-a-dup").designId, "design-home-v1");

  // 6. Conflicting CAS saves:
  // (a) Concurrent moves on the SAME placement -> 1 win, 1 conflict
  const moveRace = await Promise.all([
    session(mira, { id: "place-products", version: verB, x: 700, y: 90 }),
    session(jon, { id: "place-products", version: verB, x: 750, y: 110 }),
  ]);
  assert.equal(moveRace.filter(r => !r.conflict).length, 1);
  assert.equal(moveRace.filter(r => r.conflict).length, 1);

  // (b) Concurrent moves on DIFFERENT placements -> BOTH succeed
  const cur = await session(mira);
  const vDup = cur.cards.find(c => c.placementId === "place-home-a-dup").version;
  const vFork = cur.cards.find(c => c.placementId === "place-home-a-fork").version;
  const independentMoves = await Promise.all([
    session(mira, { id: "place-home-a-dup", version: vDup, x: 160, y: 540 }),
    session(jon, { id: "place-home-a-fork", version: vFork, x: 680, y: 560 }),
  ]);
  assert.equal(independentMoves.every(r => !r.conflict), true);

  // (c) Concurrent structural edits on the SAME boardVersion -> 1 win, 1 conflict
  const latest = await session(mira);
  const structRace = await Promise.all([
    session(mira, {
      op: "add",
      boardVersion: latest.boardVersion,
      item: { placementId: "place-cart", designId: "design-cart", label: "Cart", by: "Mira", page: "Cart", route: "/cart" },
    }),
    session(jon, {
      op: "add",
      boardVersion: latest.boardVersion,
      item: { placementId: "place-contact", designId: "design-contact", label: "Contact", by: "Jon", page: "Contact", route: "/contact" },
    }),
  ]);
  assert.equal(structRace.filter(r => !r.conflict).length, 1);
  assert.equal(structRace.filter(r => r.conflict).length, 1);

  // 7. Unlink/remove one placement pointing to shared designId leaves duplicate intact & blocks resurrection
  const beforeUnlink = await session(mira);
  const targetA = beforeUnlink.cards.find(c => c.placementId === "place-home-a");
  const unlinked = await session(mira, { id: "place-home-a", version: targetA.version, remove: true });
  assert.equal(unlinked.conflict, false);
  assert.equal(unlinked.cards.some(c => c.placementId === "place-home-a"), false);
  assert.equal(unlinked.cards.some(c => c.placementId === "place-home-a-dup"), true);
  // Stale move cannot resurrect unlinked placement
  const staleResurrect = await session(jon, { id: "place-home-a", version: targetA.version, x: 1, y: 1 });
  assert.equal(staleResurrect.conflict, true);
  assert.equal(staleResurrect.cards.some(c => c.placementId === "place-home-a"), false);
  // Re-adding the same tombstoned placementId is rejected
  await assert.rejects(
    session(mira, {
      op: "add",
      boardVersion: unlinked.boardVersion,
      item: { placementId: "place-home-a", designId: "design-other", label: "Reuse", by: "Mira" },
    }),
    /Duplicate placement/,
  );
  // Reordering visible cards after an unlink succeeds while preserving tombstones
  const visibleIds = unlinked.cards.map(c => c.placementId).reverse();
  const reorderedAfterUnlink = await session(mira, {
    op: "reorder",
    boardVersion: unlinked.boardVersion,
    order: visibleIds,
  });
  assert.equal(reorderedAfterUnlink.conflict, false);
  assert.deepEqual(reorderedAfterUnlink.cards.map(c => c.placementId), visibleIds);

  // 8. Access revocation blocks all reads and mutations
  accessAllowed = false;
  await assert.rejects(session(mira), /Access denied/);
  await assert.rejects(session(mira, { op: "reorder", boardVersion: unlinked.boardVersion, order: [] }), /Access denied/);
  accessAllowed = true;
  await assert.rejects(session(() => null), /Access denied/);
  await assert.rejects(session(() => ({ ...user, storeId: "other-store" })), /Access denied/);
  await assert.rejects(session(() => ({ ...user, role: 0 })), /Access denied/);

  // 9. boardHost HTTP transport enforces allowlist, fork/duplicate/reorder, and 403 revocation
  const origin = "https://board.example";
  let httpAllowed = true;
  const host = boardHost({
    origin,
    db,
    storeId: "demo",
    boardId: "http-multi",
    title: "Holiday Storefront",
    items: [
      { placementId: "home-1", designId: "d-home", label: "Home", by: "Mira", page: "Home", route: "/", group: "home" },
      { placementId: "cart-1", designId: "d-cart", label: "Cart", by: "Jon", page: "Cart", route: "/cart", group: "cart" },
    ],
    previews: card => `<!doctype html><h1>${card.label} (${card.designId})</h1>`,
    member: () => (httpAllowed ? mira() : null),
    forkDesign: ({ source }) => ({ designId: `${source.designId}-v2`, label: `${source.label} v2` }),
  });
  const post = change => host(new Request(origin + "/board", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  }));
  const initRes = await (await post()).json();
  assert.equal(initRes.cards.length, 2);
  // Untrusted browser `op: "add"` with arbitrary HTML is rejected with 400
  assert.equal((await post({ op: "add", boardVersion: initRes.boardVersion, item: { id: "x" } })).status, 400);
  // Server-backed fork through HTTP creates new designId and renders trusted server preview
  const forkRes = await (await post({
    op: "fork",
    boardVersion: initRes.boardVersion,
    sourceId: "home-1",
    placementId: "home-2",
  })).json();
  assert.equal(forkRes.conflict, false);
  assert.equal(forkRes.cards.length, 3);
  const httpFork = forkRes.cards.find(c => c.placementId === "home-2");
  assert.equal(httpFork.designId, "d-home-v2");
  assert.ok(httpFork.preview.includes("d-home-v2"));
  // Revocation yields 403
  httpAllowed = false;
  assert.equal((await post()).status, 403);
});

test("review regressions: isolated coexisting legacy pairs, unsupported/unrenderable forks, previewKey snapshots, stable reorder defaults, and separate placement/option IDs", async t => {
  const { db, connect, user, page } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const basePair = await alternatives(connect, page);
  const storage = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);

  // 1. Coexisting legacy AB and AC comparisons stay independent across move and remove
  const legacyScope = ["demo", page.id, basePair.resource.revision];
  await storage.put(JSON.stringify([...legacyScope, "a", "b", "a"]), { x: 120, y: 80 });
  await storage.put(JSON.stringify([...legacyScope, "a", "c", "a"]), { x: 300, y: 200 });
  const optA = { id: "a", label: "Variant A", by: "Mira", headline: "Midnight Sale A" };
  const optB = { id: "b", label: "Variant B", by: "Jon", headline: "Midnight Sale B" };
  const optC = { id: "c", label: "Variant C", by: "Sora", headline: "Midnight Sale C" };
  const syncAB = comparison({ db, pair: { ...basePair, options: [optA, optB] } });
  const syncAC = comparison({ db, pair: { ...basePair, options: [optA, optC] } });
  const abInit = await syncAB(mira);
  const acInit = await syncAC(mira);
  assert.equal(abInit.cards.find(c => c.id === "a").x, 120);
  assert.equal(acInit.cards.find(c => c.id === "a").x, 300);
  const abMoved = await syncAB(mira, { id: "a", version: abInit.cards.find(c => c.id === "a").version, x: 150, y: 90 });
  assert.equal(abMoved.conflict, false);
  assert.equal((await syncAC(mira)).cards.find(c => c.id === "a").x, 300);
  assert.equal((await syncAC(mira)).cards.find(c => c.id === "a").y, 200);
  const abRemoved = await syncAB(mira, { id: "a", version: abMoved.cards.find(c => c.id === "a").version, remove: true });
  assert.equal(abRemoved.conflict, false);
  assert.equal(abRemoved.cards.some(c => c.id === "a"), false);
  const acAfterAbRemove = await syncAC(mira);
  assert.equal(acAfterAbRemove.cards.find(c => c.id === "a").x, 300);
  assert.equal(acAfterAbRemove.cards.find(c => c.id === "a").y, 200);

  // 2. Unsupported or unrenderable forks fail closed (400) without poisoning storage
  const noForkSession = board({
    db, storeId: "demo", boardId: "no-fork-board",
    items: [{ placementId: "p1", designId: "d1", label: "Home", by: "Mira" }],
  });
  const nfInit = await noForkSession(mira);
  await assert.rejects(
    noForkSession(mira, { op: "fork", boardVersion: nfInit.boardVersion, sourceId: "p1", placementId: "p2" }),
    /Fork unsupported/,
  );
  const origin = "https://board.example";
  const staticHost = boardHost({
    origin, db, storeId: "demo", boardId: "static-preview-board",
    items: [{
      placementId: "p1", designId: "d1", label: "Home", by: "Mira",
      resource: { v: 1, storeId: "demo", owner: "canvas", kind: "design", id: "d1", revision: "r1" },
    }],
    previews: { d1: "<h1>Home</h1>" },
    member: () => mira(),
  });
  const postTo = (handler, change) => handler(new Request(origin + "/board", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  }));
  const stInit = await (await postTo(staticHost)).json();
  assert.equal((await postTo(staticHost, { op: "fork", boardVersion: stInit.boardVersion, sourceId: "p1", placementId: "p2" })).status, 400);
  assert.equal((await postTo(staticHost)).status, 200);

  // Fork returning a designId with no preview document is rejected before manifest commit
  const missingPreviewForkHost = boardHost({
    origin, db, storeId: "demo", boardId: "missing-preview-fork",
    items: [{ placementId: "p1", designId: "d1", label: "Home", by: "Mira" }],
    previews: { d1: "<h1>Home</h1>" },
    forkDesign: () => ({ designId: "d-unrendered" }),
    member: () => mira(),
  });
  const mpInit = await (await postTo(missingPreviewForkHost)).json();
  assert.equal((await postTo(missingPreviewForkHost, { op: "fork", boardVersion: mpInit.boardVersion, sourceId: "p1", placementId: "p2" })).status, 400);
  const mpAfter = await postTo(missingPreviewForkHost);
  assert.equal(mpAfter.status, 200);
  assert.equal((await mpAfter.json()).cards.length, 1);

  // 3. Reordering untouched placements preserves their default coordinates
  const stableBoard = board({
    db, storeId: "demo", boardId: "stable-defaults",
    items: [
      { placementId: "slot-a", designId: "d-a", label: "Card A", by: "Mira" },
      { placementId: "slot-b", designId: "d-b", label: "Card B", by: "Jon" },
    ],
  });
  const beforeOrder = await stableBoard(mira);
  assert.equal(beforeOrder.cards[0].x, 0);
  assert.equal(beforeOrder.cards[1].x, 520);
  const afterOrder = await stableBoard(mira, {
    op: "reorder",
    boardVersion: beforeOrder.boardVersion,
    order: ["slot-b", "slot-a"],
  });
  assert.equal(afterOrder.conflict, false);
  assert.deepEqual(
    afterOrder.cards.map(({ id, x, y }) => ({ id, x, y })),
    [
      { id: "slot-b", x: 520, y: 0 },
      { id: "slot-a", x: 0, y: 0 },
    ],
  );

  // 4 & 5. projectBoard saves previewKey-resolved HTML and keeps placementId vs optionId clean for canvas.reviewOption/save
  const view = await connect().open();
  const target = {
    design: view.resource, base: view.base, blockKey: view.blockKey,
    blockType: view.blockType, blockVersion: view.blockVersion,
    field: view.field, before: view.value,
  };
  const ws = projects(db, () => true, async ref => !!(await connect().open(ref)));
  const projectId = await ws.create("Separate placement and option IDs");
  const pairWithKeys = {
    resource: view.resource,
    base: view.base,
    block: view.blockKey,
    options: [
      { id: "weekend", placementId: "home-slot-a", previewKey: "render-weekend", label: "Slot A", by: "Mira", headline: "Made for the weekend", target },
      { id: "weekend", placementId: "home-slot-b", previewKey: "render-weekend", label: "Slot B", by: "Mira", headline: "Made for the weekend", target },
    ],
  };
  const req = change => new Request(origin, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  });
  const directSync = comparison({ db, pair: pairWithKeys, projectId });
  const directState = await directSync(mira);
  assert.deepEqual(directState.cards.map(c => ({ id: c.id, optionId: c.optionId })), [
    { id: "home-slot-a", optionId: "weekend" },
    { id: "home-slot-b", optionId: "weekend" },
  ]);
  const directMoved = await directSync(mira, { id: "home-slot-a", version: null, x: 95, y: 45 });
  assert.equal(directMoved.conflict, false);
  assert.equal(directMoved.cards.find(c => c.id === "home-slot-a").x, 95);
  assert.equal(directMoved.cards.find(c => c.id === "home-slot-b").x, 520);

  const pb = projectBoard({
    origin, db, projectId, resource: view.resource,
    workspace: () => ws, member: () => mira(),
  });
  await pb.save(req(), pairWithKeys, { "render-weekend": "<h1>Weekend Preview</h1>" });
  const reopenedPb = await projectBoard({
    origin, db, projectId, resource: view.resource,
    workspace: () => ws, member: () => mira(),
  }).handle(req());
  assert.equal(reopenedPb.status, 200);
  const pbState = await reopenedPb.json();
  assert.equal(pbState.cards.length, 2);
  assert.equal(pbState.cards[0].id, "home-slot-a");
  assert.equal(pbState.cards[0].optionId, "weekend");
  assert.ok(pbState.cards[0].preview.includes("<h1>Weekend Preview</h1>"));
  // option() resolves by optionId ("weekend"), rejects placementId ("home-slot-a"), and feeds canvas.reviewOption + save
  assert.equal(await pb.option(req(), "home-slot-a"), null);
  const editor = connect({ resolveOption: id => pb.option(req(), id) });
  const review = await editor.reviewOption(view.base, pbState.cards[0].optionId);
  const savedDraft = await editor.save(review);
  assert.equal((await connect().open(savedDraft)).headline, "Made for the weekend");

  // 6. Public boardHost.add() adds server-trusted items with auth + CAS + preview checks while HTTP rejects op:"add"
  const hostWithAdd = boardHost({
    origin, db, storeId: "demo", boardId: "public-add-board",
    items: [{ placementId: "home-1", designId: "d-home", label: "Home", by: "Mira" }],
    previews: { "d-home": "<h1>Home</h1>", "d-cart": "<h1>Cart</h1>" },
    member: request => (request.headers.get("x-auth") === "ok" ? mira() : null),
  });
  const authedReq = (change, auth = "ok") => new Request(origin + "/board", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", "x-auth": auth },
    body: JSON.stringify({ includePreviews: true, change }),
  });
  const beforeAdd = await (await hostWithAdd(authedReq())).json();
  // Browser HTTP op:"add" remains blocked
  assert.equal((await hostWithAdd(authedReq({ op: "add", boardVersion: beforeAdd.boardVersion, item: { placementId: "c", designId: "d-cart", label: "Cart", by: "Mira" } }))).status, 400);
  // Server-trusted handle.add enforces auth and preview availability before persisting
  await assert.rejects(
    hostWithAdd.add(authedReq(undefined, "denied"), {
      boardVersion: beforeAdd.boardVersion,
      item: { placementId: "cart-1", designId: "d-cart", label: "Cart", by: "Mira" },
    }),
    /Access denied/,
  );
  await assert.rejects(
    hostWithAdd.add(authedReq(), {
      boardVersion: beforeAdd.boardVersion,
      item: { placementId: "missing-1", designId: "d-missing", label: "Missing", by: "Mira" },
    }),
    /Invalid fork/,
  );
  const afterServerAdd = await hostWithAdd.add(authedReq(), {
    boardVersion: beforeAdd.boardVersion,
    item: { placementId: "cart-1", designId: "d-cart", label: "Cart", by: "Mira", page: "Cart", route: "/cart" },
    x: 600,
    y: 100,
  });
  assert.equal(afterServerAdd.conflict, false);
  assert.equal(afterServerAdd.cards.length, 2);
  const reopenedAdded = await (await hostWithAdd(authedReq())).json();
  assert.equal(reopenedAdded.cards.length, 2);
  assert.ok(reopenedAdded.cards.find(c => c.id === "cart-1").preview.includes("<h1>Cart</h1>"));

  // 7. Pre-existing checksummed v:1 stored comparison with legacy option IDs ("prototype", "constructor")
  //    reopens cleanly in direct boardHost and cold projectBoard.handle, resolves options, and moves placements;
  //    "__proto__" placementId also round-trips safely via Object.fromEntries/Object.hasOwn/Map.
  const latestView = await connect().open();
  const latestTarget = {
    design: latestView.resource, base: latestView.base, blockKey: latestView.blockKey,
    blockType: latestView.blockType, blockVersion: latestView.blockVersion,
    field: latestView.field, before: latestView.value,
  };
  const preUpgradePair = {
    resource: latestView.resource,
    block: latestView.blockKey,
    base: latestView.base,
    options: [
      { id: "prototype", headline: "Prototype edition", label: "Prototype", by: "Mira", target: latestTarget },
      { id: "constructor", headline: "Constructor edition", label: "Constructor", by: "Jon", target: latestTarget },
    ],
  };
  const preUpgradeDocs = {
    prototype: "<h1>Prototype Preview</h1>",
    constructor: "<h1>Constructor Preview</h1>",
  };
  // Seed pre-upgrade v:1 comparison record + legacy ordered-pair placement directly in storage
  const preUpgradeProject = await ws.create("Pre-upgrade prototype/constructor");
  await ws.add(preUpgradeProject, latestView.resource);
  const comparisonsRepo = new PluginStorageRepository(db, "dinkus-canvas", "comparisons", []);
  const preUpgradeKey = JSON.stringify(["demo", preUpgradeProject, page.id, latestView.resource.revision]);
  const preUpgradeData = { v: 1, pair: preUpgradePair, documents: preUpgradeDocs };
  const preDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([preUpgradeKey, preUpgradeData])));
  const preChecksum = btoa(String.fromCharCode(...new Uint8Array(preDigest)));
  await comparisonsRepo.put(preUpgradeKey, { data: preUpgradeData, checksum: preChecksum });
  const preLegacyScope = ["project", preUpgradeProject, "demo", page.id, latestView.resource.revision];
  await storage.put(JSON.stringify([...preLegacyScope, "prototype", "constructor", "prototype"]), { x: 120, y: 80 });

  // Direct boardHost opens and moves legacy "prototype"/"constructor" options cleanly
  const directLegacyHost = boardHost({
    origin, db, pair: preUpgradePair, previews: preUpgradeDocs, member: () => mira(),
  });
  const directLegacyRes = await directLegacyHost(req());
  assert.equal(directLegacyRes.status, 200);
  const directLegacyState = await directLegacyRes.json();
  assert.equal(directLegacyState.cards.length, 2);
  const directLegacyMove = await (await directLegacyHost(req({ id: "prototype", version: null, x: 144, y: 88 }))).json();
  assert.equal(directLegacyMove.conflict, false);
  assert.equal(directLegacyMove.cards.find(c => c.id === "prototype").x, 144);

  // Cold projectBoard.handle opens pre-seeded v:1 checksummed record, reads legacy (120, 80), resolves options, and moves
  const coldPreUpgrade = projectBoard({
    origin, db, projectId: preUpgradeProject, resource: latestView.resource,
    workspace: () => ws, member: () => mira(),
  });
  const coldPreRes = await coldPreUpgrade.handle(req());
  assert.equal(coldPreRes.status, 200);
  const coldPreState = await coldPreRes.json();
  const protoCard = coldPreState.cards.find(c => c.id === "prototype");
  assert.equal(protoCard.x, 120);
  assert.equal(protoCard.y, 80);
  assert.ok(protoCard.preview.includes("<h1>Prototype Preview</h1>"));
  assert.ok(coldPreState.cards.find(c => c.id === "constructor").preview.includes("<h1>Constructor Preview</h1>"));
  assert.equal((await coldPreUpgrade.option(req(), "prototype")).headline, "Prototype edition");
  assert.equal((await coldPreUpgrade.option(req(), "constructor")).headline, "Constructor edition");
  const coldPreMove = await (await coldPreUpgrade.handle(req({ id: "prototype", version: protoCard.version, x: 185, y: 95 }))).json();
  assert.equal(coldPreMove.conflict, false);
  assert.equal(coldPreMove.cards.find(c => c.id === "prototype").x, 185);

  // Separate "__proto__" placementId also persists and reopens safely via Object.fromEntries/Object.hasOwn
  const protoPlacementProject = await ws.create("Proto placement key");
  const protoPlacementBoard = projectBoard({
    origin, db, projectId: protoPlacementProject, resource: latestView.resource,
    workspace: () => ws, member: () => mira(),
  });
  const safePreviews = Object.fromEntries([
    ["__proto__", "<h1>Proto Placement Preview</h1>"],
    ["constructor", "<h1>Constructor Preview</h1>"],
  ]);
  await protoPlacementBoard.save(req(), {
    ...preUpgradePair,
    options: [
      { id: "prototype", placementId: "__proto__", label: "Prototype", by: "Mira", headline: "Prototype edition", target: latestTarget },
      { id: "constructor", label: "Constructor", by: "Jon", headline: "Constructor edition", target: latestTarget },
    ],
  }, safePreviews);
  const reopenedProtoPlacement = await projectBoard({
    origin, db, projectId: protoPlacementProject, resource: latestView.resource,
    workspace: () => ws, member: () => mira(),
  }).handle(req());
  assert.equal(reopenedProtoPlacement.status, 200);
  assert.ok((await reopenedProtoPlacement.json()).cards.find(c => c.id === "__proto__").preview.includes("<h1>Proto Placement Preview</h1>"));

  // 8. boardHost startup preview validation uses the same fallback resolver as response projection
  const fallbackCompHost = boardHost({
    origin,
    db,
    pair: {
      ...preUpgradePair,
      options: [
        { id: "weekend", placementId: "home-slot-a", label: "Slot A", by: "Mira", headline: "Weekend drop", target: latestTarget },
      ],
    },
    previews: { weekend: "<h1>Weekend Fallback</h1>" },
    member: () => mira(),
  });
  const fallbackCompRes = await fallbackCompHost(req());
  assert.equal(fallbackCompRes.status, 200);
  assert.ok((await fallbackCompRes.json()).cards[0].preview.includes("<h1>Weekend Fallback</h1>"));

  const fallbackMultiHost = boardHost({
    origin,
    db,
    storeId: "demo",
    boardId: "fallback-multi-preview",
    items: [
      { placementId: "home-slot-a", designId: "design-home-v9", label: "Home", by: "Mira" },
    ],
    previews: { "home-slot-a": "<h1>Placement Keyed Preview</h1>" },
    member: () => mira(),
  });
  const fallbackMultiRes = await fallbackMultiHost(req());
  assert.equal(fallbackMultiRes.status, 200);
  const fallbackMultiInit = await fallbackMultiRes.json();
  assert.ok(fallbackMultiInit.cards[0].preview.includes("<h1>Placement Keyed Preview</h1>"));
  // Duplicating a placement-keyed card preserves the source preview identity
  const fallbackDupRes = await fallbackMultiHost(req({
    op: "duplicate",
    boardVersion: fallbackMultiInit.boardVersion,
    sourceId: "home-slot-a",
    placementId: "home-slot-b",
    label: "Home Copy",
  }));
  assert.equal(fallbackDupRes.status, 200);
  const fallbackDupState = await fallbackDupRes.json();
  assert.equal(fallbackDupState.conflict, false);
  assert.equal(fallbackDupState.cards.length, 2);
  const dupSlotB = fallbackDupState.cards.find(c => c.id === "home-slot-b");
  assert.equal(dupSlotB.designId, "design-home-v9");
  assert.ok(dupSlotB.preview.includes("<h1>Placement Keyed Preview</h1>"));

  // Resource-backed initial placement without explicit designId validates via normalized resource.id
  const resourceBackedHost = boardHost({
    origin,
    db,
    storeId: "demo",
    boardId: "resource-backed-preview",
    items: [
      {
        placementId: "home-slot-a",
        label: "Home",
        by: "Mira",
        resource: { v: 1, storeId: "demo", owner: "canvas", kind: "design", id: "design-home-v9", revision: "rev-9" },
      },
    ],
    previews: { "design-home-v9": "<h1>Resource Backed Home</h1>" },
    member: () => mira(),
  });
  const resourceBackedRes = await resourceBackedHost(req());
  assert.equal(resourceBackedRes.status, 200);
  const resourceBackedCard = (await resourceBackedRes.json()).cards[0];
  assert.equal(resourceBackedCard.designId, "design-home-v9");
  assert.ok(resourceBackedCard.preview.includes("<h1>Resource Backed Home</h1>"));
});

test("tombstone compaction frees board slots across >200 lifetime cards while preserving cap and concurrency invariants", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });

  // Start with 200 live placements at capacity
  const initialItems = Array.from({ length: 200 }, (_, i) => ({
    placementId: `card-${i}`,
    designId: `design-${i}`,
    label: `Card ${i}`,
    by: "Mira",
  }));
  const session = board({
    db,
    storeId: "demo",
    boardId: "compaction-board",
    items: initialItems,
    forkDesign: async ({ source }) => ({ designId: `${source.designId}-fork` }),
  });

  let state = await session(mira);
  assert.equal(state.cards.length, 200);

  // Adding 201st live card is rejected when all 200 are live
  await assert.rejects(
    session(mira, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: "card-overflow", designId: "design-overflow", label: "Overflow", by: "Mira" },
    }),
    /Invalid change/,
  );

  // Remove 60 cards (total lifetime placements will exceed 200 once replacements are added)
  for (let i = 0; i < 60; i++) {
    const target = state.cards.find(c => c.placementId === `card-${i}`);
    const removed = await session(mira, { id: target.placementId, version: target.version, remove: true });
    assert.equal(removed.conflict, false);
    state = removed;
  }
  assert.equal(state.cards.length, 140);

  // Add 60 new cards (card-200 .. card-259 -> 260 lifetime placements on this board)
  for (let i = 200; i < 260; i++) {
    const added = await session(mira, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: `card-${i}`, designId: `design-${i}`, label: `Card ${i}`, by: "Mira" },
    });
    assert.equal(added.conflict, false);
    state = added;
  }
  assert.equal(state.cards.length, 200);

  // Manifest in storage is compacted to <= 200 entries (no tombstones lingering in manifest)
  const boardsRepo = new PluginStorageRepository(db, "dinkus-canvas", "boards", []);
  const manifestRow = await boardsRepo.getVersioned(JSON.stringify(session.boardId));
  assert.equal(manifestRow.value.placements.length, 200);
  assert.equal(manifestRow.value.placements.some(p => p.placementId === "card-0"), false);

  // New additions reuse freed grid slots without overlapping existing live cards
  const liveCoords = new Set(state.cards.map(c => `${c.x},${c.y}`));
  assert.equal(liveCoords.size, 200);

  // Live 200-card cap is still enforced after compaction
  await assert.rejects(
    session(mira, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: "card-260", designId: "design-260", label: "Card 260", by: "Mira" },
    }),
    /Invalid change/,
  );

  // Compacted tombstones cannot be resurrected by stale moves or re-added
  const staleAfterCompaction = await session(jon, { id: "card-0", version: null, x: 5, y: 5 });
  assert.equal(staleAfterCompaction.conflict, true);
  assert.equal(staleAfterCompaction.cards.some(c => c.placementId === "card-0"), false);

  const staleRemoveAfterCompaction = await session(jon, { id: "card-0", version: null, remove: true });
  assert.equal(staleRemoveAfterCompaction.conflict, true);

  // Remove one card and verify re-adding the same tombstoned placementId is still rejected
  const c60 = state.cards.find(c => c.placementId === "card-60");
  state = await session(mira, { id: "card-60", version: c60.version, remove: true });
  await assert.rejects(
    session(mira, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: "card-60", designId: "design-reuse", label: "Reuse", by: "Mira" },
    }),
    /Duplicate placement/,
  );

  // Forking into the 200th live slot also compacts tombstones cleanly
  const forkedIntoFreedSlot = await session(mira, {
    op: "fork",
    boardVersion: state.boardVersion,
    sourceId: "card-61",
    placementId: "card-fork-200",
  });
  assert.equal(forkedIntoFreedSlot.conflict, false);
  assert.equal(forkedIntoFreedSlot.cards.length, 200);
  state = forkedIntoFreedSlot;
  const cFork200 = state.cards.find(c => c.placementId === "card-fork-200");
  state = await session(mira, { id: cFork200.placementId, version: cFork200.version, remove: true });

  // Concurrent writers racing to fill the 1 freed slot (199 live + 1 tombstoned -> 1 wins, 1 conflicts)
  const slotRace = await Promise.all([
    session(mira, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: "card-race-a", designId: "design-race-a", label: "Race A", by: "Mira" },
    }),
    session(jon, {
      op: "add",
      boardVersion: state.boardVersion,
      item: { placementId: "card-race-b", designId: "design-race-b", label: "Race B", by: "Jon" },
    }),
  ]);
  assert.equal(slotRace.filter(r => !r.conflict).length, 1);
  assert.equal(slotRace.filter(r => r.conflict).length, 1);
  const raceWinner = slotRace.find(r => !r.conflict);
  assert.equal(raceWinner.cards.length, 200);

  // Reorder with concurrent removal compacts tombstones out of the manifest cleanly
  const reorderBoard = board({
    db,
    storeId: "demo",
    boardId: "reorder-compact",
    items: [
      { placementId: "r1", designId: "d1", label: "R1", by: "Mira" },
      { placementId: "r2", designId: "d2", label: "R2", by: "Mira" },
      { placementId: "r3", designId: "d3", label: "R3", by: "Mira" },
      { placementId: "r4", designId: "d4", label: "R4", by: "Mira" },
    ],
  });
  let rState = await reorderBoard(mira);
  const r1 = rState.cards.find(c => c.placementId === "r1");
  const r2 = rState.cards.find(c => c.placementId === "r2");
  await reorderBoard(mira, { id: r1.placementId, version: r1.version, remove: true });
  rState = await reorderBoard(mira, { id: r2.placementId, version: r2.version, remove: true });
  // Client that observed r1's removal (3-card view [r2, r3, r4]) reorders after r2 is also removed
  const reordered = await reorderBoard(jon, {
    op: "reorder",
    boardVersion: rState.boardVersion,
    order: ["r4", "r2", "r3"],
  });
  assert.equal(reordered.conflict, false);
  assert.deepEqual(reordered.cards.map(c => c.placementId), ["r4", "r3"]);
  const reorderManifest = await boardsRepo.getVersioned(JSON.stringify(reorderBoard.boardId));
  assert.deepEqual(reorderManifest.value.placements.map(p => p.placementId), ["r4", "r3"]);

  // Stale boardVersion on add at capacity returns conflict: true instead of 400 Invalid change
  const staleCapAdd = await session(jon, {
    op: "add",
    boardVersion: "stale-board-version",
    item: { placementId: "card-stale-cap", designId: "design-stale-cap", label: "Stale Cap", by: "Jon" },
  });
  assert.equal(staleCapAdd.conflict, true);
  assert.equal(staleCapAdd.cards.length, 200);
});

test("fork CAS conflict, rebase, validation failure, and discard cleanup leave zero orphaned drafts", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });

  // 1. Rebase succeeds on non-conflicting concurrent structural edits while forkDesign is in flight,
  //    and un-rebaseable conflicts (duplicate placementId, removed source, MAX_PLACEMENTS) clean up drafts.
  const drafts = new Map();
  let seq = 0;
  let releaseFork = null;
  let forkStarted = null;

  const session = board({
    db,
    storeId: "demo",
    boardId: "fork-cas-board",
    items: [
      { placementId: "p-src", designId: "d-src", revisionId: "rev-1", label: "Source", by: "Mira" },
      { placementId: "p-other", designId: "d-other", revisionId: "rev-1", label: "Other", by: "Jon" },
    ],
    forkDesign: async ({ source, placementId }) => {
      seq++;
      const designId = `${source.designId}-fork-${seq}`;
      drafts.set(designId, { designId, placementId, sourceId: source.placementId });
      if (placementId === "p-rebased" && releaseFork === null) {
        const wait = new Promise(resolve => {
          releaseFork = resolve;
        });
        forkStarted?.();
        await wait;
      }
      return {
        designId,
        revisionId: `rev-fork-${seq}`,
        cleanup: () => {
          drafts.delete(designId);
        },
      };
    },
  });

  // (a) Stale boardVersion before forkDesign runs: forkDesign is never called, 0 drafts created
  const init = await session(mira);
  const staleFork = await session(mira, {
    op: "fork",
    boardVersion: "stale-version",
    sourceId: "p-src",
    placementId: "p-stale",
  });
  assert.equal(staleFork.conflict, true);
  assert.equal(seq, 0);
  assert.equal(drafts.size, 0);

  // (b) In-flight fork rebases cleanly when another writer commits an unrelated add while forkDesign awaits
  const enteredFork = new Promise(resolve => {
    forkStarted = resolve;
  });
  const pendingFork = session(mira, {
    op: "fork",
    boardVersion: init.boardVersion,
    sourceId: "p-src",
    placementId: "p-rebased",
  });
  await enteredFork;
  const concurrentAdd = await session(jon, {
    op: "add",
    boardVersion: init.boardVersion,
    item: { placementId: "p-concurrent", designId: "d-concurrent", label: "Concurrent", by: "Jon" },
  });
  assert.equal(concurrentAdd.conflict, false);
  releaseFork();
  const rebasedResult = await pendingFork;
  assert.equal(rebasedResult.conflict, false);
  assert.equal(rebasedResult.cards.some(c => c.placementId === "p-concurrent"), true);
  const rebasedCard = rebasedResult.cards.find(c => c.placementId === "p-rebased");
  assert.ok(rebasedCard);
  assert.equal(drafts.size, 1);
  assert.equal(drafts.has(rebasedCard.designId), true);
  // Rebased fork gets a distinct default grid slot that doesn't overlap p-concurrent
  const concurrentCard = rebasedResult.cards.find(c => c.placementId === "p-concurrent");
  assert.notDeepEqual({ x: rebasedCard.x, y: rebasedCard.y }, { x: concurrentCard.x, y: concurrentCard.y });

  // (c) Concurrent forks targeting the SAME placementId: 1 wins, 1 cleans up its orphaned draft
  const beforeSameIdRace = await session(mira);
  const sameIdRace = await Promise.all([
    session(mira, { op: "fork", boardVersion: beforeSameIdRace.boardVersion, sourceId: "p-src", placementId: "p-race" }),
    session(jon, { op: "fork", boardVersion: beforeSameIdRace.boardVersion, sourceId: "p-src", placementId: "p-race" }),
  ]);
  assert.equal(sameIdRace.filter(r => !r.conflict).length, 1);
  assert.equal(sameIdRace.filter(r => r.conflict).length, 1);
  const winningFork = sameIdRace.find(r => !r.conflict).cards.find(c => c.placementId === "p-race");
  assert.equal(drafts.size, 2);
  assert.equal(drafts.has(winningFork.designId), true);

  // (d) Concurrent forks targeting DIFFERENT placementIds at the same boardVersion both rebase and succeed
  const beforeParallelForks = await session(mira);
  const parallelForks = await Promise.all([
    session(mira, { op: "fork", boardVersion: beforeParallelForks.boardVersion, sourceId: "p-src", placementId: "p-par-1" }),
    session(jon, { op: "fork", boardVersion: beforeParallelForks.boardVersion, sourceId: "p-src", placementId: "p-par-2" }),
  ]);
  assert.equal(parallelForks.every(r => !r.conflict), true);
  const latestAfterPar = await session(mira);
  assert.equal(latestAfterPar.cards.some(c => c.placementId === "p-par-1"), true);
  assert.equal(latestAfterPar.cards.some(c => c.placementId === "p-par-2"), true);
  assert.equal(drafts.size, 4);

  // (e) Fork racing against source removal + compaction cleans up and returns conflict
  let releaseRemovedSourceFork = null;
  let removedSourceForkEntered = null;
  const srcDrafts = new Map();
  let srcForkSeq = 0;
  const srcSession = board({
    db,
    storeId: "demo",
    boardId: "fork-removed-source",
    items: [
      { placementId: "s1", designId: "ds1", label: "S1", by: "Mira" },
      { placementId: "s2", designId: "ds2", label: "S2", by: "Jon" },
    ],
    forkDesign: async ({ source }) => {
      srcForkSeq++;
      const designId = `${source.designId}-f-${srcForkSeq}`;
      srcDrafts.set(designId, { designId });
      await new Promise(resolve => {
        releaseRemovedSourceFork = resolve;
        removedSourceForkEntered?.();
      });
      return { designId };
    },
    discardFork: ({ forked }) => {
      srcDrafts.delete(forked.designId);
    },
  });
  const srcInit = await srcSession(mira);
  const srcEntered = new Promise(resolve => {
    removedSourceForkEntered = resolve;
  });
  const pendingSrcFork = srcSession(mira, {
    op: "fork",
    boardVersion: srcInit.boardVersion,
    sourceId: "s1",
    placementId: "s1-fork",
  });
  await srcEntered;
  const s1Card = srcInit.cards.find(c => c.placementId === "s1");
  await srcSession(jon, { id: "s1", version: s1Card.version, remove: true });
  await srcSession(jon, {
    op: "add",
    boardVersion: srcInit.boardVersion,
    item: { placementId: "s3", designId: "ds3", label: "S3", by: "Jon" },
  });
  releaseRemovedSourceFork();
  const srcForkRes = await pendingSrcFork;
  assert.equal(srcForkRes.conflict, true);
  assert.equal(srcForkRes.cards.some(c => c.placementId === "s1-fork"), false);
  assert.equal(srcDrafts.size, 0);

  // (f) Fork racing against MAX_PLACEMENTS saturation cleans up and returns conflict
  let releaseCapFork = null;
  let capForkEntered = null;
  const capDrafts = new Map();
  let capSeq = 0;
  const capSession = board({
    db,
    storeId: "demo",
    boardId: "fork-cap-race",
    items: Array.from({ length: 199 }, (_, i) => ({
      placementId: `c-${i}`,
      designId: `dc-${i}`,
      label: `C ${i}`,
      by: "Mira",
    })),
    forkDesign: async ({ source }) => {
      capSeq++;
      const designId = `${source.designId}-cap-${capSeq}`;
      capDrafts.set(designId, { designId });
      await new Promise(resolve => {
        releaseCapFork = resolve;
        capForkEntered?.();
      });
      return { designId };
    },
    discardFork: ({ forked }) => {
      capDrafts.delete(forked.designId);
    },
  });
  const capInit = await capSession(mira);
  const capEntered = new Promise(resolve => {
    capForkEntered = resolve;
  });
  const pendingCapFork = capSession(mira, {
    op: "fork",
    boardVersion: capInit.boardVersion,
    sourceId: "c-0",
    placementId: "c-fork",
  });
  await capEntered;
  const capAdd = await capSession(jon, {
    op: "add",
    boardVersion: capInit.boardVersion,
    item: { placementId: "c-199", designId: "dc-199", label: "C 199", by: "Jon" },
  });
  assert.equal(capAdd.conflict, false);
  releaseCapFork();
  const capForkRes = await pendingCapFork;
  assert.equal(capForkRes.conflict, true);
  assert.equal(capForkRes.cards.length, 200);
  assert.equal(capDrafts.size, 0);

  // (g) boardHost validation failure (missing preview) or storage failure cleans up via discardFork
  const origin = "https://board.example";
  const hostDrafts = new Map();
  const host = boardHost({
    origin,
    db,
    storeId: "demo",
    boardId: "host-fork-cleanup",
    items: [{ placementId: "h1", designId: "dh1", label: "Home", by: "Mira" }],
    previews: { dh1: "<h1>Home</h1>", "dh1-good": "<h1>Good Fork</h1>" },
    forkDesign: ({ placementId }) => {
      const designId = placementId === "h-good" ? "dh1-good" : "dh1-missing-preview";
      hostDrafts.set(designId, { designId });
      return { designId };
    },
    discardFork: ({ forked }) => {
      hostDrafts.delete(forked.designId);
    },
    member: () => mira(),
  });
  const post = change => host(new Request(origin + "/board", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  }));
  const hostInit = await (await post()).json();
  const badForkRes = await post({
    op: "fork",
    boardVersion: hostInit.boardVersion,
    sourceId: "h1",
    placementId: "h-bad",
  });
  assert.equal(badForkRes.status, 400);
  assert.equal(hostDrafts.size, 0);

  // Retrying after cleanup succeeds cleanly with the winning fork
  const goodForkRes = await post({
    op: "fork",
    boardVersion: hostInit.boardVersion,
    sourceId: "h1",
    placementId: "h-good",
  });
  assert.equal(goodForkRes.status, 200);
  const goodState = await goodForkRes.json();
  assert.equal(goodState.conflict, false);
  assert.equal(goodState.cards.some(c => c.placementId === "h-good"), true);
  assert.deepEqual([...hostDrafts.keys()], ["dh1-good"]);

  // (h) Invalid fork return (same designId as source) also triggers cleanup without leaving orphans
  const sameDesignDrafts = new Set();
  const badReturnBoard = board({
    db,
    storeId: "demo",
    boardId: "bad-return-fork",
    items: [{ placementId: "b1", designId: "db1", label: "B1", by: "Mira" }],
    forkDesign: () => {
      sameDesignDrafts.add("temp-draft");
      return {
        designId: "db1",
        cleanup: () => sameDesignDrafts.delete("temp-draft"),
      };
    },
  });
  const badRetInit = await badReturnBoard(mira);
  await assert.rejects(
    badReturnBoard(mira, { op: "fork", boardVersion: badRetInit.boardVersion, sourceId: "b1", placementId: "b2" }),
    /Invalid fork/,
  );
  assert.equal(sameDesignDrafts.size, 0);

  // (i) Stale boardVersion on fork with colliding placementId or compacted-removed source returns conflict: true (not 400),
  //     and blank change.label rejects before calling forkDesign.
  let staticCheckForkCalls = 0;
  const staleCheckBoard = board({
    db,
    storeId: "demo",
    boardId: "stale-check-fork",
    items: [
      { placementId: "f1", designId: "df1", label: "F1", by: "Mira" },
      { placementId: "f2", designId: "df2", label: "F2", by: "Jon" },
    ],
    forkDesign: () => {
      staticCheckForkCalls++;
      return { designId: `df-fork-${staticCheckForkCalls}` };
    },
  });
  const scInit = await staleCheckBoard(mira);
  await assert.rejects(
    staleCheckBoard(mira, {
      op: "fork",
      boardVersion: scInit.boardVersion,
      sourceId: "f1",
      placementId: "f-blank",
      label: "   ",
    }),
    /Invalid placement/,
  );
  assert.equal(staticCheckForkCalls, 0);

  const f2Card = scInit.cards.find(c => c.placementId === "f2");
  await staleCheckBoard(jon, { id: "f2", version: f2Card.version, remove: true });
  const scAfterAdd = await staleCheckBoard(jon, {
    op: "add",
    boardVersion: scInit.boardVersion,
    item: { placementId: "f3", designId: "df3", label: "F3", by: "Jon" },
  });
  assert.equal(scAfterAdd.conflict, false);
  // Stale boardVersion targeting f3 (already taken) or f2 (removed & compacted) returns conflict: true without calling forkDesign
  const staleSameId = await staleCheckBoard(mira, {
    op: "fork",
    boardVersion: scInit.boardVersion,
    sourceId: "f1",
    placementId: "f3",
  });
  assert.equal(staleSameId.conflict, true);
  const staleRemovedSrc = await staleCheckBoard(mira, {
    op: "fork",
    boardVersion: scInit.boardVersion,
    sourceId: "f2",
    placementId: "f4",
  });
  assert.equal(staleRemovedSrc.conflict, true);
  assert.equal(staticCheckForkCalls, 0);

  // (j) Non-cloneable nested fields on forked and throwing cleanup hook still run discardFork
  const nonCloneableDrafts = new Set();
  const nonCloneableBoard = board({
    db,
    storeId: "demo",
    boardId: "non-cloneable-cleanup",
    items: [{ placementId: "nc1", designId: "dnc1", label: "NC1", by: "Mira" }],
    forkDesign: () => {
      nonCloneableDrafts.add("dnc1-fork");
      return {
        designId: "dnc1",
        handle: { nestedFn: () => {} },
        cleanup: () => {
          throw new Error("cleanup failed");
        },
      };
    },
    discardFork: ({ forked }) => {
      nonCloneableDrafts.delete(`${forked.designId}-fork`);
    },
  });
  const ncInit = await nonCloneableBoard(mira);
  await assert.rejects(
    nonCloneableBoard(mira, { op: "fork", boardVersion: ncInit.boardVersion, sourceId: "nc1", placementId: "nc2" }),
    /Invalid fork/,
  );
  assert.equal(nonCloneableDrafts.size, 0);
});

test("pre-upgrade persisted SQLite board with 200 manifest entries and uncompacted tombstones reopens and compacts cleanly", async t => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-pre-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "pre-upgrade.sqlite");

  // 1. Seed a pre-upgrade SQLite database containing a 200-entry manifest where 5 placements were
  // tombstoned under the previous implementation (tombstones still lingering inside manifest.placements).
  const dbBefore = new Kysely({ dialect: createDialect({ url: dbPath }) });
  const { user } = await store(t, dbBefore);
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });

  const preUpgradeBoardId = board({ db: dbBefore, storeId: "demo", boardId: "legacy-full-board" }).boardId;
  const boardsBefore = new PluginStorageRepository(dbBefore, "dinkus-canvas", "boards", []);
  const placementsBefore = new PluginStorageRepository(dbBefore, "dinkus-canvas", "placements", []);
  const preUpgradePlacements = Array.from({ length: 200 }, (_, i) => ({
    placementId: `legacy-${i}`,
    designId: `legacy-design-${i}`,
    label: `Legacy ${i}`,
    by: "Mira",
    slot: i,
  }));
  await boardsBefore.put(JSON.stringify(preUpgradeBoardId), {
    v: 2,
    boardId: "legacy-full-board",
    storeId: "demo",
    placements: preUpgradePlacements,
  });
  for (let i = 0; i < 5; i++) {
    await placementsBefore.put(boardStorageKey(preUpgradeBoardId, `legacy-${i}`), {
      x: 100 + i * 20,
      y: 80,
      removed: true,
    });
  }
  await placementsBefore.put(boardStorageKey(preUpgradeBoardId, "legacy-10"), {
    x: 320,
    y: 180,
  });
  await dbBefore.destroy();

  // 2. Reopen the persisted SQLite database with the upgraded board coordinator.
  const dbAfter = new Kysely({ dialect: createDialect({ url: dbPath }) });
  t.after(() => dbAfter.destroy());
  const session = board({
    db: dbAfter,
    storeId: "demo",
    boardId: "legacy-full-board",
  });

  const loaded = await session(mira);
  assert.equal(loaded.cards.length, 195);
  assert.equal(loaded.cards.some(c => c.placementId === "legacy-0"), false);
  const preservedCard = loaded.cards.find(c => c.placementId === "legacy-10");
  assert.ok(preservedCard);
  assert.equal(preservedCard.x, 320);
  assert.equal(preservedCard.y, 180);

  // Stale move against a pre-upgrade tombstone returns conflict and never resurrects it.
  const staleTombstone = await session(jon, { id: "legacy-0", version: null, x: 5, y: 5 });
  assert.equal(staleTombstone.conflict, true);
  assert.equal(staleTombstone.cards.length, 195);

  // Adding a new card compacts the 5 pre-upgrade tombstones out of manifest.placements and succeeds.
  const added = await session(mira, {
    op: "add",
    boardVersion: loaded.boardVersion,
    item: { placementId: "legacy-200", designId: "legacy-design-200", label: "Legacy 200", by: "Mira" },
  });
  assert.equal(added.conflict, false);
  assert.equal(added.cards.length, 196);
  const movedStillIntact = added.cards.find(c => c.placementId === "legacy-10");
  assert.equal(movedStillIntact.x, 320);
  assert.equal(movedStillIntact.y, 180);

  // Re-adding a pre-upgrade tombstoned placementId remains rejected.
  await assert.rejects(
    session(mira, {
      op: "add",
      boardVersion: added.boardVersion,
      item: { placementId: "legacy-0", designId: "resurrect", label: "Resurrect", by: "Mira" },
    }),
    /Duplicate placement/,
  );

  // Confirm persisted manifest is compacted across another full SQLite reopen.
  await dbAfter.destroy();
  const dbReopen = new Kysely({ dialect: createDialect({ url: dbPath }) });
  t.after(() => dbReopen.destroy());
  const boardsReopen = new PluginStorageRepository(dbReopen, "dinkus-canvas", "boards", []);
  const reopenedManifest = await boardsReopen.getVersioned(JSON.stringify(preUpgradeBoardId));
  assert.equal(reopenedManifest.value.placements.length, 196);
  assert.equal(reopenedManifest.value.placements.some(p => p.placementId === "legacy-0"), false);
  const reopenedSession = board({ db: dbReopen, storeId: "demo", boardId: "legacy-full-board" });
  const reopenedState = await reopenedSession(mira);
  assert.equal(reopenedState.cards.length, 196);
  assert.equal(reopenedState.cards.find(c => c.placementId === "legacy-10")?.x, 320);
});
