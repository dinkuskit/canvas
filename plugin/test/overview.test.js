import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import plugin from "../dist/plugin.mjs";

function makeMemoryCollection() {
  const rows = new Map();
  let seq = 0;
  return {
    rows,
    seed(id, data) {
      rows.set(id, { value: structuredClone(data), revision: `rev-${++seq}` });
    },
    async get(id) {
      return rows.has(id) ? structuredClone(rows.get(id).value) : null;
    },
    async getVersioned(id) {
      return rows.has(id) ? structuredClone(rows.get(id)) : null;
    },
    async put(id, data) {
      rows.set(id, { value: structuredClone(data), revision: `rev-${++seq}` });
    },
    async delete(id) {
      return rows.delete(id);
    },
    async compareAndSet(id, expectedRevision, data) {
      const current = rows.get(id);
      if ((current?.revision ?? null) !== expectedRevision) return { applied: false };
      const next = { value: structuredClone(data), revision: `rev-${++seq}` };
      rows.set(id, next);
      return { applied: true, revision: next.revision };
    },
    async compareAndDelete(id, expectedRevision) {
      const current = rows.get(id);
      if (!current || current.revision !== expectedRevision) return { applied: false };
      rows.delete(id);
      return { applied: true };
    },
    async updateIf(id, { where = {}, set = {} }) {
      const current = rows.get(id);
      if (!current) return { applied: false };
      for (const [key, expected] of Object.entries(where)) {
        if (current.value[key] !== expected) return { applied: false };
      }
      const next = { value: { ...structuredClone(current.value), ...structuredClone(set) }, revision: `rev-${++seq}` };
      rows.set(id, next);
      return { applied: true, data: structuredClone(next.value) };
    },
    async query(opts = {}) {
      const items = [...rows.entries()]
        .map(([id, row]) => ({ id, data: structuredClone(row.value) }))
        .filter(({ data }) => {
          if (!opts.where) return true;
          for (const [field, cond] of Object.entries(opts.where)) {
            const actual = data[field];
            if (cond && typeof cond === "object") {
              if ("gt" in cond && !(actual > cond.gt)) return false;
              if ("lte" in cond && !(actual <= cond.lte)) return false;
              if ("in" in cond && !cond.in.includes(actual)) return false;
              continue;
            }
            if (actual !== cond) return false;
          }
          return true;
        });
      return { items, hasMore: false };
    },
  };
}

function makeCtx(boardUrlValue) {
  const proposals = makeMemoryCollection();
  const shares = makeMemoryCollection();
  return {
    proposals,
    shares,
    ctx: {
      site: { url: "https://events.example" },
      plugin: { id: "dinkus-canvas" },
      settings: {
        get: async key => (key === "boardUrl" ? boardUrlValue : undefined),
      },
      storage: { proposals, shares },
    },
  };
}

function panelRoute(input) {
  return {
    input,
    request: { url: "https://events.example/_emdash/api/plugins/dinkus-canvas/editor/panel", method: "POST", headers: {} },
    user: { id: "u-1", name: "Pat" },
    ui: { surface: "content-editor-panel", entry: { collection: "pages", id: "home" } },
  };
}

function assertNoManualWordingForm(response, label) {
  for (const block of response.blocks) {
    if (block.type === "form") {
      assert.notEqual(block.block_id, "propose", `${label}: must not render manual propose form`);
      assert.notEqual(block.submit?.action_id, "propose", `${label}: must not render Add proposal submit`);
      assert.notEqual(block.submit?.label, "Add proposal", `${label}: must not render Add proposal button`);
      for (const field of block.fields ?? []) {
        assert.notEqual(field.label, "New wording", `${label}: must not render manual New wording input`);
      }
    }
    if (block.type === "actions") {
      for (const el of block.elements ?? []) {
        assert.notEqual(el.action_id, "compose", `${label}: must not render legacy compose button`);
        assert.notEqual(el.label, "Suggest wording", `${label}: must not render Suggest wording button`);
      }
    }
  }
}

test("overview shows 1-Click Deploy Board to Cloudflare button when no board is configured and preserves manifest boundaries", async () => {
  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  const sourceManifestRaw = await readFile(new URL("../emdash-plugin.jsonc", import.meta.url), "utf8");
  assert.deepEqual(manifest.capabilities, ["admin.editor-draft:read", "admin.editor-draft:patch"]);
  assert.deepEqual(manifest.allowedHosts, []);
  assert.equal(manifest.routes.some(r => r.public), false);
  assert.doesNotMatch(sourceManifestRaw, /Propose a page headline/i);
  assert.match(sourceManifestRaw, /Visual Board/i);
  assert.equal(manifest.admin.settingsSchema.boardUrl.label, "Board address");

  const withoutBoard = await plugin.routes.admin.handler({ input: { type: "page_load" } }, makeCtx("").ctx);
  const actions = withoutBoard.blocks.find(b => b.type === "actions");
  assert.ok(actions, "expected actions block with deploy button when boardUrl is empty");
  const link = actions.elements.find(el => el.type === "link");
  assert.equal(link.label, "1-Click Deploy Board to Cloudflare");
  assert.equal(
    link.target.url,
    "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker",
  );

  const withBoard = await plugin.routes.admin.handler({ input: { type: "page_load" } }, makeCtx("https://board.example/open").ctx);
  assert.equal(
    withBoard.blocks.some(b => b.type === "actions" && b.elements.some(el => el.label === "1-Click Deploy Board to Cloudflare")),
    false,
  );
  assert.ok(withBoard.blocks.some(b => b.type === "context" && b.text === "Nothing is shared."));
});

test("editor sidebar panel omits manual wording-input form while supporting board sharing, Open board link, board_propose review/apply, and legacy proposals", async () => {
  const draft = {
    entryId: "home",
    baseRevision: "rev-1",
    fields: {
      title: "Home",
      layout: [
        { _type: "store_hero", _version: 1, _key: "opener", headline: "Everyday essentials", deck: "Shop." },
      ],
    },
  };

  // 1. Without boardUrl: no manual wording form, no Share to board button, shows 1-Click Deploy guidance,
  //    ignores legacy compose/propose requests without creating proposals, and keeps pre-existing proposals actionable.
  const unconfigured = makeCtx("");
  const legacyId = "legacy-editor-proposal";
  unconfigured.proposals.seed(legacyId, {
    entryId: "home",
    target: { field: "layout", blockKey: "opener", blockType: "store_hero", blockField: "headline" },
    label: "Store hero headline",
    before: "Everyday essentials",
    text: "Legacy proposal headline",
    by: "Old Editor",
    source: "editor",
    status: "open",
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  const panelNoBoard = await plugin.routes["editor/panel"].handler(panelRoute({ type: "panel_load" }), unconfigured.ctx);
  assertNoManualWordingForm(panelNoBoard, "panel_load without boardUrl");
  assert.equal(
    panelNoBoard.blocks.some(b => b.type === "actions" && b.elements.some(e => e.action_id === "share_picker")),
    false,
    "Share to board must stay hidden when boardUrl is empty",
  );
  assert.ok(
    panelNoBoard.blocks.some(b => b.type === "actions" && b.elements.some(e => e.label === "1-Click Deploy Board to Cloudflare")),
    "expected 1-Click Deploy guidance in editor panel when boardUrl is empty",
  );
  assert.ok(
    panelNoBoard.blocks.some(b => b.type === "section" && b.text === "Legacy proposal headline"),
    "pre-existing stored proposals must remain readable and actionable",
  );

  // Legacy compose and propose actions do not render a wording form or write any proposal.
  const legacyCompose = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "compose", draft }),
    unconfigured.ctx,
  );
  assertNoManualWordingForm(legacyCompose, "legacy compose action");
  const legacyPropose = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "form_submit", action_id: "propose", values: { target: "title", text: "Manual edit" }, draft }),
    unconfigured.ctx,
  );
  assertNoManualWordingForm(legacyPropose, "legacy propose form_submit");
  assert.equal(unconfigured.proposals.rows.size, 1, "propose form_submit must not create new proposals");

  // Pre-existing legacy proposal can still be approved and applied.
  await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "approve", value: legacyId, draft }),
    unconfigured.ctx,
  );
  const legacyPlaced = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "place", value: legacyId, draft }),
    unconfigured.ctx,
  );
  assert.equal(legacyPlaced.patch?.type, "editor-draft-patch");
  assert.equal(legacyPlaced.patch?.operations?.[0]?.value?.[0]?.headline, "Legacy proposal headline");

  // 2. With boardUrl configured: panel has Share to board (no manual wording form), share_picker shows only share form,
  //    sharing produces Open board link, and board_propose proposals arrive for approve + apply.
  const configured = makeCtx("https://board.example/open");
  const panelWithBoard = await plugin.routes["editor/panel"].handler(panelRoute({ type: "panel_load" }), configured.ctx);
  assertNoManualWordingForm(panelWithBoard, "panel_load with boardUrl");
  assert.ok(
    panelWithBoard.blocks.some(b => b.type === "actions" && b.elements.some(e => e.action_id === "share_picker" && e.label === "Share to board")),
  );

  const picker = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "share_picker", draft }),
    configured.ctx,
  );
  assertNoManualWordingForm(picker, "share_picker");
  const forms = picker.blocks.filter(b => b.type === "form");
  assert.equal(forms.length, 1, "share_picker must render only the Share with board form");
  assert.equal(forms[0].block_id, "share");
  assert.equal(forms[0].submit.action_id, "share");

  const shared = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "form_submit", action_id: "share", values: { target: "layout:opener" }, draft }),
    configured.ctx,
  );
  assertNoManualWordingForm(shared, "panel after sharing");
  const openBoardLink = shared.blocks
    .filter(b => b.type === "actions")
    .flatMap(b => b.elements)
    .find(e => e.type === "link" && e.label === "Open board");
  assert.ok(openBoardLink, "expected Open board link after sharing");
  const openUrl = new URL(openBoardLink.target.url);
  assert.deepEqual([...openUrl.searchParams.keys()], ["site", "plugin", "share"]);
  const shareId = openUrl.searchParams.get("share");

  const proposed = await plugin.routes["board/propose"].handler(
    { input: { share: shareId, text: "Board crafted headline" }, user: { id: "u-2", name: "Designer" } },
    configured.ctx,
  );
  assert.equal(proposed.status, "open");
  assert.ok(proposed.id);

  const afterBoardPropose = await plugin.routes["editor/panel"].handler(panelRoute({ type: "panel_load" }), configured.ctx);
  assertNoManualWordingForm(afterBoardPropose, "panel with incoming board proposal");
  assert.ok(afterBoardPropose.blocks.some(b => b.type === "section" && b.text === "Board crafted headline"));

  await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "approve", value: proposed.id, draft }),
    configured.ctx,
  );
  const applied = await plugin.routes["editor/panel"].handler(
    panelRoute({ type: "block_action", action_id: "place", value: proposed.id, draft }),
    configured.ctx,
  );
  assert.equal(applied.patch?.type, "editor-draft-patch");
  assert.equal(applied.patch?.operations?.[0]?.field, "layout");
  assert.equal(applied.patch?.operations?.[0]?.value?.[0]?.headline, "Board crafted headline");
});
