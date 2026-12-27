import test from "node:test";
import assert from "node:assert/strict";
import { RevisionRepository } from "emdash";
import { Role } from "@emdash-cms/auth";
import { checkRollback } from "./d1-cases.js";
import { store } from "./helpers/store.js";

test("stage only the headline, recover a lost response and reopen the exact prior revision", async t => {
  const { connect, pages, page, db } = await store(t);
  const phone = connect();
  const start = await phone.open();
  const review = await phone.review(start.base, "For the long weekend");
  assert.deepEqual(await phone.open(), start);
  const design = await phone.save(review);
  assert.deepEqual(await connect().outcome(review.id), design);
  await assert.rejects(phone.save(review), /expired or changed/);
  const current = await pages.findById("pages", page.id);
  assert.equal(current.status, "published");
  assert.equal(current.liveRevisionId, page.liveRevisionId);
  assert.deepEqual(current.data, page.data);
  assert.equal(current.draftRevisionId, design.revision);
  const revisions = new RevisionRepository(db);
  const prior = await revisions.findById(page.liveRevisionId);
  const edited = await revisions.findById(design.revision);
  assert.equal(edited.authorId, "merchant");
  prior.data.layout[0].headline = review.headline;
  assert.deepEqual(edited.data, prior.data);
  const laptop = connect();
  const saved = await laptop.open(design);
  assert.equal(saved.headline, review.headline);
  assert.equal(saved.draft, true);
  await laptop.save(await laptop.review(saved.base, "Another draft"));
  assert.deepEqual(await laptop.open(design), { ...saved, historical: true, draft: false, base: null });
  const restore = await laptop.review((await laptop.open()).base, saved.headline);
  await laptop.save(restore);
  assert.equal((await laptop.open()).headline, saved.headline);
  assert.deepEqual(await laptop.outcome(review.id), design);
  for (const change of [{ storeId: "foreign" }, { id: "other" }, { owner: "pi" }, { revision: "absent" }]) {
    await assert.rejects(laptop.open({ ...design, ...change }), /unavailable/);
  }
});

test("two editors starting together produce one draft and one explicit conflict", async t => {
  const { connect, user, db, page } = await store(t);
  const a = connect();
  const b = connect({ actor: () => ({ ...user, id: "other-editor" }) });
  const { base } = await a.open();
  const [first, second] = await Promise.all([a.review(base, "Phone"), b.review(base, "Laptop")]);
  const outcomes = await Promise.allSettled([a.save(first), b.save(second)]);
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1);
  assert.match(outcomes.find(r => r.status === "rejected").reason.message, /Page changed/);
  assert.equal((await new RevisionRepository(db).findByEntry("pages", page.id)).length, 2);
  await assert.rejects(b.review(base, "Stale"), /Page changed/);
});

test("revocation, tampering, an expired review and a different actor cannot save", async t => {
  const { user, connect } = await store(t);
  let clock = 0;
  const editor = connect({ now: () => clock });
  const initial = await editor.open();
  for (const bad of [" ", "a".repeat(161), initial.headline, { approved: true }]) {
    await assert.rejects(editor.review(initial.base, bad), /headline/);
  }
  const review = await editor.review(initial.base, "A new season");
  for (const key of Object.keys(review)) {
    await assert.rejects(editor.save({ ...review, [key]: "changed" }), /expired or changed/);
  }
  user.id = "other";
  await assert.rejects(editor.save(review), /expired or changed/);
  user.id = "merchant";
  user.storeId = "other";
  await assert.rejects(editor.save(review), /denied/);
  user.storeId = "demo";
  user.role = Role.AUTHOR;
  await assert.rejects(editor.open(), /denied/);
  await assert.rejects(editor.save(review), /denied/);
  await assert.rejects(editor.outcome(review.id), /denied/);
  user.role = Role.EDITOR;
  clock = review.expires;
  await assert.rejects(editor.save(review), /expired/);
  assert.deepEqual(await editor.open(), initial);
  assert.equal(await editor.outcome(review.id), null);
});

test("a newer review supersedes the old one and historical revisions are read-only", async t => {
  const { connect } = await store(t);
  const editor = connect();
  const { base } = await editor.open();
  const first = await editor.review(base, "Option one");
  const second = await editor.review(base, "Option two");
  await assert.rejects(editor.save(first), /expired or changed/);
  const ref = await editor.save(second);
  await editor.save(await editor.review((await editor.open()).base, "Option three"));
  const history = await editor.open(ref);
  assert.equal(history.headline, "Option two");
  await assert.rejects(editor.review(history.base, "Overwrite"), /Page changed/);
});

test("SQLite rolls back every partial save, then retries the unconsumed review", async t => {
  await checkRollback(await store(t));
});

test("standalone saves require co-editing to be disabled, even if the room is idle", async t => {
  const { connect } = await store(t);
  const port = connect();
  const before = await port.open();
  const pending = await port.review(before.base, "A private preview");
  for (const coEditing of [undefined, null, true]) {
    const guarded = connect({ coEditing });
    await assert.rejects(guarded.save(pending), /native editor/);
    assert.equal(await guarded.outcome(pending.id), null);
    assert.deepEqual(await guarded.open(), before);
  }
  const { setRoomNotifier, clearRoomNotifier } = await import("emdash/internal/co-editing/notifications");
  const notifier = {};
  setRoomNotifier(notifier);
  try {
    await assert.rejects(port.save(pending), /native editor/);
    assert.deepEqual(await port.open(), before);
  } finally {
    clearRoomNotifier(notifier);
  }
});
