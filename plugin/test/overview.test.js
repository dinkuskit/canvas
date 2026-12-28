import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import plugin from "../dist/plugin.mjs";

function makeCtx(boardUrlValue) {
  return {
    site: { url: "https://events.example" },
    plugin: { id: "dinkus-canvas" },
    settings: {
      get: async key => (key === "boardUrl" ? boardUrlValue : undefined),
    },
    storage: {
      proposals: {
        query: async () => ({ items: [] }),
      },
      shares: {
        query: async () => ({ items: [] }),
        delete: async () => false,
      },
    },
  };
}

test("overview shows 1-Click Deploy Board to Cloudflare button when no board is configured and preserves manifest boundaries", async () => {
  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.capabilities, ["admin.editor-draft:read", "admin.editor-draft:patch"]);
  assert.deepEqual(manifest.allowedHosts, []);
  assert.equal(manifest.routes.some(r => r.public), false);

  const withoutBoard = await plugin.routes.admin.handler({ input: { type: "page_load" } }, makeCtx(""));
  const actions = withoutBoard.blocks.find(b => b.type === "actions");
  assert.ok(actions, "expected actions block with deploy button when boardUrl is empty");
  const link = actions.elements.find(el => el.type === "link");
  assert.equal(link.label, "1-Click Deploy Board to Cloudflare");
  assert.equal(
    link.target.url,
    "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker",
  );

  const withBoard = await plugin.routes.admin.handler({ input: { type: "page_load" } }, makeCtx("https://board.example/open"));
  assert.equal(
    withBoard.blocks.some(b => b.type === "actions" && b.elements.some(el => el.label === "1-Click Deploy Board to Cloudflare")),
    false,
  );
  assert.ok(withBoard.blocks.some(b => b.type === "context" && b.text === "Nothing is shared."));
});
