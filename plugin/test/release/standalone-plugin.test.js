import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { callTool, startBoard } from "../board.js";
import { computeSha256Hex } from "../../scripts/registry-release-lib.mjs";

const pluginDir = fileURLToPath(new URL("../..", import.meta.url));
const scriptsDir = path.join(pluginDir, "scripts");
const runsRoot = path.join(pluginDir, ".site");
const astroBin = path.join(pluginDir, "node_modules/astro/bin/astro.mjs");
const evidenceDir = process.env.CANVAS_STANDALONE_EVIDENCE_DIR
  ? path.resolve(process.env.CANVAS_STANDALONE_EVIDENCE_DIR)
  : "";

async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

async function createDisposableSiteFixture(siteDir) {
  await mkdir(path.join(siteDir, "seed"), { recursive: true });
  await mkdir(path.join(siteDir, "src/pages"), { recursive: true });

  const pluginDescriptorUrl = pathToFileURL(path.join(pluginDir, "dist/index.mjs")).href;

  await writeFile(
    path.join(siteDir, "astro.config.mjs"),
    `import node from "@astrojs/node";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import emdash, { local } from "emdash/astro";
import { sqlite } from "emdash/db";
import canvas from ${JSON.stringify(pluginDescriptorUrl)};

const data = process.env.SITE_DATA;
export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
  outDir: \`\${data}/dist\`,
  cacheDir: \`\${data}/astro\`,
  devToolbar: { enabled: false },
  integrations: [
    react(),
    emdash({
      database: sqlite({ url: \`file:\${data}/site.db\` }),
      storage: local({ directory: \`\${data}/uploads\`, baseUrl: "/_emdash/api/media/file" }),
      ...(process.env.CANVAS !== "off" && {
        sandboxed: [canvas],
        sandboxRunner: "@emdash-cms/sandbox-workerd/sandbox",
      }),
    }),
  ],
});
`,
  );

  await writeFile(
    path.join(siteDir, "seed/seed.json"),
    JSON.stringify(
      {
        $schema: "https://emdashcms.com/seed.schema.json",
        version: "1",
        meta: { name: "Canvas standalone clean EmDash site" },
        settings: { title: "Standalone clean shop" },
        blockTypes: [
          {
            slug: "store_hero",
            label: "Store hero",
            category: "Layout",
            currentVersion: 1,
            versions: [
              {
                version: 1,
                fields: [
                  { slug: "headline", label: "Headline", type: "string", required: true },
                  { slug: "deck", label: "Introduction", type: "text" },
                ],
              },
            ],
          },
        ],
        collections: [
          {
            slug: "pages",
            label: "Pages",
            labelSingular: "Page",
            supports: ["drafts", "revisions"],
            urlPattern: "/{slug}",
            fields: [
              { slug: "title", label: "Title", type: "string", required: true },
              {
                slug: "layout",
                label: "Layout",
                type: "blocks",
                validation: { allowedTypes: ["store_hero"], maxItems: 50 },
              },
            ],
          },
        ],
        content: {
          pages: [
            {
              id: "home",
              slug: "home",
              status: "published",
              data: {
                title: "Home",
                layout: [
                  {
                    _type: "store_hero",
                    _version: 1,
                    _key: "opener",
                    headline: "Everyday essentials",
                    deck: "Chosen by the shop.",
                  },
                  {
                    _type: "store_hero",
                    _version: 1,
                    _key: "second",
                    headline: "Made to last",
                    deck: "Leave this block alone.",
                  },
                ],
              },
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  await writeFile(
    path.join(siteDir, "src/live.config.ts"),
    `import { defineLiveCollection } from "astro:content";
import { emdashLoader } from "emdash/runtime";

export const collections = { _emdash: defineLiveCollection({ loader: emdashLoader() }) };
`,
  );

  await writeFile(
    path.join(siteDir, "src/pages/index.astro"),
    `---
import { getEmDashEntry } from "emdash";
const { entry } = await getEmDashEntry("pages", "home");
if (!entry) return new Response(null, { status: 404 });
---
<html lang="en">
  <head><title>{entry.data.title}</title></head>
  <body><main><p {...entry.edit.title}>{entry.data.title}</p>{entry.data.layout.map((block: { headline: string }) => <h1>{block.headline}</h1>)}</main></body>
</html>
`,
  );
}

async function startDisposableSite({ siteDir, dataDir, port, canvas }) {
  const env = {
    ...process.env,
    SITE_DATA: dataDir,
    CANVAS: canvas ? "on" : "off",
    ASTRO_TELEMETRY_DISABLED: "1",
  };
  delete env.NODE_ENV;
  const child = spawn(
    process.execPath,
    [astroBin, "dev", "--ignore-lock", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: siteDir, env },
  );
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  const closed = new Promise((done) => child.on("close", done));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill();
      throw new Error(`Disposable EmDash site failed to start\n${log}`);
    }
    if (await fetch(`${url}/.well-known/oauth-protected-resource`).then((r) => r.ok, () => false)) {
      break;
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  return {
    url,
    log: () => log,
    stop: async () => {
      child.kill("SIGTERM");
      await closed;
    },
  };
}

function contentRows(dataDir) {
  const db = new DatabaseSync(`${dataDir}/site.db`, { readOnly: true });
  try {
    return {
      pages: db.prepare("SELECT * FROM ec_pages ORDER BY id").all().map((row) => ({ ...row })),
      revisions: db.prepare("SELECT * FROM revisions ORDER BY id").all().map((row) => ({ ...row })),
    };
  } finally {
    db.close();
  }
}

function pluginRows(dataDir) {
  const db = new DatabaseSync(`${dataDir}/site.db`, { readOnly: true });
  try {
    return db
      .prepare("SELECT collection, data FROM _plugin_storage WHERE plugin_id = 'dinkus-canvas' ORDER BY id")
      .all()
      .map((row) => ({ collection: row.collection, ...JSON.parse(row.data) }));
  } finally {
    db.close();
  }
}

function setUserRole(dataDir, role) {
  const db = new DatabaseSync(`${dataDir}/site.db`);
  try {
    db.prepare("UPDATE users SET role = ?").run(role);
  } finally {
    db.close();
  }
}

function draftOf(dataDir) {
  const {
    pages: [page],
    revisions,
  } = contentRows(dataDir);
  const row = revisions.find((r) => r.id === page.draft_revision_id);
  if (!row) return null;
  const { title, layout } = JSON.parse(row.data);
  return { title, layout };
}

async function until(check, label) {
  for (let left = 120; left; left--) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test(
  "standalone local dinkus-canvas bundle on disposable clean EmDash (no Pi/other plugins/external app)",
  { timeout: 300_000 },
  async (t) => {
    // 0. Build the real plugin and verify the actual Registry .tar.gz bundle matches dist/plugin.mjs byte-for-byte.
    execFileSync("npm", ["run", "build"], { cwd: pluginDir, stdio: "inherit" });
    await mkdir(runsRoot, { recursive: true });
    const workDir = await mkdtemp(path.join(runsRoot, "standalone-"));
    const siteDir = path.join(workDir, "site");
    const dataDir = path.join(workDir, "data");
    const bundleDir = path.join(workDir, "bundle");
    const metaPath = path.join(workDir, "bundle-meta.json");
    await mkdir(dataDir, { recursive: true });

    const pluginPkg = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8"));
    execFileSync(
      process.execPath,
      [
        path.join(scriptsDir, "bundle-and-verify.mjs"),
        "--plugin-dir",
        pluginDir,
        "--out-dir",
        bundleDir,
        "--meta-path",
        metaPath,
        "--expected-version",
        pluginPkg.version,
      ],
      { stdio: "inherit" },
    );
    const bundleMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const builtPluginSha = computeSha256Hex(fs.readFileSync(path.join(pluginDir, "dist/plugin.mjs")));
    assert.equal(
      builtPluginSha,
      bundleMeta.files["backend.js"].sha256,
      "built dist/plugin.mjs must match backend.js inside the verified Registry bundle",
    );

    await createDisposableSiteFixture(siteDir);
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
    }

    const port = await freePort();
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    let site;
    let board;
    let grant;
    const receipt = {
      mode: "local-disposable-emdash",
      externalApps: "none",
      otherDinkusKitPlugins: "none",
      bundle: {
        slug: bundleMeta.slug,
        version: bundleMeta.version,
        multihash: bundleMeta.multihash,
        compressedBytes: bundleMeta.compressedBytes,
        backendBytes: bundleMeta.files["backend.js"].bytes,
        backendSha256: builtPluginSha,
        softHeadroomBytes: bundleMeta.headroom.softHeadroomBytes,
      },
      steps: [],
    };

    t.after(async () => {
      if (evidenceDir) {
        await writeFile(path.join(evidenceDir, "standalone-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
      }
      await browser.close();
      await board?.close();
      await site?.stop();
      await rm(workDir, { recursive: true, force: true });
    });

    const restart = async (canvas) => {
      await site?.stop();
      site = await startDisposableSite({ siteDir, dataDir, port, canvas });
    };
    const recordStep = async (name, fn) => {
      let failed = false;
      await t.test(name, async () => {
        try {
          await fn();
          receipt.steps.push({ name, status: "pass" });
        } catch (err) {
          failed = true;
          receipt.steps.push({ name, status: "fail", error: err?.message || String(err) });
          throw err;
        }
      });
      if (failed) throw new Error(`Stopped after failed step: ${name}`);
    };
    const snap = async (filename) => {
      if (evidenceDir) {
        await page.screenshot({ path: path.join(evidenceDir, filename), fullPage: false });
      }
    };

    const settings = page.getByRole("complementary", { name: "Settings" });
    const button = (name) => settings.getByRole("button", { name, exact: true });
    const liveHtml = async () => (await fetch(`${site.url}/`)).text();
    const openEditor = async () => {
      await page.goto(`${site.url}/_emdash/admin/content/pages/home`);
      const welcome = page.getByRole("button", { name: "Get Started" });
      await settings.or(welcome).first().waitFor({ timeout: 60_000 });
      await page.waitForLoadState("networkidle");
      if (await welcome.isVisible()) await welcome.click();
      await settings.waitFor();
    };
    const openPanel = async () => {
      await openEditor();
      await button("Canvas").click();
      await button("Share to board").or(settings.getByRole("link", { name: "1-Click Deploy Board to Cloudflare" })).first().waitFor();
    };
    const tool = (name, args) => callTool(site.url, grant.token.access_token, name, args);
    const shareTarget = async (optionRegex) => {
      await button("Share to board").click();
      assert.equal(await settings.getByRole("group", { name: "Add proposal" }).count(), 0, "no manual proposal form");
      assert.equal(await settings.getByLabel("New wording").count(), 0, "no manual wording input");
      const form = settings.getByRole("group", { name: "Share with board" });
      await form.getByRole("combobox", { name: "Text" }).click();
      await page.getByRole("option", { name: optionRegex }).click();
      await button("Share with board").click();
      await settings.getByRole("link", { name: /Open board/ }).first().waitFor();
    };
    const boardPropose = async (designText, text) => {
      const shared = await tool("dinkus-canvas__board_open", { share: grant.share });
      const design = shared.designs.find((d) => d.text === designText);
      assert.ok(design, `expected shared design "${designText}" on board`);
      const res = await tool("dinkus-canvas__board_propose", {
        share: grant.share,
        designId: design.designId,
        revisionId: design.revisionId,
        text,
      });
      assert.equal(res.status, "open");
      return res;
    };

    await recordStep("1. Clean EmDash site works standalone before Canvas is enabled", async () => {
      await restart(false);
      const setup = await fetch(`${site.url}/_emdash/api/setup/dev-bypass`, {
        method: "POST",
        headers: { "X-EmDash-Request": "1" },
      });
      assert.equal(setup.status, 200);
      await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/`);
      assert.match(await liveHtml(), /Everyday essentials/);
      await openEditor();
      assert.equal(await button("Canvas").count(), 0);
    });

    await recordStep("2. Board share, board_propose, approve, and cancel in standalone Canvas writes zero drafts", async () => {
      await restart(true);
      await openPanel();
      await settings.getByRole("link", { name: "1-Click Deploy Board to Cloudflare" }).waitFor();
      assert.equal(await button("Suggest wording").count(), 0, "manual Suggest wording button must not render");
      assert.equal(await button("Share to board").count(), 0, "Share to board stays hidden until configured");

      board = await startBoard(site.url);
      await page.goto(`${site.url}/_emdash/admin/plugins-manager/dinkus-canvas/settings`);
      await page.getByLabel("Board address").fill(`${board.origin}/open`);
      await page.getByRole("button", { name: "Save Settings" }).first().click();
      await page.getByText(/saved/i).first().waitFor();
      await page.goto(`${site.url}/_emdash/admin/plugins-manager`);
      await page.getByRole("button", { name: "Expand details" }).click();
      await page.getByRole("switch", { name: "Enable plugin MCP tools" }).click();
      await page.getByRole("switch", { name: "Disable plugin MCP tools" }).waitFor();

      const before = contentRows(dataDir);
      await openPanel();
      await shareTarget(/Everyday essentials/);
      const [tab] = await Promise.all([
        context.waitForEvent("page"),
        settings.getByRole("link", { name: /Open board/ }).first().click(),
      ]);
      await tab.getByRole("button", { name: /Approve|Allow/ }).waitFor();
      await tab.waitForTimeout(1_500);
      await tab.getByRole("button", { name: /Approve|Allow/ }).click();
      await tab.getByRole("heading", { name: "Everyday essentials" }).waitFor();
      await tab.getByLabel("New wording").fill("Better basics");
      await tab.getByRole("button", { name: "Send proposal" }).click();
      await tab.getByText("Sent for approval").waitFor();
      [grant] = board.sessions.values();
      await tab.close();

      await openPanel();
      await settings.getByText("Better basics").waitFor();
      await button("Approve").click();
      await button("Review in editor").click();
      const dialog = page.getByRole("dialog", { name: "Review proposed changes" });
      await dialog.waitFor();
      await snap("01-review-dialog-before-cancel.png");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await page.waitForTimeout(3_000);
      assert.deepEqual(contentRows(dataDir), before);
      assert.deepEqual(
        pluginRows(dataDir)
          .filter((row) => row.collection === "proposals")
          .map((row) => [row.text, row.status]),
        [["Better basics", "approved"]],
      );
    });

    await recordStep("3. Approved Canvas proposal persists across full EmDash server restart", async () => {
      await restart(true);
      await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin/content/pages/home`);
      await openPanel();
      await settings.getByText("Better basics").waitFor();
      await button("Review in editor").waitFor();
      await snap("02-after-restart-persistence.png");
      assert.deepEqual(
        pluginRows(dataDir)
          .filter((row) => row.collection === "proposals")
          .map((row) => [row.text, row.status]),
        [["Better basics", "approved"]],
      );
    });

    await recordStep("4. Stale proposal is rejected after hand edit without writing any draft", async () => {
      await page
        .getByRole("listitem")
        .filter({ hasText: "Everyday essentials" })
        .getByRole("button", { name: "Store hero", exact: true })
        .click();
      await page.getByRole("textbox", { name: "Headline" }).first().fill("Hand edited headline");
      await until(() => draftOf(dataDir)?.layout[0].headline === "Hand edited headline", "hand edit autosave");
      const before = contentRows(dataDir);
      await button("Review in editor").click();
      await page
        .getByText("This text changed after the proposal was made. Send a new proposal from the board.")
        .first()
        .waitFor();
      assert.equal(await page.getByRole("dialog", { name: "Review proposed changes" }).count(), 0);
      assert.deepEqual(contentRows(dataDir), before);
      await snap("03-stale-rejection.png");
      await button("Remove").click();
    });

    await recordStep("5. Human review applies one line to draft; only EmDash Publish updates live page", async () => {
      await openPanel();
      const beforeDraft = draftOf(dataDir);
      await shareTarget(/Hand edited headline/);
      await boardPropose("Hand edited headline", "Fresh seasonal drop");
      await openPanel();
      await settings.getByText("Fresh seasonal drop").waitFor();
      await button("Approve").click();
      await button("Review in editor").click();
      const dialog = page.getByRole("dialog", { name: "Review proposed changes" });
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Apply changes" }).click();
      await until(() => draftOf(dataDir)?.layout[0].headline === "Fresh seasonal drop", "applied draft autosave");
      const expected = structuredClone(beforeDraft);
      expected.layout[0].headline = "Fresh seasonal drop";
      assert.deepEqual(draftOf(dataDir), expected);
      assert.match(await liveHtml(), /Everyday essentials/);

      await page.getByRole("button", { name: "Publish changes" }).click();
      const publishDialog = page.getByRole("dialog", { name: "Publish changes?" });
      await publishDialog.waitFor();
      await publishDialog.getByRole("button", { name: "Publish changes" }).click();
      await until(async () => /Fresh seasonal drop/.test(await liveHtml()), "live published page");
      await snap("04-published-via-emdash.png");
    });

    await recordStep("6. Permission denial blocks Canvas routes fail-closed and role restoration recovers cleanly", async () => {
      setUserRole(dataDir, 20); // Contributor (lacks content:edit_any)
      const beforeContent = contentRows(dataDir);
      const beforePlugin = pluginRows(dataDir);

      const deniedStatuses = await page.evaluate(async () => {
        const panel = await fetch("/_emdash/api/plugins/dinkus-canvas/editor/panel", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" },
          body: JSON.stringify({ input: { type: "page_load" } }),
        });
        const admin = await fetch("/_emdash/api/plugins/dinkus-canvas/admin", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" },
          body: JSON.stringify({ input: { type: "page_load" } }),
        });
        return { panel: panel.status, admin: admin.status };
      });
      assert.equal(deniedStatuses.panel, 403, "editor/panel must deny Contributor role with 403");
      assert.equal(deniedStatuses.admin, 403, "admin overview route must deny Contributor role with 403");
      assert.match((await tool("dinkus-canvas__board_open", { share: grant.share })).denied, /permission/i);
      assert.deepEqual(contentRows(dataDir), beforeContent);
      assert.deepEqual(pluginRows(dataDir), beforePlugin);

      // Recover by restoring role 50 (Admin) and verifying full Canvas panel + board proposal flow resumes.
      setUserRole(dataDir, 50);
      await openPanel();
      await shareTarget(/Fresh seasonal drop/);
      await boardPropose("Fresh seasonal drop", "Recovered after role restore");
      await openPanel();
      await settings.getByText("Recovered after role restore").waitFor();
      await snap("05-recovered-after-role-restore.png");
    });

    await recordStep("7. Disabling and removing Canvas preserves pages, unpublished drafts, and native editing", async () => {
      await openEditor();
      await page.getByRole("textbox", { name: "Title", exact: true }).fill("Unpublished draft title");
      await until(() => draftOf(dataDir)?.title === "Unpublished draft title", "draft title before removal");
      const beforeRemoval = contentRows(dataDir);

      await page.goto(`${site.url}/_emdash/admin/plugins-manager`);
      await page.getByRole("switch", { name: "Disable plugin", exact: true }).click();
      await page.getByRole("switch", { name: "Enable plugin", exact: true }).waitFor();

      await openEditor();
      assert.equal(await button("Canvas").count(), 0);

      // Fully remove Canvas from EmDash config and restart.
      await restart(false);
      assert.deepEqual(contentRows(dataDir), beforeRemoval);
      assert.match(await liveHtml(), /Fresh seasonal drop/);

      await page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin/content/pages/home`);
      await openEditor();
      assert.equal(await button("Canvas").count(), 0);
      await page.getByRole("textbox", { name: "Title", exact: true }).fill("Native edit after removal");
      await until(() => draftOf(dataDir)?.title === "Native edit after removal", "native draft after removal");
      await snap("06-removed-pages-preserved.png");
    });
  },
);
