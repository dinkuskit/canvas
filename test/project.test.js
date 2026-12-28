import assert from "node:assert/strict";
import { projectBoard } from "../src/board/host.js";
import { projectComparison } from "../src/board/project.js";
import { alternatives } from "./board/http.js";
import { projects } from "./board/projects.js";
import test from "node:test";
import { store } from "./helpers/store.js";
import { projectCases } from "./board/project-cases.js";

test("saved project isolation, integrity, access and restart on SQLite", async t => {
  await projectCases(await store(t));
});

test("projectBoard.option feeds canvas.reviewOption and save with live checks", async t => {
  const { db, connect, user } = await store(t);
  const view = await connect().open();
  const target = {
    design: view.resource, base: view.base, blockKey: view.blockKey,
    blockType: view.blockType, blockVersion: view.blockVersion,
    field: view.field, before: view.value,
  };
  const pair = {
    resource: view.resource, base: view.base, block: view.blockKey,
    options: [
      { id: "weekend", label: "Option A", by: "Mira", headline: "Made for the weekend", target },
      { id: "daily", label: "Option B", by: "Jon", headline: "Everyday goods", target },
    ],
  };
  const ws = projects(db, () => true, async ref => !!await connect().open(ref));
  const projectId = await ws.create("Option apply");
  const origin = "https://example.test";
  const options = { db, origin, projectId, resource: view.resource, workspace: () => ws, member: () => user };
  const post = () => new Request(origin, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ includePreviews: true }),
  });
  const docs = { weekend: "<h1>Weekend</h1>", daily: "<h1>Daily</h1>" };
  const board = projectBoard(options);
  await board.save(post(), pair, docs);

  const comparison = projectComparison(options);
  assert.deepEqual(await comparison.option(post(), "weekend"), pair.options[0]);
  assert.equal(await board.option(post(), "missing"), null);

  const editor = connect({ resolveOption: id => board.option(post(), id) });
  const review = await editor.reviewOption(view.base, "weekend");
  assert.equal(review.headline, "Made for the weekend");
  const next = await editor.save(review);
  assert.equal((await connect().open(next)).headline, "Made for the weekend");
  // Option remains readable for the historical Design, while reviewOption on the new base rejects.
  assert.deepEqual(await board.option(post(), "weekend"), pair.options[0]);
  await assert.rejects(editor.reviewOption((await connect().open()).base, "weekend"), /Option changed/);
});

test("a later EmDash draft cannot replace the linked Design or its previews", async t => {
  const { db, connect, user, page } = await store(t);
  const pair = await alternatives(connect, page);
  const ws = projects(db, () => true, async ref => !!await connect().open(ref));
  const projectId = await ws.create("Launch");
  const origin = "https://example.test";
  const options = { db, origin, projectId, resource: pair.resource, workspace: () => ws, member: () => user };
  const post = () => new Request(origin, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ includePreviews: true }),
  });
  const docs = { weekend: "<h1>Weekend</h1>", daily: "<h1>Daily</h1>" };
  await projectBoard(options).save(post(), pair, docs);
  const next = await connect().save(await connect().review(pair.base, "New draft"));
  const restarted = projectBoard(options);
  const result = await (await restarted.handle(post())).json();
  assert.equal(result.current, false);
  assert.equal(result.original, pair.original);
  assert.equal(result.revision, pair.resource.revision);
  assert.ok(result.cards[0].preview.endsWith(docs.weekend));
  await assert.rejects(restarted.save(post(), pair, docs), /Design changed/);
  assert.deepEqual((await connect().open()).resource, next);
});
