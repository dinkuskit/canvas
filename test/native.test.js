import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { Role } from "@emdash-cms/auth";
import { applySeed, ContentRepository, createEditable, RevisionRepository } from "emdash";
import { nativeHost } from "./native/runtime.js";

test("native title edit and guarded layout saves share a draft with Canvas", async t => {
  const { runtime, renderToolbar, saveContent } = await nativeHost(t, false);
  const { db } = runtime;
  const { version, collections, blockTypes, content } = JSON.parse(
    await readFile("runs/template/starter/seed/seed.json", "utf8"));
  const pages = collections.find(c => c.slug === "pages");
  const home = content.pages.find(p => p.slug === "home");
  await applySeed(db, { version, collections: [pages], blockTypes, content: { pages: [home] } },
    { includeContent: true });
  const user = { id: "merchant", role: Role.EDITOR };
  await db.insertInto("users").values({ ...user, email: "merchant@example.invalid", disabled: 0 }).execute();
  const repo = new ContentRepository(db);
  const page = await repo.findBySlug("pages", "home");
  const { id } = page;
  assert.equal(runtime.rooms, null);
  const nativeSave = body => saveContent(runtime, { collection: "pages", id, user, body });
  const nativeRead = async () => (await runtime.handleContentGetForWrite("pages", id)).data;

  // Only a top-level string is inline-editable. The layout is a blocks field.
  const fields = Object.fromEntries(pages.fields.map(f => [f.slug, { kind: f.type, label: f.label }]));
  assert.equal(fields.layout.kind, "blocks");
  const toolbar = renderToolbar({ editMode: true, isPreview: false, labels: {
    editMode: "Edit", publish: "Publish", published: "Published", draft: "Draft",
    unpublishedChanges: "Unpublished changes", openInAdmin: "Admin", hideToolbar: "Hide",
    saved: "Saved", unsaved: "Unsaved", saving: "Saving", commentOnField: "Comment",
    commentsOnField: "Comments", commentsOnFieldCount: "Comments",
  } });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  tab.setDefaultTimeout(5000);
  const writes = [];
  const unexpected = [];
  await tab.route("**/*", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body:
      '<!doctype html><meta name="viewport" content="width=device-width"><body><h1></h1>' + toolbar });
    if (path === "/_emdash/api/manifest") return route.fulfill({ json: { collections: { pages: { fields } } } });
    if (path === `/_emdash/api/content/pages/${id}/threads`) return route.fulfill({ json: { data: { items: [] } } });
    if (path === `/_emdash/api/content/pages/${id}` && request.method() === "PUT") {
      const body = request.postDataJSON();
      writes.push(body);
      const result = await nativeSave(body);
      return route.fulfill({ status: result.success ? 200 : 409, json: result });
    }
    unexpected.push(path);
    return route.abort();
  });
  await tab.goto("http://fixture.invalid/");
  const title = tab.locator("h1");
  await title.evaluate((node, { annotation, text }) => {
    node.setAttribute("data-emdash-ref", annotation);
    node.textContent = text;
  }, { annotation: createEditable("pages", id).title["data-emdash-ref"], text: home.data.title });
  await title.tap();
  await tab.locator("[data-emdash-editing]").fill("Weekend shop");
  await title.press("Tab");
  await tab.getByText("Saved", { exact: true }).waitFor();
  await tab.screenshot({ path: "runs/native-title.png" });
  assert.deepEqual(writes, [{ data: { title: "Weekend shop" } }]);
  assert.deepEqual(unexpected, []);
  assert.equal((await nativeRead()).item.data.title, "Weekend shop");
  await tab.close();

  // A nested headline changes through the whole layout with an explicit _rev.
  const { canvas } = await import("../src/index.js");
  const port = canvas({ db, entryId: id, storeId: "demo", coEditing: false, actor: () => ({ ...user, storeId: "demo" }) });
  const review = async text => port.review((await port.open()).base, text);
  const stale = await review("First Canvas edit");
  const before = await nativeRead();
  const layout = before.item.data.layout;
  const opener = layout.find(b => b._key === "store-home-opener");
  opener.headline = "Native draft headline";
  const edit = await nativeSave({ data: { layout }, _rev: before._rev });
  assert.ok(edit.success, edit.error?.message);
  await assert.rejects(port.save(stale), /Page changed/);
  assert.equal((await port.open()).headline, opener.headline);
  const design = await port.save(await review("Second Canvas edit"));
  const conflict = await nativeSave({ data: { layout }, _rev: edit.saved.rev });
  assert.equal(conflict.error.code, "CONFLICT");
  const final = await nativeRead();
  assert.equal(final.item.draftRevisionId, design.revision);
  assert.equal(final.item.data.title, "Weekend shop");
  assert.equal(final.item.data.layout.find(b => b._key === opener._key).headline, "Second Canvas edit");
  assert.deepEqual((await repo.findById("pages", id)).data, page.data);
  assert.equal((await new RevisionRepository(db).findById(design.revision)).data.title, "Weekend shop");
});
