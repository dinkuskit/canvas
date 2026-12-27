import test from "node:test";
import assert from "node:assert/strict";
import { store } from "./helpers/store.js";

async function setup(t) {
  const { connect, user } = await store(t);
  const view = await connect().open();
  const target = {
    design: view.resource, base: view.base, blockKey: "store-home-opener",
    field: "headline", before: view.headline,
  };
  const option = {
    id: "option-1", by: "designer", label: "Fresh opening",
    headline: "Discover our latest collection", target,
  };
  const calls = [];
  const port = connect({
    resolveOption: async id => {
      calls.push(id);
      return id === option.id ? structuredClone(option) : null;
    },
  });
  return { connect, user, view, option, target, calls, port };
}

test("review previews a current option and explicit save re-resolves it once", async t => {
  const { port, view, option, calls } = await setup(t);
  const { id, by, label, headline } = option;
  const review = await port.reviewOption(view.base, id);
  assert.equal(review.headline, headline);
  assert.deepEqual(review.option, { id, by, label });
  assert.deepEqual(await port.open(), view);
  assert.deepEqual(calls, [id]);
  await port.save(structuredClone(review));
  assert.deepEqual(calls, [id, id]);
  const current = await port.open();
  assert.equal(current.headline, headline);
  assert.equal(current.draft, true);
  assert.deepEqual(await port.outcome(review.id), current.resource);
  await assert.rejects(port.save(review));
  const historical = await port.open(view.resource);
  assert.equal(historical.historical, true);
  assert.equal(historical.headline, view.headline);
  await assert.rejects(port.reviewOption(historical.base, id));
  await assert.rejects(port.reviewOption(current.base, id));
  assert.deepEqual(await port.open(), current);
});

for (const [name, change] of Object.entries({
  entry: target => { target.design = { ...target.design, id: "other-entry" }; },
  store: target => { target.design = { ...target.design, storeId: "other-store" }; },
  revision: target => { target.design = { ...target.design, revision: "other-revision" }; },
  field: target => { target.field = "subtitle"; },
  key: target => { target.blockKey = "other-block"; },
  before: target => { target.before = "Different opening"; },
  base: target => { target.base = "other-base"; },
})) {
  test(`rejects a different target ${name} at selection and save`, async t => {
    const { port, view, option, target } = await setup(t);
    const review = await port.reviewOption(view.base, option.id);
    change(target);
    await assert.rejects(port.save(review));
    await assert.rejects(port.reviewOption(view.base, option.id));
    assert.deepEqual(await port.open(), view);
  });
}

for (const field of ["headline", "by", "label", "id"]) {
  test(`save rejects changed ${field} or withdrawn resolution`, async t => {
    const { port, view, option, calls } = await setup(t);
    const review = await port.reviewOption(view.base, option.id);
    option[field] = "replacement";
    await assert.rejects(port.save(review));
    assert.deepEqual(calls, ["option-1", "option-1"]);
    assert.deepEqual(await port.open(), view);
  });
}

test("a peer save invalidates the option review and its original base", async t => {
  const { connect, user, port, view, option } = await setup(t);
  const review = await port.reviewOption(view.base, option.id);
  const peer = connect({ actor: () => ({ ...user, id: "other-editor" }) });
  await peer.save(await peer.review(view.base, "Peer headline"));
  await assert.rejects(port.save(review));
  await assert.rejects(port.reviewOption(view.base, option.id));
  assert.equal((await port.open()).headline, "Peer headline");
});

test("a review cannot change provenance, bypass resolution or escape a room", async t => {
  const { connect, view, option, port } = await setup(t);
  const review = await port.reviewOption(view.base, option.id);
  await assert.rejects(port.save({ ...review, option: { ...review.option, by: "Another author" } }));
  await assert.rejects(connect().save(review));
  await assert.rejects(connect({ resolveOption: () => null }).save(review));
  const room = connect({ coEditing: true, resolveOption: () => option });
  const proposal = await room.reviewOption(view.base, option.id);
  assert.equal(proposal.proposalOnly, true);
  await assert.rejects(room.save(proposal), /native editor/);
  await assert.rejects(port.save(proposal), /native editor/);
  assert.deepEqual(await port.open(), view);
  assert.equal(await port.outcome(proposal.id), null);
});
