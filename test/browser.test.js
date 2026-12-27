import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { transform } from "@astrojs/compiler-rs";
import { experimental_AstroContainer } from "astro/container";
import { chromium } from "@playwright/test";
import { RevisionRepository } from "emdash";
import { store } from "./helpers/store.js";

async function render(layout) {
  const file = "runs/template/starter/src/features/store-shell/blocks/HomeOpener.astro";
  const { css, code } = await transform(await readFile(file, "utf8"), {
    filename: "HomeOpener.astro", internalURL: "astro/compiler-runtime", resolvePath: path => path,
  });
  // Inline the compiler's scoped CSS in this test document instead of using Vite.
  await writeFile("runs/HomeOpener.mjs", code.replace(/^import "HomeOpener\.astro\?astro&type=style.*$/gm, ""));
  const { default: HomeOpener } = await import("../runs/HomeOpener.mjs");
  const astro = await experimental_AstroContainer.create();
  const html = await Promise.all(layout.map(async (value, index) => {
    assert.match(value._key, /^[a-z0-9-]+$/);
    const block = await astro.renderToString(HomeOpener, { props: { index, value } });
    return `<div data-canvas-block="${value._key}">${block}</div>`;
  }));
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      body { background:#f8f7f3; color:#192b34; font-family:system-ui; max-width:1100px; margin:0 auto; padding:0 18px;
        --store-accent:#a43d1a; --store-ink:#192b34; --store-surface:#fff; --store-bg:#fcfbf6;
        --store-surface-subtle:#ffefdb; --store-ink-border:#222e39; --store-radius-card:14px;
        --store-shadow:#222e39; --store-muted:#46515c; --font-mono:monospace;
        --dinkus-action-background:#252f39; --dinkus-action-color:white }
      header {display:flex;justify-content:space-between;align-items:center;padding-top:20px}
      ${css.join("\n")}
      ${await readFile("src/editor.css", "utf8")}
    </style><header><b>Canvas</b>Home · Design</header>
    <main data-canvas>${html.join("")}</main></html>`;
}

test("manual HomeOpener preview and exact draft across isolated browsers, no Pi or MCP", async t => {
  const { connect, home, pages, page, db } = await store(t);
  const revisions = new RevisionRepository(db);
  const original = (await connect().open()).headline;
  const sibling = { ...home.data.layout.find(b => b._key === "store-home-opener"),
    _key: "another-opener", headline: "Another opening" };
  const layout = [sibling, ...home.data.layout];
  const reordered = await revisions.create({ collection: "pages", entryId: page.id,
    data: { ...home.data, layout }, authorId: "merchant" });
  assert.ok(await pages.stageDraftRevision("pages", page.id, reordered.id, page));
  const target = '[data-canvas-block="store-home-opener"] h2';
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const editor = await readFile("src/editor.js", "utf8");
  const requests = [];

  async function device(width, height, ref) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 500, hasTouch: width < 500 });
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    await tab.route("**/*", route => { requests.push(route.request().url()); return route.abort(); });
    // Test-only bridge. Each operation goes to a newly bound EmDash host.
    for (const op of ["open", "review", "save", "outcome"]) {
      await tab.exposeFunction("canvas_" + op, (...args) => connect()[op](...args));
    }
    const revision = await revisions.findById(ref?.revision ?? reordered.id);
    await tab.setContent(await render(revision.data.layout));
    await tab.addScriptTag({ type: "module", content: editor + `
      const root = document.querySelector("[data-canvas]");
      root.addEventListener("design-saved", event => window.saved = event.detail);
      await mountEditor(root, { open: canvas_open, review: canvas_review, save: canvas_save,
        outcome: canvas_outcome }, ${JSON.stringify(ref)});
    ` });
    await tab.getByRole("status").waitFor();
    return tab;
  }

  const phone = await device(390, 844);
  assert.equal(await phone.locator("h1").innerText(), sibling.headline);
  const next = "New goods for the weekend";
  await phone.getByRole("button", { name: original }).tap();
  await phone.getByLabel("Headline", { exact: true }).fill(next);
  await phone.getByRole("button", { name: "Preview" }).tap();
  await phone.getByRole("button", { name: "Save draft" }).waitFor();
  assert.equal(await phone.locator(target).innerText(), next);
  assert.equal((await pages.findById("pages", page.id)).draftRevisionId, reordered.id);
  assert.equal(await phone.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  await phone.screenshot({ path: "runs/phone-preview.png" });
  await phone.getByRole("button", { name: "Save draft" }).tap();
  await phone.getByText("Draft saved", { exact: false }).waitFor();
  const ref = await phone.evaluate(() => window.saved);
  assert.equal(ref.revision, (await pages.findById("pages", page.id)).draftRevisionId);
  await phone.context().close();

  const laptop = await device(1366, 900, ref);
  assert.equal(await laptop.locator(target).innerText(), next);
  assert.match(await laptop.getByRole("status").innerText(), /Saved draft/);
  assert.deepEqual((await pages.findById("pages", page.id)).data, page.data);
  assert.equal(await laptop.locator("h1").innerText(), sibling.headline);
  assert.deepEqual((await revisions.findById(ref.revision)).data.layout.find(b => b._key === sibling._key), sibling);

  // Missing or duplicate markers and ambiguous headings fail before opening.
  await laptop.addScriptTag({ type: "module", content: editor + "window.mount = mountEditor;" });
  await laptop.waitForFunction(() => window.mount);
  const failures = await laptop.evaluate(async () => {
    const block = '<section data-home-opener><h1>Fallback</h1></section>';
    const key = '<div data-canvas-block="store-home-opener">';
    return Promise.all([block, key + block + "</div>" + key + block, key + block + block].map(async html => {
      const root = document.createElement("main");
      root.innerHTML = html;
      return window.mount(root, { open() { throw new Error("Opened"); } }).catch(e => e.message);
    }));
  });
  assert.deepEqual(failures, ["Expected one keyed Home opener", "Expected one keyed Home opener",
    "Expected one Home opener headline"]);
  assert.deepEqual(requests, []);
  await laptop.screenshot({ path: "runs/laptop-draft.png" });
  t.diagnostic("Saved and reopened revision " + ref.revision);
});
