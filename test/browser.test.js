import { comparison } from "../src/board/session.js";
import { renderOptions } from "./board/render.js";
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
      await tab.exposeFunction("canvas_" + op, (...args) => connect({ blockKey: "store-home-opener" })[op](...args));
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

  // Missing or duplicate markers and ambiguous headings fail before any edit controls mount.
  await laptop.addScriptTag({ type: "module", content: editor + "window.mount = mountEditor;" });
  await laptop.waitForFunction(() => window.mount);
  const failures = await laptop.evaluate(async () => {
    const block = '<section data-home-opener><h1>Fallback</h1></section>';
    const key = '<div data-canvas-block="store-home-opener">';
    return Promise.all([block, key + block + "</div>" + key + block, key + block + block].map(async html => {
      const root = document.createElement("main");
      root.innerHTML = html;
      const view = { blockKey: "store-home-opener", blockType: "home_opener", blockVersion: 1 };
      return window.mount(root, { open: () => view }).catch(e => e.message);
    }));
  });
  assert.deepEqual(failures, ["Expected one keyed hero", "Expected one keyed hero",
    "Expected one hero headline"]);
  assert.deepEqual(requests, []);
  await laptop.screenshot({ path: "runs/laptop-draft.png" });
  t.diagnostic("Saved and reopened revision " + ref.revision);
});

test("preview and save distinguish safe rejections, unknown writes and confirmed drafts", async t => {
  const { connect, page } = await store(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  tab.setDefaultTimeout(5000);
  await tab.route("**/*", route => route.abort());
  let mode, lookups = 0, saveCalls = 0;
  await tab.exposeFunction("openDesign", ref => {
    if (ref && mode.endsWith("reopen")) throw new Error("Private host error");
    return connect().open(ref);
  });
  await tab.exposeFunction("reviewHeadline", (...args) => connect().review(...args));
  await tab.exposeFunction("saveDraft", async review => {
    saveCalls++;
    if (mode === "unknown") throw new Error("Private host error");
    const saved = await connect({ coEditing: mode === "room" }).save(review);
    if (mode.startsWith("lost")) throw new Error("Response lost");
    return saved;
  });
  await tab.exposeFunction("lookup", id => { lookups++; return connect().outcome(id); });
  const editor = await readFile("src/editor.js", "utf8");
  const status = tab.getByRole("status");
  const original = await connect().open();
  const input = tab.getByLabel("Headline", { exact: true });
  const tap = name => tab.getByRole("button", { name, exact: true }).tap();
  for (mode of ["room", "unknown", "lost", "reopen", "lost-reopen"]) {
    await tab.setContent(await render(page.data.layout));
    await tab.addScriptTag({ type: "module", content: editor + `
      const root = document.querySelector("[data-canvas]");
      window.delivery = [];
      root.addEventListener("design-saved", event => window.delivery.push(["saved", event.detail]));
      const open = ref => {
        if (ref) window.delivery.push(["reopen", ref]);
        return openDesign(ref);
      };
      const onSaved = (design, reviewId) => window.delivery.push(["picker", design, reviewId]);
      await mountEditor(root, { open, review: reviewHeadline, save: saveDraft, outcome: lookup }, undefined, onSaved);
    ` });
    await tab.locator(".canvas-headline").tap();
    if (mode === "room") {
      await input.fill("   ");
      await tap("Preview");
      await status.filter({ hasNotText: "Home / Headline" }).waitFor();
      assert.match(await status.innerText(), /Enter a new headline/);
      assert.ok(await input.isEditable());
    }
    await input.fill("A fresh start " + mode);
    await tap("Preview");
    await tab.getByRole("button", { name: "Save draft" }).waitFor();
    await tap("Save draft");
    await tab.locator(".canvas-review").waitFor({ state: "hidden" });
    const text = await status.innerText();
    assert.doesNotMatch(text, /Private host error/);
    if (mode === "room") {
      await tab.screenshot({ path: "runs/room-guidance.png" });
      assert.match(text, /Use the native editor/);
      assert.doesNotMatch(text, /unconfirmed/);
    }
    if (mode === "unknown") {
      assert.match(text, /Save unconfirmed/);
      assert.ok(await tab.locator(".canvas-headline").isDisabled());
    }
    const delivery = await tab.evaluate(() => window.delivery);
    const current = await connect().open();
    if (mode === "room" || mode === "unknown") {
      assert.deepEqual(current, original);
      assert.deepEqual(delivery, []);
    } else {
      assert.equal(current.headline, "A fresh start " + mode);
      const reviewId = delivery[1]?.[2];
      assert.deepEqual(delivery, [
        ["saved", current.resource], ["picker", current.resource, reviewId], ["reopen", current.resource],
      ]);
      assert.deepEqual(await connect().outcome(reviewId), current.resource);
      assert.match(text, /Draft saved/);
      if (mode.endsWith("reopen")) assert.match(text, /reopen/i);
    }
  }
  assert.equal(lookups, 4);
  assert.equal(saveCalls, 5);
});

test("a board choice needs a separate human save and hands off its exact review", async t => {
  const { connect, page, pages, db, user } = await store(t);
  const { resource, base, headline: before } = await connect().open();
  const option = { id: "idea", label: "Option B", by: "Pi fixture", headline: "Made for the weekend" };
  const target = { design: resource, base, before, blockKey: "store-home-opener", field: "headline" };
  const pair = { resource, base, original: before, layout: page.data.layout, block: target.blockKey,
    options: [{ id: "mine", label: "Option A", by: "Mira", headline: "Small joys" }, option] };
  const sync = comparison({ db, pair });
  const previews = await renderOptions(pair);
  let allowed = true, rooms = true, saves = 0;
  const editor = () => connect({
    coEditing: rooms,
    resolveOption: id => {
      const choice = pair.options.find(o => o.id === id);
      return allowed && choice && { ...choice, target };
    },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  tab.setDefaultTimeout(5000);
  await tab.route("**/*", r => r.abort());
  await tab.exposeFunction("syncBoard", async () => {
    const state = await sync(() => ({ ...user, name: "Mira" }));
    for (const card of state.cards) card.preview = previews[card.id];
    return state;
  });
  await tab.exposeFunction("openDesign", ref => editor().open(ref));
  await tab.exposeFunction("reviewOption", (base, id) => editor().reviewOption(base, id));
  await tab.exposeFunction("saveDraft", async review => {
    saves++;
    await editor().save(review);
    throw new Error("Lost response");
  });
  await tab.exposeFunction("outcome", id => editor().outcome(id));
  await tab.setContent(await render(page.data.layout));
  await tab.addStyleTag({ path: "src/board/view.css" });
  await tab.addScriptTag({ type: "module", content: await readFile("src/board/view.js", "utf8") +
    await readFile("src/editor.js", "utf8") + `
      const root = document.querySelector("[data-canvas]");
      const board = document.body.appendChild(document.createElement("div"));
      const port = { open: openDesign, reviewOption, save: saveDraft, outcome };
      const editor = await mountEditor(root, port, undefined, (design, reviewId) => {
        window.saved = { design, reviewId };
        throw new Error("Picker offline");
      });
      root.hidden = true;
      const stop = mountBoard(board, syncBoard, async id => {
        const ready = await editor.previewOption(id);
        if (ready) { board.hidden = true; root.hidden = false; }
        return ready;
      });
      window.back = () => { board.hidden = false; root.hidden = true; };
    ` });
  await tab.getByRole("button", { name: "Compare", exact: true }).tap();
  const choose = () => tab.getByRole("button", { name: "Preview Option B" }).tap();
  await choose();
  await tab.getByText(/Proposal only/).waitFor();
  assert.equal(await tab.getByRole("button", { name: "Save draft" }).count(), 0);
  await tab.getByRole("button", { name: "Dismiss" }).tap();
  await tab.evaluate(() => window.back());
  rooms = false;
  allowed = false;
  await choose();
  await tab.getByText("Retry preview").waitFor();
  allowed = true;
  await choose();
  await tab.getByText(/Option B · Pi fixture/).waitFor();
  assert.equal(await tab.locator(".canvas-review strong").innerText(), option.headline);
  assert.deepEqual(await editor().open(), await connect().open(resource));
  assert.equal(saves, 0);
  await tab.screenshot({ path: "runs/option-preview.png" });
  await tab.getByRole("button", { name: "Save draft" }).tap();
  await tab.getByText(/Draft saved.*picker/).waitFor();
  const { design, reviewId } = await tab.evaluate(() => window.saved);
  assert.deepEqual(await editor().outcome(reviewId), design);
  assert.equal((await editor().open(design)).headline, option.headline);
  const current = await pages.findById("pages", page.id);
  assert.equal(current.draftRevisionId, design.revision);
  assert.equal(current.liveRevisionId, page.liveRevisionId);
  assert.deepEqual(current.data, page.data);
  assert.equal(saves, 1);
});
