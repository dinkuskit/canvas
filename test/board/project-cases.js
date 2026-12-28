import assert from "node:assert/strict";
import { PluginStorageRepository } from "emdash";
import { projectBoard } from "../../src/board/host.js";
import { alternatives } from "./http.js";
import { projects } from "./projects.js";

export async function projectCases({ db, connect, user, page }) {
  const origin = "https://example.test";
  const pair = await alternatives(connect, page);
  pair.options[0].note = "private proposal note";
  const { resource } = pair;
  const previews = { weekend: "<h1>Made for the weekend</h1>", daily: "<h1>Everyday goods, chosen well</h1>" };
  let edit = true, view = true, allowed = true;
  const ws = projects(db, action => action === "edit" ? edit : view, async ref => !!await connect().open(ref));
  const projectId = await ws.create("Weekend collection");
  const other = await ws.create("Independent");
  const allowedIds = [projectId, other];
  const member = (request, _, id, ids) => {
    assert.deepEqual(ids, ["weekend", "daily"]);
    return allowed && edit && allowedIds.includes(id) &&
      { ...user, id: request.headers.get("editor"), name: "Editor" };
  };
  const options = { db, origin, resource, projectId, member, workspace: () => ws };
  const board = projectBoard(options);
  const request = (change, editor = user.id) => new Request(origin, {
    method: "POST", headers: { "content-type": "application/json", origin, editor },
    body: JSON.stringify({ change, includePreviews: true }),
  });
  const save = (host = board, docs = previews) => host.save(request(), pair, docs);
  const read = async (host, change, editor) => (await host.handle(request(change, editor))).json();
  const storage = new PluginStorageRepository(db, "dinkus-canvas", "comparisons", []);
  const key = JSON.stringify(["demo", projectId, page.id, resource.revision]);
  const move = { id: "weekend", version: null, x: 50, y: -2 };

  edit = false;
  await assert.rejects(save(projectBoard({ ...options, member: () => user })), /Access denied/);
  await assert.rejects(save());
  edit = true;
  await assert.rejects(save(board, {}), /Missing preview/);
  await assert.rejects(save(board, { ...previews, daily: "x".repeat(1000001) }), /too large/);
  await assert.rejects(board.save(request(), { ...pair, base: "stale" }, previews), /Design changed/);
  assert.equal(await storage.get(key), null);
  assert.deepEqual((await ws.list())[0].resources, []);

  // An interrupted link leaves only an ordinary Design. Opening it cannot
  // silently save a comparison. Two different first saves cannot both win.
  const interrupted = projectBoard({ ...options, workspace: () => ({
    ...ws, async add(...args) { await ws.add(...args); throw new Error("Lost reply"); },
  }) });
  await assert.rejects(save(interrupted), /Lost reply/);
  assert.equal((await board.handle(request())).status, 403);
  const variants = [previews, { ...previews, daily: "<p>Other render</p>" }];
  const saves = await Promise.allSettled(variants.map(docs => save(projectBoard(options), docs)));
  const winner = saves.findIndex(result => result.status === "fulfilled");
  assert.equal(saves.filter(r => r.status === "fulfilled").length, 1);
  assert.match(saves[1 - winner].reason.message, /Comparison changed/);
  assert.deepEqual(await save(board, variants[winner]), resource);
  assert.deepEqual((await ws.list())[0].resources, [resource]);
  const saved = await storage.get(key);
  assert.ok(!JSON.stringify(saved).includes("private proposal note"));
  assert.equal(saved.data.pair.layout, undefined);
  const race = await Promise.all([read(board, move), read(board, { ...move, x: 70 }, "other-editor")]);
  assert.equal(race.filter(r => !r.conflict).length, 1);
  const first = (await read(board)).cards[0];
  const resumed = projectBoard(options);
  const stale = await read(resumed, { ...move, remove: true });
  assert.equal(stale.conflict, true);
  assert.deepEqual(stale.cards[0], first);
  const remove = { id: first.id, version: first.version, remove: true };
  const denied = async () => assert.equal((await resumed.handle(request(remove))).status, 403);
  view = false;
  await denied();
  view = true;
  allowed = false;
  await denied();
  allowed = true;
  edit = false;
  await denied();
  edit = true;
  await ws.remove(projectId, resource);
  await denied();
  await ws.add(projectId, resource);
  assert.deepEqual((await read(resumed)).cards[0], first);
  const independent = projectBoard({ ...options, projectId: other });
  assert.equal((await independent.handle(request())).status, 403);
  await save(independent);
  assert.equal((await read(independent)).cards[0].version, null);
  assert.equal((await read(resumed, remove)).cards.length, 1);
  assert.equal((await read(projectBoard(options), move)).cards.length, 1);
  assert.equal((await read(independent)).cards.length, 2);
  assert.deepEqual(await storage.get(key), saved);

  // option(request, id) is server-only, returns sanitized choices, and rechecks
  // access and storage checksum on every call (no stale cache reuse).
  const expectedChoice = saved.data.pair.options[0];
  const resolved = await resumed.option(request(), "weekend");
  assert.deepEqual(resolved, expectedChoice);
  assert.equal("note" in resolved, false);
  resolved.headline = "mutated";
  assert.deepEqual(await resumed.option(request(), "weekend"), expectedChoice);
  assert.equal(await resumed.option(request(), "missing"), null);
  assert.equal(await resumed.option(request(), ""), null);
  assert.equal(await resumed.option(request(), 123), null);
  assert.equal(await resumed.option(request(), "__proto__"), null);

  view = false;
  await assert.rejects(resumed.option(request(), "weekend"), /Access denied/);
  view = true;
  allowed = false;
  await assert.rejects(resumed.option(request(), "weekend"), /Access denied/);
  allowed = true;
  edit = false;
  await assert.rejects(resumed.option(request(), "weekend"), /Access denied/);
  edit = true;
  await assert.rejects(
    projectBoard({ ...options, member: () => ({ ...user, storeId: "other-store" }) }).option(request(), "weekend"),
    /Access denied/
  );
  await assert.rejects(
    projectBoard({ ...options, member: () => ({ ...user, role: "viewer" }) }).option(request(), "weekend"),
    /Access denied/
  );
  await ws.remove(projectId, resource);
  await assert.rejects(resumed.option(request(), "weekend"), /Resource unavailable/);
  await ws.add(projectId, resource);

  saved.data.documents.daily = "";
  await storage.put(key, saved);
  assert.equal((await projectBoard(options).handle(request())).status, 403);
  await assert.rejects(resumed.option(request(), "weekend"), /Comparison unavailable/);
  await assert.rejects(save(), /unavailable/);

  // Legacy home_opener v1 targets omit blockType and blockVersion together.
  const legacyId = await ws.create("Legacy opener");
  allowedIds.push(legacyId);
  const legacyPair = {
    ...pair,
    options: pair.options.map(option => ({
      ...option,
      target: {
        design: resource, base: pair.base, blockKey: pair.block,
        field: "headline", before: pair.original,
      },
    })),
  };
  const legacyBoard = projectBoard({ ...options, projectId: legacyId });
  assert.deepEqual(await legacyBoard.save(request(), legacyPair, previews), resource);
  assert.equal((await read(projectBoard({ ...options, projectId: legacyId }))).cards.length, 2);

  // Explicit undefined properties must remain present and fail validation.
  const invalidId = await ws.create("Explicit undefined target");
  allowedIds.push(invalidId);
  const invalidPair = {
    ...legacyPair,
    options: legacyPair.options.map(option => ({
      ...option,
      target: { ...option.target, blockType: undefined, blockVersion: undefined },
    })),
  };
  await assert.rejects(
    projectBoard({ ...options, projectId: invalidId }).save(request(), invalidPair, previews),
    /Invalid comparison/
  );
}
