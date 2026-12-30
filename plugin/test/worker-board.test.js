import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "@playwright/test";
import workerdPkg from "workerd";
import { contentRows, freePort, startSite } from "./site.js";

const workerdBin = typeof workerdPkg === "string" ? workerdPkg : workerdPkg.default;
const runs = fileURLToPath(new URL("../.site/", import.meta.url));
const wranglerConfig = fileURLToPath(new URL("../../worker/wrangler.jsonc", import.meta.url));
const workerSrcDir = fileURLToPath(new URL("../../worker/src", import.meta.url));
const captureDir = process.env.CANVAS_CAPTURE_DIR || "";

async function until(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error(`Timed out: ${label}`);
}

async function startWorker({ port, rootDir, allowedOrigins }) {
  const wrangler = JSON.parse(await readFile(wranglerConfig, "utf8"));
  const doBinding = wrangler.durable_objects.bindings[0];
  const doDiskDir = join(rootDir, "do-disk");
  await mkdir(doDiskDir, { recursive: true });
  const rel = name => relative(rootDir, join(workerSrcDir, name)).replaceAll("\\", "/");
  const capnpPath = join(rootDir, "workerd.capnp");
  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
    (name = "do-disk", disk = (path = ${JSON.stringify(doDiskDir)}, writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:0", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed ${JSON.stringify(rel("index.js"))}),
    (name = "auth.js", esModule = embed ${JSON.stringify(rel("auth.js"))}),
    (name = "room.js", esModule = embed ${JSON.stringify(rel("room.js"))}),
    (name = "board-assets.js", esModule = embed ${JSON.stringify(rel("board-assets.js"))}),
  ],
  compatibilityDate = ${JSON.stringify(wrangler.compatibility_date)},
  globalOutbound = "internet",
  durableObjectStorage = (localDisk = "do-disk"),
  durableObjectNamespaces = [
    (className = ${JSON.stringify(doBinding.class_name)}, uniqueKey = "canvas-board-room", enableSql = true),
  ],
  bindings = [
    (name = ${JSON.stringify(doBinding.name)}, durableObjectNamespace = ${JSON.stringify(doBinding.class_name)}),
    (name = "ALLOWED_EMDASH_ORIGINS", text = ${JSON.stringify(allowedOrigins)}),
  ],
);
`;
  await writeFile(capnpPath, capnp);
  const child = spawn(workerdBin, [
    "serve",
    capnpPath,
    "-s", `http=127.0.0.1:${port}`,
  ], { env: process.env, cwd: dirname(capnpPath) });
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const closed = new Promise(done => child.on("close", done));
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`workerd did not start\n${log}`);
    }
    const ok = await fetch(`${origin}/health`).then(r => r.ok, () => false);
    if (ok) break;
    await new Promise(done => setTimeout(done, 150));
  }
  return {
    origin,
    log: () => log,
    stop: async () => {
      child.kill("SIGTERM");
      await closed;
    },
  };
}

function draftOfPage(data, pageId) {
  const { pages, revisions } = contentRows(data);
  const page = pages.find(p => p.id === pageId);
  if (!page) return null;
  const revId = page.draft_revision_id ?? page.published_revision_id;
  const row = revisions.find(r => r.id === revId);
  return row ? JSON.parse(row.data) : null;
}

async function capture(page, name) {
  if (!captureDir) return;
  await mkdir(captureDir, { recursive: true });
  await page.screenshot({ path: join(captureDir, name) });
}

test("built Cloudflare Worker multi-page infinite board integrates end-to-end with EmDash", { timeout: 300_000 }, async t => {
  await mkdir(runs, { recursive: true });
  const siteData = await mkdtemp(`${runs}worker-site-`);
  const workerRoot = await mkdtemp(`${runs}worker-do-`);
  const sitePort = await freePort();
  const workerPort = await freePort();
  const allowedOrigins = `http://127.0.0.1:${sitePort},http://localhost:${sitePort}`;

  let site = await startSite({ data: siteData, port: sitePort, canvas: true });
  let worker = await startWorker({ port: workerPort, rootDir: workerRoot, allowedOrigins });
  const browser = await chromium.launch();
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adminPage = await contextA.newPage();
  const consoleErrors = [];
  const attachErrorWatch = page => {
    page.on("pageerror", err => consoleErrors.push(`pageerror: ${err.message}`));
    page.on("console", msg => {
      if (msg.type() === "error" && /Content Security Policy|Refused to/i.test(msg.text())) {
        consoleErrors.push(`csp: ${msg.text()}`);
      }
    });
  };
  attachErrorWatch(adminPage);

  t.after(async () => {
    await browser.close();
    await worker?.stop();
    await site?.stop();
    await rm(siteData, { recursive: true, force: true });
    await rm(workerRoot, { recursive: true, force: true });
  });

  const settings = adminPage.getByRole("complementary", { name: "Settings" });
  const panelBtn = name => settings.getByRole("button", { name, exact: true });

  const openEditor = async pageId => {
    await adminPage.goto(`${site.url}/_emdash/admin/content/pages/${pageId}`);
    const welcome = adminPage.getByRole("button", { name: "Get Started" });
    await settings.or(welcome).first().waitFor({ timeout: 60_000 });
    await adminPage.waitForLoadState("networkidle");
    if (await welcome.isVisible()) await welcome.click();
    await settings.waitFor();
  };

  const openCanvasPanel = async pageId => {
    await openEditor(pageId);
    await panelBtn("Canvas").click();
    await panelBtn("Share to board").waitFor();
    assert.equal(await panelBtn("Suggest wording").count(), 0, "manual Suggest wording button must not render");
    assert.equal(await settings.getByRole("group", { name: "Add proposal" }).count(), 0, "manual proposal form must not render");
  };

  const chooseTarget = async (form, option) => {
    await form.getByRole("combobox", { name: "Text" }).click();
    await adminPage.getByRole("option", { name: option }).click();
  };

  const approveOAuthAndOpenBoard = async (context, shareHref) => {
    const boardPage = await context.newPage();
    attachErrorWatch(boardPage);
    await boardPage.goto(shareHref);
    const approveBtn = boardPage.getByRole("button", { name: /Approve|Allow/ });
    try {
      await approveBtn.waitFor({ timeout: 15_000 });
    } catch (err) {
      const bodyText = await boardPage.textContent("body").catch(() => "");
      throw new Error(`OAuth consent not shown at ${boardPage.url()} (from ${shareHref}): ${bodyText?.slice(0, 400)}\nworkerLog:\n${worker.log().slice(-400)}`, { cause: err });
    }
    assert.equal(new URL(boardPage.url()).origin, site.url);
    assert.deepEqual(
      await boardPage.getByRole("checkbox").evaluateAll(boxes => boxes.map(b => b.value)),
      ["mcp:tools:dinkus-canvas"],
    );
    await boardPage.waitForTimeout(1_500);
    await approveBtn.click();
    await boardPage.waitForURL(`${worker.origin}/board`, { timeout: 30_000 });
    await boardPage.locator("article[data-id]").first().waitFor({ timeout: 20_000 });
    return boardPage;
  };

  // 1. Setup EmDash, create published `events` page + unpublished `secret` draft, configure Worker boardUrl + MCP.
  const setupRes = await fetch(`${site.url}/_emdash/api/setup/dev-bypass`, {
    method: "POST",
    headers: { "X-EmDash-Request": "1" },
  });
  assert.equal(setupRes.status, 200);
  await adminPage.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin/`);
  await adminPage.waitForLoadState("networkidle");

  const apiHeaders = { "Content-Type": "application/json", "X-EmDash-Request": "1" };
  const eventsRes = await contextA.request.post(`${site.url}/_emdash/api/content/pages`, {
    headers: apiHeaders,
    data: {
      id: "events",
      slug: "events",
      data: {
        title: "Events",
        layout: [
          { _type: "store_hero", _version: 1, _key: "hero", headline: "Autumn Screening", deck: "Community night." },
          { _type: "store_hero", _version: 1, _key: "backstage", headline: "Private backstage notes", deck: "Internal only." },
        ],
      },
    },
  });
  const eventsBody = await eventsRes.json();
  assert.ok(eventsRes.ok(), JSON.stringify({ status: eventsRes.status(), eventsBody }));
  const eventsId = eventsBody?.data?.item?.id ?? eventsBody?.data?.id ?? "events";
  const pubRes = await contextA.request.post(`${site.url}/_emdash/api/content/pages/${eventsId}/publish`, {
    headers: apiHeaders,
    data: {},
  });
  assert.ok(pubRes.ok(), JSON.stringify({ status: pubRes.status(), body: await pubRes.text() }));

  const secretRes = await contextA.request.post(`${site.url}/_emdash/api/content/pages`, {
    headers: apiHeaders,
    data: {
      id: "secret",
      slug: "secret",
      data: {
        title: "Secret internal draft",
        layout: [
          { _type: "store_hero", _version: 1, _key: "secret_hero", headline: "Secret internal draft", deck: "Unshared draft." },
        ],
      },
    },
  });
  assert.ok(secretRes.ok(), JSON.stringify({ status: secretRes.status(), body: await secretRes.text() }));

  assert.match(await (await fetch(`${site.url}/events`)).text(), /Autumn Screening/);

  await adminPage.goto(`${site.url}/_emdash/admin/plugins-manager/dinkus-canvas/settings`);
  const welcomeSettings = adminPage.getByRole("button", { name: "Get Started" });
  const boardInput = adminPage.getByLabel("Board address");
  await boardInput.or(welcomeSettings).first().waitFor({ timeout: 60_000 });
  await adminPage.waitForLoadState("networkidle");
  if (await welcomeSettings.isVisible()) await welcomeSettings.click();
  await boardInput.fill(`${worker.origin}/open`);
  await adminPage.getByRole("button", { name: "Save Settings" }).first().click();
  await adminPage.getByText(/saved/i).first().waitFor();
  await adminPage.goto(`${site.url}/_emdash/admin/plugins-manager`);
  await adminPage.getByRole("button", { name: "Expand details" }).click();
  await adminPage.getByRole("switch", { name: "Enable plugin MCP tools" }).click();
  await adminPage.getByRole("switch", { name: "Disable plugin MCP tools" }).waitFor();

  // 2. Share 1 design on `home`, sign into Worker board via OAuth consent on Client A.
  await openCanvasPanel("home");
  await panelBtn("Share to board").click();
  assert.equal(await settings.getByRole("group", { name: "Add proposal" }).count(), 0, "share picker omits manual proposal form");
  const homeShareForm = settings.getByRole("group", { name: "Share with board" });
  await chooseTarget(homeShareForm, /Everyday essentials/);
  await panelBtn("Share with board").click();
  const shareLink = settings.getByRole("link", { name: /Open board/ }).first();
  await shareLink.waitFor();
  const shareHref = await shareLink.getAttribute("href");
  const shareUrl = new URL(shareHref);
  assert.deepEqual([...shareUrl.searchParams.keys()], ["site", "plugin", "share"]);
  const shareId = shareUrl.searchParams.get("share");

  // Rewrite the persisted share in EmDash storage to an exact pre-upgrade v1 record
  // (no `v`, no `designs` array, shorter original expiresAt) to verify real upgrade compatibility.
  const originalExpiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  {
    const db = new DatabaseSync(`${siteData}/site.db`);
    try {
      const row = db.prepare("SELECT id, data FROM _plugin_storage WHERE plugin_id = 'dinkus-canvas' AND collection = 'shares'").get();
      assert.ok(row, "persisted share row exists");
      const current = JSON.parse(row.data);
      assert.equal(current.designs[0].placementId, "shared-headline", "fresh v2 share keeps shared-headline initial placementId for plugin-first upgrades");
      const legacyV1 = {
        entryId: current.entryId,
        target: current.target,
        label: current.label,
        text: current.text,
        limit: current.limit,
        sharedBy: current.sharedBy,
        createdAt: current.createdAt,
        expiresAt: originalExpiresAt,
      };
      db.prepare("UPDATE _plugin_storage SET data = ? WHERE id = ?").run(JSON.stringify(legacyV1), row.id);
    } finally {
      db.close();
    }
  }

  const boardA = await approveOAuthAndOpenBoard(contextA, shareHref);
  assert.equal(await boardA.locator("article[data-id]").count(), 1);
  assert.equal(await boardA.locator('[data-action="remove"]:visible').count(), 0, "Worker board hides remove button");
  const target = { site: site.url, plugin: "dinkus-canvas", share: shareId };
  const initialStateSnap = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t }),
    });
    return res.json();
  }, target);
  assert.equal(initialStateSnap.expiresAt, originalExpiresAt, "persisted v1 share loads with original expiresAt");
  assert.equal(initialStateSnap.cards[0].id, "shared-headline", "persisted v1 share preserves shared-headline placementId");

  // Save a custom coordinate on the legacy v1 card before upgrading it to v2 by adding Events designs.
  const preUpgradeMove = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t, change: { id: "shared-headline", version: null, x: 215, y: 145 } }),
    });
    return res.json();
  }, target);
  assert.equal(preUpgradeMove.cards[0].x, 215);
  assert.equal(preUpgradeMove.cards[0].y, 145);
  assert.equal(preUpgradeMove.cards[0].version, 1);

  // 3. Share 2 designs on `events` (current headline + alternative variant) -> upgrades persisted v1 share in place to 2 pages, 3 designs.
  await openCanvasPanel(eventsId);
  await panelBtn("Share to board").click();
  const eventsShareForm1 = settings.getByRole("group", { name: "Share with board" });
  await chooseTarget(eventsShareForm1, /Autumn Screening/);
  await panelBtn("Share with board").click();
  await settings.getByText(/Autumn Screening/).first().waitFor();

  await panelBtn("Share to board").click();
  const eventsShareForm2 = settings.getByRole("group", { name: "Share with board" });
  await chooseTarget(eventsShareForm2, /Autumn Screening/);
  await eventsShareForm2.getByLabel("Alternative wording (optional)").fill("Autumn Film Night");
  await panelBtn("Share with board").click();
  await settings.getByText(/Autumn Film Night/).first().waitFor();

  await until(async () => (await boardA.locator("article[data-id]").count()) === 3, "3 cards appear on board A");

  // Verify 4 distinct identity dimensions, preserved v1 placement coordinates & expiry, no fabricated routes, and zero leakage.
  const stateSnap = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t, includePreviews: true }),
    });
    return res.json();
  }, target);
  assert.equal(stateSnap.expiresAt, originalExpiresAt, "adding designs preserves original 7-day share expiry");
  const upgradedLegacyCard = stateSnap.cards.find(c => c.id === "shared-headline");
  assert.ok(upgradedLegacyCard, "upgraded v1 share retains shared-headline placementId");
  assert.equal(upgradedLegacyCard.x, 215, "upgraded v1 share preserves saved x");
  assert.equal(upgradedLegacyCard.y, 145, "upgraded v1 share preserves saved y");
  assert.equal(upgradedLegacyCard.version, 1, "upgraded v1 share preserves saved version");
  assert.equal(stateSnap.cards.length, 3);
  assert.equal(new Set(stateSnap.cards.map(c => c.pageId)).size, 2);
  assert.equal(new Set(stateSnap.cards.map(c => c.designId)).size, 3);
  assert.equal(new Set(stateSnap.cards.map(c => c.placementId)).size, 3);
  for (const c of stateSnap.cards) {
    assert.ok(c.revisionId, "revisionId present");
    assert.notEqual(c.revisionId, c.pageId);
    assert.notEqual(c.revisionId, c.designId);
    assert.notEqual(c.revisionId, c.placementId);
    assert.notEqual(c.route, `/${c.pageId}`, "never fabricate a route from an opaque entry ID");
  }
  const serializedState = JSON.stringify(stateSnap);
  for (const forbidden of ["Made to last", "Private backstage notes", "Secret internal draft"]) {
    assert.equal(serializedState.includes(forbidden), false, `leaked unshared text: ${forbidden}`);
  }
  const domIds = await boardA.locator("article[data-id]").evaluateAll(els => els.map(el => ({
    id: el.dataset.id,
    placementId: el.dataset.placementId,
    designId: el.dataset.designId,
    pageId: el.dataset.pageId,
    revisionId: el.dataset.revisionId,
  })));
  assert.equal(new Set(domIds.map(d => d.pageId)).size, 2);
  assert.equal(new Set(domIds.map(d => d.designId)).size, 3);
  assert.equal(new Set(domIds.map(d => d.placementId)).size, 3);
  await capture(boardA, "worker-board-overview-desktop.png");

  // 4. Focus, Jump to search/select, and Compare the 2 `events` designs.
  const eventsCards = stateSnap.cards.filter(c => c.pageId === eventsId);
  assert.equal(eventsCards.length, 2);
  await boardA.locator(`article[data-id="${eventsCards[0].id}"] [data-action="focus"]`).click();
  await until(() => boardA.locator("#root.focused").count().then(n => n === 1), "focus mode active");
  await capture(boardA, "worker-board-focus-desktop.png");

  await boardA.keyboard.press("Escape");
  await until(() => boardA.locator("#root.focused").count().then(n => n === 0), "escape back to overview");

  await boardA.locator('[data-action="jump"]').click();
  await boardA.locator(".jump-search").fill("Events");
  await boardA.keyboard.press("Enter");
  await until(() => boardA.locator("#root.focused").count().then(n => n === 1), "Jump to focused events card");
  await boardA.keyboard.press("Escape");

  await boardA.locator(`article[data-id="${eventsCards[0].id}"] [data-action="select"]`).click();
  await boardA.locator(`article[data-id="${eventsCards[1].id}"] [data-action="select"]`).click();
  await boardA.locator('[data-action="compare"]').click();
  await until(() => boardA.locator("#root.comparing").count().then(n => n === 1), "compare mode active");
  assert.equal(await boardA.locator("article[data-id]:not([hidden])").count(), 2);
  await capture(boardA, "worker-board-compare-desktop.png");
  await boardA.locator('[data-action="compare"]').click();
  await until(() => boardA.locator("#root.comparing").count().then(n => n === 0), "exit compare");

  // 5. Client B joins (separate Chromium context -> distinct OAuth session) -> move sync + 2-person presence + stale conflicts.
  const authPageB = await contextB.newPage();
  await authPageB.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/`);
  await authPageB.close();
  const boardB = await approveOAuthAndOpenBoard(contextB, shareHref);
  await until(async () => (await boardB.locator("article[data-id]").count()) === 3, "board B sees 3 cards");
  await until(async () => (await boardB.locator("header aside").textContent() || "").includes("·"), "2-person presence");

  // Drag card 0 on Client A -> Client B converges on moved coordinates.
  const movedId = stateSnap.cards[0].id;
  const beforePos = await boardA.locator(`article[data-id="${movedId}"]`).evaluate(el => ({
    x: Number(el.dataset.x),
    y: Number(el.dataset.y),
  }));
  const cardBox = await boardA.locator(`article[data-id="${movedId}"] .card-head`).boundingBox();
  await boardA.mouse.move(cardBox.x + 24, cardBox.y + 12);
  await boardA.mouse.down();
  await boardA.mouse.move(cardBox.x + 144, cardBox.y + 82, { steps: 6 });
  await boardA.mouse.up();

  await until(async () => {
    const pos = await boardB.locator(`article[data-id="${movedId}"]`).evaluate(el => ({
      x: Number(el.dataset.x),
      y: Number(el.dataset.y),
    }));
    return Math.abs(pos.x - beforePos.x) > 40 && Math.abs(pos.y - beforePos.y) > 20;
  }, "Client B receives moved card position");

  const canonicalAfterMove = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t }),
    });
    return res.json();
  }, target);
  const movedCard = canonicalAfterMove.cards.find(c => c.id === movedId);
  assert.equal(movedCard.version, 2);

  // Stale placement move returns conflict: true without overwriting.
  const staleMoveRes = await boardA.evaluate(async ({ t, id }) => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t, change: { id, version: null, x: 999, y: 999 } }),
    });
    return res.json();
  }, { t: target, id: movedId });
  assert.equal(staleMoveRes.conflict, true);
  assert.equal(staleMoveRes.cards.find(c => c.id === movedId).x, movedCard.x);

  // Stale revisionId proposal returns 409 STALE_REVISION.
  const stalePropRes = await boardA.evaluate(async ({ t, designId }) => {
    const res = await fetch("/api/propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t, designId, revisionId: "rev_stale_mismatch", text: "Stale attempt" }),
    });
    return { status: res.status, body: await res.json() };
  }, { t: target, designId: eventsCards[0].designId });
  assert.equal(stalePropRes.status, 409);
  assert.equal(stalePropRes.body.error, "STALE_REVISION");
  assert.equal(stalePropRes.body.currentRevisionId, eventsCards[0].revisionId);

  // 6. Mobile 390x844 tabs (Overview | Focus | Chat) + reconnect.
  await boardB.setViewportSize({ width: 390, height: 844 });
  await boardB.locator('.mobile-tabs [data-tab="overview"]').waitFor({ state: "visible" });
  await boardB.locator('.mobile-tabs [data-tab="focus"]').click();
  await until(() => boardB.locator("#root.focused").count().then(n => n === 1), "mobile focus tab");
  await boardB.locator('.mobile-tabs [data-tab="chat"]').click();
  await boardB.locator(".chat-drawer .propose-form").waitFor({ state: "visible" });
  await capture(boardB, "worker-board-mobile-chat.png");
  await boardB.locator('.mobile-tabs [data-tab="overview"]').click();
  await capture(boardB, "worker-board-mobile-overview.png");

  // 7. Restart BOTH workerd AND EmDash on persisted dirs -> all 3 designs + moved (x, y, version: 1) survive.
  await worker.stop();
  await site.stop();
  site = await startSite({ data: siteData, port: sitePort, canvas: true });
  worker = await startWorker({ port: workerPort, rootDir: workerRoot, allowedOrigins });

  await boardA.reload();
  await until(async () => (await boardA.locator("article[data-id]").count()) === 3, "3 cards after dual restart");
  const afterRestart = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t }),
    });
    return res.json();
  }, target);
  const persistedMoved = afterRestart.cards.find(c => c.id === movedId);
  assert.equal(persistedMoved.version, 2);
  assert.equal(persistedMoved.x, movedCard.x);
  assert.equal(persistedMoved.y, movedCard.y);

  // 8. Proposal from Worker board drawer leaves contentRows & live pages untouched; Approve + Review + Apply drafts only.
  const rowsBeforePropose = contentRows(siteData);
  const liveHomeBefore = await (await fetch(`${site.url}/`)).text();
  const liveEventsBefore = await (await fetch(`${site.url}/events`)).text();

  await boardA.locator('[data-action="chat"]').click();
  await boardA.locator(".chat-drawer .propose-form").waitFor({ state: "visible" });
  await boardA.locator('.chat-drawer select[name="designId"]').selectOption(eventsCards[0].designId);
  await boardA.locator('.chat-drawer input[name="text"]').fill("Winter Film Festival");
  await boardA.locator('.chat-drawer button[type="submit"].drawer-primary').click();
  await boardA.locator(".chat-drawer .drawer-status").getByText(/Proposal sent/).waitFor();
  await boardA.locator(".chat-drawer .proposal-list").getByText("Winter Film Festival").waitFor();
  await capture(boardA, "worker-board-proposals-drawer.png");

  assert.deepEqual(contentRows(siteData), rowsBeforePropose);
  assert.equal(await (await fetch(`${site.url}/`)).text(), liveHomeBefore);
  assert.equal(await (await fetch(`${site.url}/events`)).text(), liveEventsBefore);

  await openCanvasPanel(eventsId);
  await settings.getByText("Winter Film Festival").waitFor();
  await panelBtn("Approve").first().click();
  await panelBtn("Review in editor").first().waitFor();
  await panelBtn("Review in editor").first().click();
  await adminPage.getByRole("button", { name: "Apply changes" }).click();
  await until(() => draftOfPage(siteData, eventsId)?.layout?.[0]?.headline === "Winter Film Festival", "events draft updated");
  // Published /events page must still serve original published headline until EmDash Publish.
  assert.match(await (await fetch(`${site.url}/events`)).text(), /Autumn Screening/);
  assert.equal((await (await fetch(`${site.url}/events`)).text()).includes("Winter Film Festival"), false);

  // 9. Unsharing original Home design drops 3 -> 2 and rejects legacy designId-less proposals
  // instead of redirecting them to Events; disabling MCP wipes cards & iframes with 403 terminal status.
  await openCanvasPanel("home");
  await panelBtn("Stop sharing").first().click();
  await until(async () => (await boardA.locator("article[data-id]").count()) === 2, "unsharing Home design drops 3 -> 2");

  const staleLegacyPropose = await boardA.evaluate(async t => {
    const res = await fetch("/api/propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t, text: "Stale Home Tab Wording" }),
    });
    return { status: res.status, body: await res.json() };
  }, target);
  assert.equal(staleLegacyPropose.status, 400);
  assert.equal(staleLegacyPropose.body.error, "DESIGN_UNAVAILABLE");

  // Also verify via direct MCP board_open that legacy top-level label/text/limit were NOT retargeted to Events.
  const remainingState = await boardA.evaluate(async t => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: t }),
    });
    return res.json();
  }, target);
  assert.equal(remainingState.cards.length, 2);
  assert.equal(remainingState.cards.some(c => c.id === "shared-headline"), false, "unshared primary design does not bind to Events");

  await adminPage.goto(`${site.url}/_emdash/admin/plugins-manager`);
  await adminPage.getByRole("button", { name: "Expand details" }).click();
  await adminPage.getByRole("switch", { name: "Disable plugin MCP tools" }).click();
  await adminPage.getByRole("switch", { name: "Enable plugin MCP tools" }).waitFor();

  await until(async () => {
    const text = await boardA.locator("footer [role=status]").textContent();
    return text?.includes("Access removed · check project permissions");
  }, "board A wipes on MCP revocation");
  assert.equal(await boardA.locator("article[data-id]").count(), 0);
  assert.equal(await boardA.locator("iframe").count(), 0);
  assert.deepEqual(consoleErrors, [], `unexpected browser/CSP errors: ${consoleErrors.join("; ")}`);
});

test("real workerd Durable Object migrates pre-upgrade board-v1 storage into canonical board shard", { timeout: 120_000 }, async t => {
  await mkdir(runs, { recursive: true });
  const workerRoot = await mkdtemp(`${runs}worker-upgrade-do-`);
  const shareId = randomUUID();
  const legacyToken = "tok_legacy_workerd_upgrade";
  const tokens = new Set([legacyToken]);
  const proposals = [];
  let pluginVersion = 1;

  const mockSite = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${mockSite.address().port}`;
    const reqUrl = new URL(req.url, origin);
    if (reqUrl.pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ resource: `${origin}/_emdash/api/mcp`, authorization_servers: [origin] }));
      return;
    }
    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
      }));
      return;
    }
    if (reqUrl.pathname === "/oauth/register") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ client_id: "upgrade-client" }));
      return;
    }
    if (reqUrl.pathname === "/oauth/token") {
      const tok = `tok_new_${randomUUID()}`;
      tokens.add(tok);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: tok, token_type: "Bearer", scope: "mcp:tools:dinkus-canvas", expires_in: 3600 }));
      return;
    }
    if (reqUrl.pathname === "/_emdash/api/mcp") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer /, "");
      if (!tokens.has(auth)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "UNAUTHORIZED" } }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (rpc.params?.name === "dinkus-canvas__board_open") {
        res.writeHead(200, { "content-type": "application/json" });
        const body = pluginVersion === 1
          ? {
            label: "Store hero headline",
            text: "Everyday essentials",
            limit: 160,
            expiresAt: "2027-01-04T00:00:00.000Z",
            proposals,
          }
          : {
            boardId: shareId,
            title: "Canvas Board",
            label: "Store hero headline",
            text: "Everyday essentials",
            limit: 160,
            expiresAt: "2027-01-04T00:00:00.000Z",
            designs: [
              {
                placementId: "shared-headline",
                designId: "dsn_primary_home",
                pageId: "home",
                pageTitle: "Home",
                route: "",
                revisionId: "rev_home_1",
                label: "Store hero headline",
                before: "Everyday essentials",
                text: "Everyday essentials",
                limit: 160,
                by: "Editor",
                createdAt: "2026-12-28T00:00:00.000Z",
              },
              {
                placementId: "plc_events_2",
                designId: "dsn_events_2",
                pageId: "events",
                pageTitle: "Events",
                route: "",
                revisionId: "rev_events_1",
                label: "Store hero headline",
                before: "Autumn Screening",
                text: "Autumn Screening",
                limit: 160,
                by: "Editor",
                createdAt: "2026-12-28T00:00:01.000Z",
              },
            ],
            proposals,
          };
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify(body),
            }],
          },
        }));
        return;
      }
      if (rpc.params?.name === "dinkus-canvas__board_propose") {
        // Strict v1 plugin rejects any key outside { share, text }
        const extra = Object.keys(rpc.params.arguments || {}).filter(k => k !== "share" && k !== "text");
        res.writeHead(200, { "content-type": "application/json" });
        if (extra.length) {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ error: "INVALID_INPUT" }) }] } }));
          return;
        }
        proposals.push({ id: randomUUID(), text: rpc.params.arguments.text, by: "Collaborator", status: "open" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ id: proposals.at(-1).id, status: "open" }) }] } }));
        return;
      }
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise(done => mockSite.listen(0, "127.0.0.1", done));
  const siteOrigin = `http://127.0.0.1:${mockSite.address().port}`;
  const workerPort = await freePort();

  let worker = null;
  t.after(async () => {
    await worker?.stop();
    await new Promise(done => mockSite.close(done));
    await rm(workerRoot, { recursive: true, force: true });
  });

  // Step 1: Seed real pre-upgrade `board-v1` SQLite DO on disk via workerd (same uniqueKey + do-disk)
  const wrangler = JSON.parse(await readFile(wranglerConfig, "utf8"));
  const doBinding = wrangler.durable_objects.bindings[0];
  const doDiskDir = join(workerRoot, "do-disk");
  await mkdir(doDiskDir, { recursive: true });
  const seedScript = join(workerRoot, "seed-legacy-v1.js");
  await writeFile(seedScript, `
export { CanvasBoardRoom } from "./room.js";
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    const room = env.${doBinding.name}.get(env.${doBinding.name}.idFromName("board-v1"));
    const body = await request.json();
    const res = await room.fetch(new Request("https://board.internal" + url.pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
    return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
  },
};
`);
  const relRoom = relative(workerRoot, join(workerSrcDir, "room.js")).replaceAll("\\", "/");
  const seedCapnp = join(workerRoot, "seed.capnp");
  await writeFile(seedCapnp, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .seedWorker),
    (name = "do-disk", disk = (path = ${JSON.stringify(doDiskDir)}, writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
const seedWorker :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed "seed-legacy-v1.js"),
    (name = "room.js", esModule = embed ${JSON.stringify(relRoom)}),
  ],
  compatibilityDate = ${JSON.stringify(wrangler.compatibility_date)},
  durableObjectStorage = (localDisk = "do-disk"),
  durableObjectNamespaces = [
    (className = ${JSON.stringify(doBinding.class_name)}, uniqueKey = "canvas-board-room", enableSql = true),
  ],
  bindings = [
    (name = ${JSON.stringify(doBinding.name)}, durableObjectNamespace = ${JSON.stringify(doBinding.class_name)}),
  ],
);`);

  const seedChild = spawn(workerdBin, ["serve", seedCapnp, "-s", `http=127.0.0.1:${workerPort}`], {
    env: process.env,
    cwd: workerRoot,
  });
  const seedClosed = new Promise(done => seedChild.on("close", done));
  const seedOrigin = `http://127.0.0.1:${workerPort}`;
  await until(() => fetch(`${seedOrigin}/health`).then(r => r.ok, () => false), "legacy seed workerd ready");

  const legacyCookieValue = "legacy_preupgrade_workerd_session";
  const seedPost = (path, payload) => fetch(`${seedOrigin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).then(r => r.json());

  await seedPost("/session/put", {
    sessionId: legacyCookieValue,
    siteOrigin,
    pluginId: "dinkus-canvas",
    shareId,
    accessToken: legacyToken,
    refreshToken: null,
    tokenEndpoint: `${siteOrigin}/oauth/token`,
    revokeEndpoint: `${siteOrigin}/oauth/revoke`,
    clientId: "upgrade-client",
    scope: "mcp:tools:dinkus-canvas",
    expiresIn: 3600,
  });
  await seedPost("/board/state", {
    siteOrigin, pluginId: "dinkus-canvas", shareId,
    sessionId: legacyCookieValue, label: "Legacy",
    move: { id: "shared-headline", version: null, x: 120, y: 80 },
  });
  await seedPost("/board/state", {
    siteOrigin, pluginId: "dinkus-canvas", shareId,
    sessionId: legacyCookieValue, label: "Legacy",
    move: { id: "shared-headline", version: 1, x: 245, y: 190 },
  });
  // Also seed an unexpired pre-upgrade oauth_pending flow in board-v1
  const inflightState = "legacy_workerd_inflight_state";
  const inflightNonce = "legacy_workerd_browser_nonce";
  await seedPost("/pending/put", {
    state: inflightState,
    browserNonce: inflightNonce,
    siteOrigin,
    pluginId: "dinkus-canvas",
    shareId,
    verifier: "legacy_workerd_pkce_verifier",
    clientId: "upgrade-client",
    redirectUri: `http://127.0.0.1:${workerPort}/callback`,
    tokenEndpoint: `${siteOrigin}/oauth/token`,
    revokeEndpoint: `${siteOrigin}/oauth/revoke`,
    resource: `${siteOrigin}/_emdash/api/mcp`,
    scope: "mcp:tools:dinkus-canvas",
  });
  seedChild.kill("SIGTERM");
  await seedClosed;

  // Step 2: Boot REAL upgraded Worker on the exact same persisted `do-disk` directory
  worker = await startWorker({ port: workerPort, rootDir: workerRoot, allowedOrigins: siteOrigin });
  const target = { site: siteOrigin, plugin: "dinkus-canvas", share: shareId };

  // In-flight pre-upgrade OAuth flow from board-v1 rejects wrong nonce without consuming,
  // completes on matching nonce, and rejects replay after single-use deletion.
  const badInflightCb = await fetch(`${worker.origin}/callback?code=code_inflight&state=${inflightState}`, {
    headers: { Cookie: "canvas_oauth_nonce=wrong_workerd_nonce" },
    redirect: "manual",
  });
  assert.equal(badInflightCb.status, 403);
  assert.match(await badInflightCb.text(), /does not belong to this browser/i);

  const okInflightCb = await fetch(`${worker.origin}/callback?code=code_inflight&state=${inflightState}`, {
    headers: { Cookie: `canvas_oauth_nonce=${inflightNonce}` },
    redirect: "manual",
  });
  assert.equal(okInflightCb.status, 302);
  const inflightSessionCookie = okInflightCb.headers.getSetCookie().find(c => c.startsWith("canvas_board_session=")).split(";")[0];
  assert.match(inflightSessionCookie, /^canvas_board_session=[0-9a-f]{32}\./);

  const replayInflightCb = await fetch(`${worker.origin}/callback?code=code_inflight&state=${inflightState}`, {
    headers: { Cookie: `canvas_oauth_nonce=${inflightNonce}` },
    redirect: "manual",
  });
  assert.equal(replayInflightCb.status, 403);
  assert.match(await replayInflightCb.text(), /Sign-in expired/i);

  // Sign in a fresh participant via OAuth -> creates a prefixed board:<shard> session cookie
  const openRes = await fetch(
    `${worker.origin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=dinkus-canvas&share=${shareId}`,
    { redirect: "manual" },
  );
  assert.equal(openRes.status, 302);
  const nonceCookie = openRes.headers.getSetCookie().find(c => c.startsWith("canvas_oauth_nonce=")).split(";")[0];
  const stateParam = new URL(openRes.headers.get("location")).searchParams.get("state");
  const cbRes = await fetch(`${worker.origin}/callback?code=code_upgrade&state=${encodeURIComponent(stateParam)}`, {
    headers: { Cookie: nonceCookie },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 302);
  const shardedCookie = cbRes.headers.getSetCookie().find(c => c.startsWith("canvas_board_session=")).split(";")[0];

  // Fresh sharded participant inherits migrated (245, 190, v2) from real board-v1 disk DO
  const shardedState = await (await fetch(`${worker.origin}/api/state`, {
    method: "POST",
    headers: { Cookie: shardedCookie, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  })).json();
  assert.equal(shardedState.cards[0].id, "shared-headline");
  assert.equal(shardedState.cards[0].x, 245);
  assert.equal(shardedState.cards[0].y, 190);
  assert.equal(shardedState.cards[0].version, 2);
  assert.equal("designId" in shardedState.cards[0], false);
  assert.equal("revisionId" in shardedState.cards[0], false);

  // Legacy unprefixed cookie holder moves v2 -> v3 on the same canonical shard; fresh participant sees v3 + both peers
  const legacyMove = await (await fetch(`${worker.origin}/api/state`, {
    method: "POST",
    headers: { Cookie: `canvas_board_session=${legacyCookieValue}`, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target, change: { id: "shared-headline", version: 2, x: 330, y: 215 } }),
  })).json();
  assert.equal(legacyMove.conflict, false);
  assert.equal(legacyMove.cards[0].version, 3);
  assert.equal(legacyMove.cards[0].x, 330);

  const syncedState = await (await fetch(`${worker.origin}/api/state`, {
    method: "POST",
    headers: { Cookie: shardedCookie, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  })).json();
  assert.equal(syncedState.cards[0].version, 3);
  assert.equal(syncedState.cards[0].x, 330);
  assert.equal(syncedState.cards[0].y, 215);
  assert.equal(syncedState.people.length, 2);

  // Proposal against strict legacy v1 plugin succeeds without synthetic designId/revisionId
  const propRes = await fetch(`${worker.origin}/api/propose`, {
    method: "POST",
    headers: { Cookie: shardedCookie, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target, text: "Spring Showcase" }),
  });
  assert.equal(propRes.status, 200);
  assert.equal((await propRes.json()).ok, true);

  // Step 3: Restart upgraded workerd on same disk -> v3 survives without re-migration overwrite
  await worker.stop();
  worker = await startWorker({ port: workerPort, rootDir: workerRoot, allowedOrigins: siteOrigin });
  const postRestart = await (await fetch(`${worker.origin}/api/state`, {
    method: "POST",
    headers: { Cookie: shardedCookie, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  })).json();
  assert.equal(postRestart.cards[0].version, 3);
  assert.equal(postRestart.cards[0].x, 330);
  assert.equal(postRestart.cards[0].y, 215);

  // Step 4: Upgraded v2 plugin response keeps migrated (330, 215, v3) on "shared-headline" alongside new designs
  pluginVersion = 2;
  const v2AfterUpgrade = await (await fetch(`${worker.origin}/api/state`, {
    method: "POST",
    headers: { Cookie: shardedCookie, Origin: worker.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  })).json();
  assert.equal(v2AfterUpgrade.cards.length, 2);
  const migratedHome = v2AfterUpgrade.cards.find(c => c.id === "shared-headline");
  assert.equal(migratedHome.version, 3);
  assert.equal(migratedHome.x, 330);
  assert.equal(migratedHome.y, 215);
});
