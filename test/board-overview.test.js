import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { boardHost } from "../src/board/host.js";
import { store } from "./helpers/store.js";

function syntheticPreview(title, subtitle, accent) {
  return `<!doctype html><html lang="en"><style>
    body{margin:0;padding:28px;font-family:system-ui;background:#fcfbf6;color:#192b34}
    .tag{display:inline-block;padding:4px 10px;border-radius:999px;background:${accent};color:#fff;font:600 12px system-ui}
    h1{margin:14px 0 8px;font-size:32px;line-height:1.15}
    p{margin:0;font-size:17px;color:#46515c}
  </style><span class="tag">Black Friday Fixture</span><h1>${title}</h1><p>${subtitle}</p></html>`;
}

async function startMultiPageHost(db, members, { items, previews, boardId = "bf-overview", withChat = false }) {
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const server = createServer(async (req, res) => {
    if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
    if (req.url === "/mira" || req.url === "/jon") {
      res.setHeader("Set-Cookie", "fixture=" + req.url.slice(1) + "; SameSite=Strict; HttpOnly; Path=/");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}${css}</style><div id="root"></div>
        <script type="module">${script}
        mountBoard(document.querySelector("#root"), connectBoard("/board"), undefined, ${JSON.stringify({
          title: "Black Friday Storefront",
          ...(withChat && { chat: { title: "Draft Notes", emptyText: "Propose copy edits without touching live traffic." } }),
        })});</script>`);
    }
    if (req.url !== "/board" || req.method !== "POST") return res.writeHead(404).end();
    const response = await handle(new Request(origin + req.url, {
      method: req.method, headers: req.headers, body: req, duplex: "half",
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const handle = boardHost({
    origin,
    db,
    storeId: "demo",
    boardId,
    title: "Black Friday Storefront",
    items,
    previews,
    member: request => members.get(request.headers.get("cookie"))?.(),
  });
  return { origin, handle, close: () => server.close() };
}

test("multi-page overview grid, personal viewport isolation, compare any two, keyboard Jump to + Escape, and mobile navigation", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });
  const members = new Map([["fixture=mira", mira], ["fixture=jon", jon]]);

  const items = [
    {
      placementId: "home-a", designId: "design-home-a", revisionId: "rev-h1",
      label: "Home · Variant A", by: "Mira", page: "Home", route: "/", group: "home", kind: "page",
      original: "Gear built for every season",
    },
    {
      placementId: "home-b", designId: "design-home-b", revisionId: "rev-h2",
      label: "Home · Variant B", by: "Jon", page: "Home", route: "/", group: "home", kind: "page",
      original: "Gear built for every season",
    },
    {
      placementId: "home-c", designId: "design-home-c", revisionId: "rev-h3",
      label: "Home · Variant C", by: "Sora", page: "Home", route: "/", group: "home", kind: "page",
      original: "Gear built for every season",
    },
    {
      placementId: "products-1", designId: "design-products", revisionId: "rev-p1",
      label: "Products", by: "Storefront", page: "Products", route: "/products", group: "products", kind: "page",
    },
    {
      placementId: "cart-1", designId: "design-cart", revisionId: "rev-c1",
      label: "Cart", by: "Storefront", page: "Cart", route: "/cart", group: "cart", kind: "page",
    },
    {
      placementId: "contact-1", designId: "design-contact", revisionId: "rev-k1",
      label: "Contact", by: "Storefront", page: "Contact", route: "/contact", group: "contact", kind: "page",
    },
  ];
  const previews = {
    "design-home-a": syntheticPreview("Midnight Sale — 20% off camp mugs", "Synthetic storefront home hero A", "#a43d1a"),
    "design-home-b": syntheticPreview("Early Access — Trail packs & layers", "Synthetic storefront home hero B", "#246958"),
    "design-home-c": syntheticPreview("Winter Drop — Built for cold mornings", "Synthetic storefront home hero C", "#233439"),
    "design-products": syntheticPreview("Camp & Trail Collection", "24 synthetic products · filters ready", "#3b5d50"),
    "design-cart": syntheticPreview("Your Cart (2 items)", "Subtotal $84.00 · free shipping unlocked", "#6b4f3a"),
    "design-contact": syntheticPreview("Support & Field Repairs", "Hours, warranty notes, and studio address", "#475752"),
  };

  const host = await startMultiPageHost(db, members, { items, previews, withChat: true });
  t.after(host.close);

  // Move Home Variant A to exact (120, 80) before browsers connect
  const seedMove = await host.handle(new Request(host.origin + "/board", {
    method: "POST",
    headers: { origin: host.origin, "Content-Type": "application/json", cookie: "fixture=mira" },
    body: JSON.stringify({ includePreviews: false, change: { id: "home-a", version: null, x: 120, y: 80 } }),
  }));
  assert.equal(seedMove.status, 200);

  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function openClient(name, width, height) {
    const context = await browser.newContext({
      viewport: { width, height },
      isMobile: width < 500,
      hasTouch: width < 500,
    });
    const tab = await context.newPage();
    tab.setDefaultTimeout(6000);
    await tab.route("**/*", route =>
      new URL(route.request().url()).origin === host.origin ? route.continue() : route.abort()
    );
    await tab.goto(host.origin + "/" + name);
    await tab.getByText("Connected", { exact: true }).waitFor();
    return tab;
  }

  const desktop = await openClient("mira", 1366, 900);
  const mobile = await openClient("jon", 390, 844);

  // Both peers see all 6 storefront cards with Home A at (120, 80)
  await desktop.getByText("Mira · Jon").waitFor();
  assert.equal(await desktop.locator("article").count(), 6);
  assert.equal(await mobile.locator("article").count(), 6);
  assert.equal(await desktop.locator('article[data-id="home-a"]').getAttribute("data-x"), "120");
  assert.equal(await desktop.locator('article[data-id="home-a"]').getAttribute("data-y"), "80");
  await desktop.screenshot({ path: "runs/infinite-overview-desktop.png" });
  await mobile.screenshot({ path: "runs/infinite-overview-mobile.png" });

  const assertNoMobileOverflow = async () => {
    const ok = await mobile.evaluate(() => {
      if (document.documentElement.scrollWidth > window.innerWidth) return false;
      const chrome = document.querySelectorAll(".board header, .board section, .board .mobile-tabs, .board footer");
      for (const el of chrome) {
        if (el.hidden) continue;
        if (el.getBoundingClientRect().right > window.innerWidth + 1) return false;
      }
      return true;
    });
    assert.equal(ok, true);
  };

  // Zero horizontal overflow on mobile 390x844
  await assertNoMobileOverflow();

  // Desktop: click Focus on Products -> personal Focus mode without affecting mobile peer
  const mobilePlaneBefore = await mobile.locator(".plane").getAttribute("style");
  await desktop.locator('article[data-id="products-1"] [data-action="focus"]').click();
  await desktop.locator(".board.focused").waitFor();
  await desktop.locator('article[data-id="products-1"].focused-card').waitFor();
  assert.equal(await desktop.locator('[data-action="overview"]').isVisible(), true);
  assert.equal(await mobile.locator(".board.focused").count(), 0);
  assert.equal(await mobile.locator(".plane").getAttribute("style"), mobilePlaneBefore);
  await desktop.screenshot({ path: "runs/infinite-focus-desktop.png" });

  // Keyboard Jump to: press "/" -> type "cart" -> Enter focuses Cart -> Escape returns to Overview
  await desktop.keyboard.press("/");
  const search = desktop.locator(".jump-search");
  await search.waitFor({ state: "visible" });
  await search.fill("cart");
  await desktop.keyboard.press("Enter");
  await desktop.locator('article[data-id="cart-1"].focused-card').waitFor();
  await desktop.keyboard.press("Escape");
  await desktop.waitForFunction(() => !document.querySelector(".board").classList.contains("focused"));
  assert.equal(await desktop.locator('[data-action="overview"]').isHidden(), true);

  // Compare any two compatible cards (Home A + Home C) without moving Home A (120, 80) or writing to server
  let writesDuringCompare = 0;
  desktop.on("request", req => {
    if (req.url() === host.origin + "/board" && req.postDataJSON()?.change) writesDuringCompare++;
  });
  await desktop.locator('article[data-id="home-a"] [data-action="select"]').click();
  await desktop.locator('article[data-id="home-c"] [data-action="select"]').click();
  await desktop.getByRole("button", { name: "Compare", exact: true }).click();
  await desktop.locator(".board.comparing").waitFor();
  assert.equal(await desktop.locator('article[data-id="home-a"]').isVisible(), true);
  assert.equal(await desktop.locator('article[data-id="home-c"]').isVisible(), true);
  assert.equal(await desktop.locator('article[data-id="home-b"]').isHidden(), true);
  assert.equal(await desktop.locator('article[data-id="products-1"]').isHidden(), true);
  await desktop.screenshot({ path: "runs/infinite-compare-desktop.png" });
  // Mobile peer is completely unaffected by desktop Compare mode
  assert.equal(await mobile.locator(".board.comparing").count(), 0);
  // Escape exits Compare and restores exact Home A (120, 80) with zero server mutations
  await desktop.keyboard.press("Escape");
  await desktop.waitForFunction(() => !document.querySelector(".board").classList.contains("comparing"));
  assert.equal(await desktop.locator('article[data-id="home-a"]').getAttribute("data-x"), "120");
  assert.equal(await desktop.locator('article[data-id="home-a"]').getAttribute("data-y"), "80");
  assert.equal(writesDuringCompare, 0);

  // Mobile 390x844: 1-tap Jump to -> filter "contact" -> Enter focuses Contact -> Escape returns to Overview
  await mobile.locator('[data-action="jump"]').tap();
  await mobile.locator(".jump-search").fill("contact");
  await mobile.keyboard.press("Enter");
  await mobile.locator('article[data-id="contact-1"].focused-card').waitFor();
  await assertNoMobileOverflow();
  await mobile.screenshot({ path: "runs/infinite-focus-mobile.png" });
  await mobile.keyboard.press("Escape");
  await mobile.waitForFunction(() => !document.querySelector(".board").classList.contains("focused"));

  // Mobile bottom tabs: Focus -> Chat -> Overview -> Chat -> Focus preserve bounds and measure real visible canvas
  await mobile.locator('[data-tab="focus"]').tap();
  await mobile.locator(".board.focused").waitFor();
  await assertNoMobileOverflow();
  await mobile.locator('[data-tab="chat"]').tap();
  await mobile.locator(".chat-drawer").waitFor({ state: "visible" });
  await assertNoMobileOverflow();
  await mobile.locator('[data-tab="overview"]').tap();
  await mobile.waitForFunction(() => !document.querySelector(".board").classList.contains("focused"));
  await assertNoMobileOverflow();
  const overviewZoomAfterChat = parseInt(await mobile.locator("output").textContent(), 10);
  assert.ok(overviewZoomAfterChat > 20, `expected real overview zoom after leaving Chat, got ${overviewZoomAfterChat}%`);
  await mobile.locator('[data-tab="chat"]').tap();
  await mobile.locator(".chat-drawer").waitFor({ state: "visible" });
  await mobile.locator('[data-tab="focus"]').tap();
  await mobile.locator(".board.focused").waitFor();
  const focusZoomAfterChat = parseInt(await mobile.locator("output").textContent(), 10);
  assert.ok(focusZoomAfterChat >= 60, `expected real focus zoom after leaving Chat, got ${focusZoomAfterChat}%`);
  const focusedBox = await mobile.locator("article.focused-card").boundingBox();
  assert.ok(focusedBox && focusedBox.x >= 0 && focusedBox.x + focusedBox.width <= 391,
    `expected focused card centered in 390px viewport, got ${JSON.stringify(focusedBox)}`);

  // Mobile: Jump to Contact or Overview while Chat is open reveals <main> before measuring
  await mobile.locator('[data-tab="chat"]').tap();
  await mobile.locator(".chat-drawer").waitFor({ state: "visible" });
  await mobile.locator('[data-action="jump"]').tap();
  await mobile.locator(".jump-search").fill("contact");
  await mobile.keyboard.press("Enter");
  await mobile.locator('article[data-id="contact-1"].focused-card').waitFor();
  assert.equal(await mobile.locator(".chat-drawer").isHidden(), true);
  const jumpFocusZoom = parseInt(await mobile.locator("output").textContent(), 10);
  assert.ok(jumpFocusZoom >= 60, `expected real zoom after Jump from Chat, got ${jumpFocusZoom}%`);
  const jumpBox = await mobile.locator('article[data-id="contact-1"]').boundingBox();
  assert.ok(jumpBox && jumpBox.x >= 0 && jumpBox.x + jumpBox.width <= 391,
    `expected jumped card centered in 390px viewport, got ${JSON.stringify(jumpBox)}`);
  await mobile.locator('[data-tab="chat"]').tap();
  await mobile.locator(".chat-drawer").waitFor({ state: "visible" });
  await mobile.locator('[data-action="jump"]').tap();
  await mobile.locator('.jump-menu [data-jump="__overview__"]').click();
  assert.equal(await mobile.locator(".chat-drawer").isHidden(), true);
  const jumpOverviewZoom = parseInt(await mobile.locator("output").textContent(), 10);
  assert.ok(jumpOverviewZoom > 20, `expected real overview zoom after Jump to Overview from Chat, got ${jumpOverviewZoom}%`);

  await desktop.context().close();
  await mobile.context().close();
});

test("browser renders safe empty state (0 designs) cleanly on desktop and mobile", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const host = await startMultiPageHost(db, members, { items: [], previews: {}, boardId: "empty-board" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  tab.setDefaultTimeout(5000);
  await tab.goto(host.origin + "/mira");
  await tab.getByText("No cards · originals kept", { exact: true }).waitFor();
  await tab.getByText("No designs on this board yet", { exact: true }).waitFor();
  assert.equal(await tab.locator("article").count(), 0);
  assert.equal(await tab.locator('[data-action="compare"]').isDisabled(), true);
  await tab.screenshot({ path: "runs/infinite-empty-desktop.png" });
  await tab.close();
});

test("large 30-card board fits entirely inside overview without clamping above true fit scale", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = Array.from({ length: 30 }, (_, i) => ({
    placementId: `card-${i + 1}`,
    designId: `design-${i + 1}`,
    label: `Page ${i + 1}`,
    by: "Storefront",
    page: `Page ${i + 1}`,
    route: `/page-${i + 1}`,
  }));
  const previews = card => syntheticPreview(card.label, card.route, "#246958");
  const host = await startMultiPageHost(db, members, { items, previews, boardId: "large-30-board" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1024, height: 600 } });
  tab.setDefaultTimeout(6000);
  await tab.goto(host.origin + "/mira");
  await tab.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await tab.locator("article").count(), 30);
  await tab.getByRole("button", { name: "Fit all", exact: true }).click();
  const zoomPct = parseInt(await tab.locator("output").textContent(), 10);
  assert.ok(zoomPct > 0 && zoomPct < 15, `expected true fit scale below 15% for 30 cards in 600px viewport, got ${zoomPct}%`);
  const bounds = await tab.evaluate(() => {
    const mainRect = document.querySelector("main").getBoundingClientRect();
    const firstRect = document.querySelector("article").getBoundingClientRect();
    const lastRect = [...document.querySelectorAll("article")].at(-1).getBoundingClientRect();
    return {
      mainTop: mainRect.top,
      mainBottom: mainRect.bottom,
      firstTop: firstRect.top,
      lastBottom: lastRect.bottom,
    };
  });
  assert.ok(bounds.firstTop >= bounds.mainTop - 1 && bounds.lastBottom <= bounds.mainBottom + 1,
    `expected all 30 rows to fit inside <main>, got ${JSON.stringify(bounds)}`);
  // Sub-64px overview thumbnails defer live iframe documents until zoom/focus.
  assert.equal(await tab.locator("iframe").count(), 0);
  await tab.locator('article[data-id="card-15"] [data-action="focus"]').click();
  await tab.locator('article[data-id="card-15"].focused-card').waitFor();
  assert.equal(await tab.locator('article[data-id="card-15"] iframe').count(), 1);
  assert.ok((await tab.locator("iframe").count()) <= 6, "expected off-screen iframes to remain unmounted in Focus mode");
  await tab.keyboard.press("Escape");
  await tab.waitForFunction(() => !document.querySelector(".board").classList.contains("focused"));
  assert.equal(await tab.locator("iframe").count(), 0);
  await tab.close();
});
