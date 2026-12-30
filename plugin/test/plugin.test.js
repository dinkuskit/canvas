import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "@playwright/test";
import { callTool, startBoard } from "./board.js";
import { buildSite, contentRows, freePort, pluginRows, setRole, startSite } from "./site.js";

// Inside the package so the built server resolves the package's dependencies.
const runs = fileURLToPath(new URL("../.site/", import.meta.url));

const draftOf = data => {
  const { pages: [page], revisions } = contentRows(data);
  const row = revisions.find(revision => revision.id === page.draft_revision_id);
  if (!row) return null;
  const { title, layout } = JSON.parse(row.data);
  return { title, layout };
};

async function until(check, label) {
  for (let left = 100; left; left--) {
    if (await check()) return;
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error(`Timed out: ${label}`);
}

test("Canvas in a real EmDash site", { timeout: 300_000 }, async t => {
  await mkdir(runs, { recursive: true });
  const data = await mkdtemp(`${runs}site-`);
  const port = await freePort();
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 1200 } });
  const page = await context.newPage();
  let site;
  let board;
  t.after(async () => {
    await browser.close();
    await board?.close();
    await site?.stop();
    await rm(data, { recursive: true, force: true });
  });

  const restart = async options => {
    await site?.stop();
    site = await startSite({ data, port, ...options });
  };
  // Each step builds on the site the previous one left, so the first failure ends the run.
  const step = async (name, run) => {
    let failed = false;
    await t.test(name, () => run().catch(error => { failed = true; throw error; }));
    if (failed) throw new Error(`Stopped after: ${name}`);
  };
  const settings = page.getByRole("complementary", { name: "Settings" });
  const button = name => settings.getByRole("button", { name, exact: true });
  const live = async () => (await fetch(`${site.url}/`)).text();
  const openEditor = async () => {
    await page.goto(`${site.url}/_emdash/admin/content/pages/home`);
    const welcome = page.getByRole("button", { name: "Get Started" });
    await settings.or(welcome).first().waitFor({ timeout: 60_000 });
    // The welcome dialog can open just after the editor does.
    await page.waitForLoadState("networkidle");
    if (await welcome.isVisible()) await welcome.click();
    await settings.waitFor();
  };
  const openPanel = async () => {
    await openEditor();
    await button("Canvas").click();
    await button("Share to board").or(settings.getByRole("link", { name: "1-Click Deploy Board to Cloudflare" })).first().waitFor();
  };
  const choose = async (form, option) => {
    await form.getByRole("combobox", { name: "Text" }).click();
    await page.getByRole("option", { name: option }).click();
  };
  const shareLine = async option => {
    await button("Share to board").click();
    assert.equal(await settings.getByRole("group", { name: "Add proposal" }).count(), 0, "no manual proposal form");
    assert.equal(await settings.getByLabel("New wording").count(), 0, "no manual wording input");
    await choose(settings.getByRole("group", { name: "Share with board" }), option);
    await button("Share with board").click();
    await settings.getByRole("link", { name: /Open board/ }).first().waitFor();
  };

  await step("native Edit mode saves a draft with Canvas absent", async () => {
    await restart({ canvas: false });
    const setup = await fetch(`${site.url}/_emdash/api/setup/dev-bypass`, { method: "POST", headers: { "X-EmDash-Request": "1" } });
    assert.equal(setup.status, 200);
    await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/`);
    await page.getByText("Edit mode", { exact: true }).click();
    const title = page.locator("[data-emdash-ref]").first();
    await title.click();
    await page.locator("[data-emdash-editing]").fill("Weekend shop");
    await page.keyboard.press("Enter");
    await until(() => draftOf(data)?.title === "Weekend shop", "native draft");
    assert.match(await live(), /<title>Home<\/title>/);
    await page.context().clearCookies({ name: "emdash-edit-mode" });
    await openEditor();
    assert.equal(await button("Canvas").count(), 0);
  });

  let grant;
  const tool = (name, args) => callTool(site.url, grant.token.access_token, name, args);
  const open = () => tool("dinkus-canvas__board_open", { share: grant.share });

  await step("unconfigured Canvas panel omits manual wording form and guides board setup", async () => {
    await restart({ canvas: true });
    await openPanel();
    await settings.getByRole("link", { name: "1-Click Deploy Board to Cloudflare" }).waitFor();
    assert.equal(await button("Suggest wording").count(), 0, "manual Suggest wording button must not render");
    assert.equal(await button("Share to board").count(), 0, "sharing stays hidden until a board is configured");
    assert.equal(await settings.getByRole("group", { name: "Add proposal" }).count(), 0, "manual proposal form must not render");
    assert.equal(await settings.getByLabel("New wording").count(), 0, "manual wording input must not render");
  });

  await step("Open board shares one line through EmDash's OAuth consent and MCP endpoint", async () => {
    board = await startBoard(site.url);
    await page.goto(`${site.url}/_emdash/admin/plugins-manager/dinkus-canvas/settings`);
    await page.getByLabel("Board address").fill(`${board.origin}/open`);
    await page.getByRole("button", { name: "Save Settings" }).first().click();
    await page.getByText(/saved/i).first().waitFor();
    await page.goto(`${site.url}/_emdash/admin/plugins-manager`);
    await page.getByRole("button", { name: "Expand details" }).click();
    await page.getByRole("switch", { name: "Enable plugin MCP tools" }).click();
    await page.getByRole("switch", { name: "Disable plugin MCP tools" }).waitFor();

    await openPanel();
    assert.equal(await button("Suggest wording").count(), 0, "manual Suggest wording button must not render even with boardUrl set");
    const before = contentRows(data);
    await shareLine(/Everyday essentials/);
    const link = settings.getByRole("link", { name: /Open board/ });
    const url = new URL(await link.getAttribute("href"));
    assert.deepEqual([...url.searchParams.keys()], ["site", "plugin", "share"], "the link carries identifiers only");

    const [tab] = await Promise.all([context.waitForEvent("page"), link.click()]);
    await tab.getByRole("button", { name: /Approve|Allow/ }).waitFor();
    assert.equal(new URL(tab.url()).origin, site.url);
    assert.deepEqual(await tab.getByRole("checkbox").evaluateAll(boxes => boxes.map(box => box.value)), ["mcp:tools:dinkus-canvas"]);
    await tab.waitForTimeout(1_500); // EmDash ignores approval clicks during its first second.
    await tab.getByRole("button", { name: /Approve|Allow/ }).click();
    await tab.getByRole("heading", { name: "Everyday essentials" }).waitFor();
    assert.equal(new URL(tab.url()).origin, board.origin);
    await tab.getByLabel("New wording").fill("Rejected wording");
    await tab.getByRole("button", { name: "Send proposal" }).click();
    await tab.getByText("Sent for approval").waitFor();
    assert.deepEqual(contentRows(data), before);
    [grant] = board.sessions.values();
    assert.equal(grant.token.scope, "mcp:tools:dinkus-canvas");
    const second = await tool("dinkus-canvas__board_propose", { share: grant.share, text: "Better basics" });
    assert.equal(second.status, "open");
    assert.deepEqual(contentRows(data), before);
    await tab.close();
  });

  await step("declining, approving and cancelling board proposals write no draft", async () => {
    const before = contentRows(data);
    await openPanel();
    await settings.getByText("Rejected wording").waitFor();
    await button("Decline").first().click();
    await settings.getByText("Rejected wording").waitFor({ state: "detached" });
    await settings.getByText("Better basics").waitFor();
    await button("Approve").click();
    await button("Review in editor").click();
    const dialog = page.getByRole("dialog", { name: "Review proposed changes" });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    // Longer than EmDash's two second autosave delay.
    await page.waitForTimeout(3_000);
    assert.deepEqual(contentRows(data), before);
    assert.deepEqual(
      pluginRows(data).filter(row => row.collection === "proposals").map(row => [row.text, row.status]),
      [["Better basics", "approved"]],
    );
  });

  await step("applying the reviewed change drafts one line and publishes nothing", async () => {
    const before = draftOf(data);
    await button("Review in editor").click();
    await page.getByRole("button", { name: "Apply changes" }).click();
    await until(() => draftOf(data).layout[0].headline === "Better basics", "autosaved draft");
    const expected = structuredClone(before);
    expected.layout[0].headline = "Better basics";
    assert.deepEqual(draftOf(data), expected);
    assert.match(await live(), /Everyday essentials/);
  });

  await step("a proposal for text that has since changed is refused", async () => {
    await openPanel();
    await button("Remove").click();
    await shareLine(/Better basics/);
    const shared = await open();
    const updatedDesign = shared.designs.find(d => d.text === "Better basics");
    assert.ok(updatedDesign, "updated design shared on board");
    const late = await tool("dinkus-canvas__board_propose", {
      share: grant.share,
      designId: updatedDesign.designId,
      revisionId: updatedDesign.revisionId,
      text: "Late idea",
    });
    assert.equal(late.status, "open");
    await openPanel();
    await settings.getByText("Late idea").waitFor();
    await button("Approve").click();
    await button("Review in editor").waitFor();
    await page.getByRole("listitem").filter({ hasText: "Better basics" }).getByRole("button", { name: "Store hero", exact: true }).click();
    await page.getByRole("textbox", { name: "Headline" }).first().fill("Typed by hand");
    await until(() => draftOf(data).layout[0].headline === "Typed by hand", "hand edit");
    const before = contentRows(data);
    await button("Review in editor").click();
    await page.getByText("This text changed after the proposal was made. Send a new proposal from the board.").first().waitFor();
    assert.equal(await page.getByRole("dialog", { name: "Review proposed changes" }).count(), 0);
    assert.deepEqual(contentRows(data), before);
    await button("Remove").click();
  });

  await step("only EmDash's own Publish changes the live page", async () => {
    await page.getByRole("button", { name: "Publish changes" }).click();
    const dialog = page.getByRole("dialog", { name: "Publish changes?" });
    await dialog.waitFor();
    assert.match(await live(), /Everyday essentials/);
    await dialog.getByRole("button", { name: "Publish changes" }).click();
    await until(async () => /Typed by hand/.test(await live()), "published page");
  });

  await step("the board's grant cannot approve, draft, publish or read other content", async () => {
    const sent = await tool("dinkus-canvas__board_propose", { share: grant.share, text: "Sent from the board" });
    assert.equal(sent.status, "open");
    const before = contentRows(data);
    const { id } = before.pages[0];
    const shared = await open();
    assert.deepEqual(Object.keys(shared).sort(), ["boardId", "designs", "expiresAt", "label", "limit", "proposals", "text", "title"]);
    assert.equal(JSON.stringify(shared).includes("Made to last"), false);
    for (const [name, args] of [
      ["content_get", { collection: "pages", id }],
      ["content_update", { collection: "pages", id, _rev: "any", data: { title: "No" } }],
      ["content_publish", { collection: "pages", id, _rev: "any" }],
    ]) {
      assert.match((await tool(name, args)).denied, /scope/i, name);
    }
    const headers = { Authorization: `Bearer ${grant.token.access_token}`, "Content-Type": "application/json" };
    for (const [path, method] of [
      ["content/pages", "GET"], [`content/pages/${id}`, "PUT"], [`content/pages/${id}/publish`, "POST"],
      ["plugins/dinkus-canvas/editor/panel", "POST"], ["plugins/dinkus-canvas/admin", "POST"],
      [`content/pages/${id}/plugin-extensions/dinkus-canvas/panel/canvas`, "POST"],
    ]) {
      const response = await fetch(`${site.url}/_emdash/api/${path}`, { method, headers, ...(method !== "GET" && { body: "{}" }) });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    const other = await tool("dinkus-canvas__board_open", { share: crypto.randomUUID() });
    assert.equal(other.error, "SHARE_UNAVAILABLE");
    assert.deepEqual(contentRows(data), before);
    assert.equal(pluginRows(data).find(row => row.source === "board").status, "open");
  });

  await step("losing the role, turning off MCP tools, stopping sharing and revoking each end access", async () => {
    await page.goto(`${site.url}/_emdash/admin/plugins-manager`);
    await page.getByRole("button", { name: "Expand details" }).click();
    await page.getByRole("switch", { name: "Disable plugin MCP tools" }).click();
    await page.getByRole("switch", { name: "Enable plugin MCP tools" }).waitFor();
    assert.ok((await open()).denied);
    await page.getByRole("switch", { name: "Enable plugin MCP tools" }).click();
    await page.getByRole("switch", { name: "Disable plugin MCP tools" }).waitFor();
    assert.equal((await open()).text, "Everyday essentials");
    setRole(data, 20); // Contributor
    assert.match((await open()).denied, /permission/i);
    setRole(data, 50);
    assert.equal((await open()).text, "Everyday essentials");

    const before = contentRows(data);
    await openPanel();
    while (await button("Stop sharing").count()) {
      const countBefore = await button("Stop sharing").count();
      await button("Stop sharing").first().click();
      await until(async () => (await button("Stop sharing").count()) < countBefore, "stop sharing one design");
    }
    assert.equal((await open()).error, "SHARE_UNAVAILABLE");

    await board.revoke(grant.token.refresh_token);
    assert.match((await open()).denied, /INVALID_TOKEN|NOT_AUTHENTICATED/);
    assert.notEqual((await board.refresh(grant)).status, 200);
    assert.deepEqual(contentRows(data), before);
    // What the board already sent stays with the merchant, still undecided.
    await settings.getByText("Sent from the board").waitFor();
    await button("Approve").waitFor();
  });

  await step("the production build runs the sandbox and keeps the same limits", async () => {
    await openPanel();
    await shareLine(/Typed by hand/);
    const [tab] = await Promise.all([context.waitForEvent("page"), settings.getByRole("link", { name: /Open board/ }).click()]);
    await tab.getByRole("button", { name: /Approve|Allow/ }).waitFor();
    await tab.waitForTimeout(1_500);
    await tab.getByRole("button", { name: /Approve|Allow/ }).click();
    await tab.getByRole("heading", { name: "Typed by hand" }).waitFor();
    await tab.close();
    grant = [...board.sessions.values()].at(-1);
    const before = contentRows(data);
    await buildSite({ data });
    await restart({ canvas: true, mode: "production" });
    assert.equal((await open()).text, "Typed by hand");
    // EmDash sends no CORS headers here, so a board needs its own server to call MCP.
    const preflight = await fetch(`${site.url}/_emdash/api/mcp`, {
      method: "OPTIONS", headers: { Origin: board.origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(contentRows(data), before);
  });

  await step("disabling and then removing Canvas leaves pages, drafts and Edit mode intact", async () => {
    await restart({ canvas: true });
    await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin/content/pages/home`);
    await openPanel();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Unpublished title");
    await until(() => draftOf(data)?.title === "Unpublished title", "draft before removal");
    const before = contentRows(data);
    await page.goto(`${site.url}/_emdash/admin/plugins-manager`);
    await page.getByRole("switch", { name: "Disable plugin", exact: true }).click();
    await page.getByRole("switch", { name: "Enable plugin", exact: true }).waitFor();
    assert.ok((await open()).denied);
    await openEditor();
    assert.equal(await button("Canvas").count(), 0);
    await restart({ canvas: false });
    assert.deepEqual(contentRows(data), before);
    assert.match(await live(), /Typed by hand/);
    await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/`);
    await openEditor();
    assert.equal(await button("Canvas").count(), 0);
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Edited after removal");
    await until(() => draftOf(data).title === "Edited after removal", "native draft after removal");
  });
});
