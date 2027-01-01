import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "@playwright/test";
import { boardHost } from "../src/board/host.js";
import { board } from "../src/board/session.js";
import {
  breakpointLabel,
  DEFAULT_CARD_HEIGHT,
  DEFAULT_CARD_WIDTH,
  VIEWPORT_PRESETS,
} from "../src/board/view.js";
import {
  CanvasBoardRoom,
  mergeBoardCards,
  normalizeDesigns,
  validateClientMessage,
} from "../worker/src/room.js";
import { store } from "./helpers/store.js";

function responsivePreviewHtml(title) {
  return `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; color: #1a272c; background: rgb(232, 244, 240); }
    header { padding: 24px; background: #203238; color: #fff; }
    .mode-pill::after { content: "desktop"; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding: 20px; }
    .tile { min-height: 220px; padding: 18px; border-radius: 12px; background: #fff; border: 1px solid #d0d7d4; }
    footer { padding: 48px 24px; background: #142227; color: #f4f6f5; margin-top: 24px; }
    @media (max-width: 1023px) {
      html, body { background: rgb(248, 243, 230); }
      .mode-pill::after { content: "tablet"; }
      .grid { grid-template-columns: repeat(2, 1fr); }
    }
    @media (max-width: 639px) {
      html, body { background: rgb(252, 236, 232); }
      .mode-pill::after { content: "mobile"; }
      .grid { grid-template-columns: 1fr; }
    }
  </style></head><body>
    <header>
      <div class="mode-pill" data-testid="mode-pill">Mode: </div>
      <h1>${title}</h1>
    </header>
    <section class="grid">
      <div class="tile">Section 1</div>
      <div class="tile">Section 2</div>
      <div class="tile">Section 3</div>
      <div class="tile">Section 4</div>
      <div class="tile">Section 5</div>
      <div class="tile">Section 6</div>
      <div class="tile">Section 7</div>
      <div class="tile">Section 8</div>
      <div class="tile">Section 9</div>
      <div class="tile">Section 10</div>
      <div class="tile">Section 11</div>
      <div class="tile">Section 12</div>
    </section>
    <footer id="page-footer">Storefront Footer</footer>
  </body></html>`;
}

function createRoomSql(db) {
  return {
    exec(query, ...params) {
      const trimmed = query.trim();
      if (/^SELECT\b/i.test(trimmed)) {
        const rows = db.prepare(query).all(...params);
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
      }
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [], rowsRead: 0, rowsWritten: 0 };
      }
      const res = db.prepare(query).run(...params);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(res.changes ?? 0) };
    },
  };
}

async function startBoardServer(db, members, { items, previews, boardId = "responsive-board", mountOptions = {} }) {
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const server = createServer(async (req, res) => {
    if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
    if (req.url === "/mira" || req.url === "/viewer") {
      res.setHeader("Set-Cookie", "fixture=" + req.url.slice(1) + "; SameSite=Strict; HttpOnly; Path=/");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}${css}</style><div id="root"></div>
        <script type="module">${script}
        mountBoard(document.querySelector("#root"), connectBoard("/board"), undefined, ${JSON.stringify({
          title: "Responsive Screens",
          pollIntervalMs: 80,
          ...mountOptions,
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
    title: "Responsive Screens",
    items,
    previews,
    member: request => members.get(request.headers.get("cookie"))?.(),
  });
  return { origin, handle, close: () => server.close() };
}

test("breakpoint helpers, session/host w/h clamping & validation, and worker DO schema upgrade", async t => {
  assert.equal(DEFAULT_CARD_WIDTH, 480);
  assert.equal(DEFAULT_CARD_HEIGHT, 408);
  assert.deepEqual(VIEWPORT_PRESETS.mobile, { label: "Mobile", w: 390, h: 844 });
  assert.deepEqual(VIEWPORT_PRESETS.tablet, { label: "Tablet", w: 768, h: 900 });
  assert.deepEqual(VIEWPORT_PRESETS.desktop, { label: "Desktop", w: 1280, h: 800 });

  assert.equal(breakpointLabel(320), "Mobile");
  assert.equal(breakpointLabel(639), "Mobile");
  assert.equal(breakpointLabel(640), "Tablet");
  assert.equal(breakpointLabel(768), "Tablet");
  assert.equal(breakpointLabel(1023), "Tablet");
  assert.equal(breakpointLabel(1024), "Desktop");
  assert.equal(breakpointLabel(1280), "Desktop");
  assert.equal(breakpointLabel(1600), "Desktop");

  // Session layer: omitted w/h stays omitted; out-of-range finite integers clamp; non-integers reject
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const sync = board({
    db,
    storeId: "demo",
    boardId: "dims-unit",
    items: [
      { placementId: "default-card", designId: "d1", label: "Default", by: "Mira" },
      { placementId: "clamped-card", designId: "d2", label: "Clamped", by: "Mira", w: 200, h: 2500 },
    ],
  });
  const initial = await sync(mira);
  const defCard = initial.cards.find(c => c.id === "default-card");
  const clampCard = initial.cards.find(c => c.id === "clamped-card");
  assert.equal("w" in defCard, false);
  assert.equal("h" in defCard, false);
  assert.equal(clampCard.w, 320);
  assert.equal(clampCard.h, 1600);

  // Reject non-finite / float dimensions
  await assert.rejects(
    sync(mira, { id: "default-card", version: null, x: 0, y: 0, w: 640.5, h: 800 }),
    /Invalid position/,
  );
  await assert.rejects(
    sync(mira, { id: "default-card", version: null, x: 0, y: 0, w: NaN, h: 800 }),
    /Invalid position/,
  );

  // Resize persists and subsequent position-only move preserves w/h
  const resized = await sync(mira, { id: "default-card", version: null, x: 20, y: 30, w: 1900, h: 250 });
  const resizedCard = resized.cards.find(c => c.id === "default-card");
  assert.equal(resizedCard.w, 1600);
  assert.equal(resizedCard.h, 400);
  const movedOnly = await sync(mira, { id: "default-card", version: resizedCard.version, x: 80, y: 90 });
  const movedCard = movedOnly.cards.find(c => c.id === "default-card");
  assert.equal(movedCard.x, 80);
  assert.equal(movedCard.y, 90);
  assert.equal(movedCard.w, 1600);
  assert.equal(movedCard.h, 400);

  // Worker DO: pre-existing SQLite cards table without w/h upgrades cleanly and persists w/h
  const roomDb = new DatabaseSync(":memory:");
  t.after(() => roomDb.close());
  roomDb.exec(`
    CREATE TABLE cards (
      board_key TEXT NOT NULL,
      card_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (board_key, card_id)
    );
    INSERT INTO cards (board_key, card_id, x, y, version, updated_at)
    VALUES ('["https://shop.example","canvas","share-1"]', 'legacy-card', 10, 20, 1, 1000);
  `);
  const room = new CanvasBoardRoom({ storage: { sql: createRoomSql(roomDb) } }, {});
  const boardKey = '["https://shop.example","canvas","share-1"]';
  const before = room.listPersistedCards(boardKey);
  assert.deepEqual(before, [{ id: "legacy-card", x: 10, y: 20, version: 1 }]);

  const wsMoveValid = validateClientMessage({
    type: "move", cardId: "legacy-card", x: 15, y: 25, w: 3000, h: 100, version: 1,
  });
  assert.equal(wsMoveValid.ok, true);
  assert.equal(wsMoveValid.message.w, 1600);
  assert.equal(wsMoveValid.message.h, 400);

  const wsMoveFloat = validateClientMessage({
    type: "move", cardId: "legacy-card", x: 15, y: 25, w: 500.5, version: 1,
  });
  assert.equal(wsMoveFloat.ok, false);
  assert.equal(wsMoveFloat.code, "INVALID_MOVE");

  const applied = room.applyCardMove({
    boardKey,
    move: { id: "legacy-card", x: 15, y: 25, w: 1280, h: 800, version: 1 },
    validCardIds: ["legacy-card"],
    now: 2000,
  });
  assert.equal(applied.conflict, false);
  assert.deepEqual(applied.card, { id: "legacy-card", x: 15, y: 25, w: 1280, h: 800, version: 2 });

  // Position-only move in Worker DO preserves existing w/h
  const preserved = room.applyCardMove({
    boardKey,
    move: { id: "legacy-card", x: 40, y: 50, version: 2 },
    validCardIds: ["legacy-card"],
    now: 3000,
  });
  assert.deepEqual(preserved.card, { id: "legacy-card", x: 40, y: 50, w: 1280, h: 800, version: 3 });

  const designs = normalizeDesigns({
    designs: [{ placementId: "legacy-card", designId: "d1", pageId: "home", label: "Home", text: "Hi" }],
  });
  const merged = mergeBoardCards(designs, room.listPersistedCards(boardKey));
  assert.equal(merged[0].w, 1280);
  assert.equal(merged[0].h, 800);
});

test("corner & edge resize handles reflow real @media CSS live and persist across reload", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "home-screen",
      designId: "design-home",
      label: "Storefront Home",
      by: "Mira",
      page: "Home",
      route: "/",
      w: 1280,
      h: 800,
    },
  ];
  const previews = { "design-home": responsivePreviewHtml("Live Responsive Storefront") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "resize-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="home-screen"]');
  const badge = card.locator("[data-viewport-badge]");
  await page.waitForFunction(() => document.querySelector('article[data-id="home-screen"] iframe'));
  assert.equal(await card.getAttribute("data-w"), "1280");
  assert.equal(await card.getAttribute("data-h"), "800");
  assert.equal(await card.getAttribute("data-breakpoint"), "desktop");
  assert.equal(await badge.textContent(), "1280×800 · Desktop");

  const readIframeLayout = async () => {
    const frameHandle = await card.locator("iframe").elementHandle();
    const frame = await frameHandle.contentFrame();
    return frame.evaluate(() => ({
      innerWidth: window.innerWidth,
      bg: getComputedStyle(document.body).backgroundColor,
      columns: getComputedStyle(document.querySelector(".grid")).gridTemplateColumns.split(" ").length,
      mode: getComputedStyle(document.querySelector(".mode-pill"), "::after").content,
    }));
  };

  // Initial Desktop layout inside sandboxed srcdoc iframe
  const desktopLayout = await readIframeLayout();
  assert.equal(desktopLayout.innerWidth, 1280);
  assert.equal(desktopLayout.bg, "rgb(232, 244, 240)");
  assert.equal(desktopLayout.columns, 3);
  assert.equal(desktopLayout.mode, '"desktop"');

  // Drag corner handle inward to shrink from 1280px Desktop -> <640px Mobile (accounting for board zoom)
  const scale = await page.evaluate(() => parseInt(document.querySelector("output").textContent, 10) / 100);
  const seBox = await card.locator('[data-resize="se"]').boundingBox();
  assert.ok(seBox, "expected bottom-right resize handle bounding box");
  const startX = seBox.x + seBox.width / 2;
  const startY = seBox.y + seBox.height / 2;
  // Shrink width by ~860px (1280 -> ~420) and height by ~140px (800 -> ~660) in board coords
  const deltaScreenX = -860 * scale;
  const deltaScreenY = -140 * scale;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaScreenX, startY + deltaScreenY, { steps: 10 });

  // Verify LIVE reflow during drag BEFORE pointerup!
  const midW = Number(await card.getAttribute("data-w"));
  const midH = Number(await card.getAttribute("data-h"));
  assert.ok(midW >= 360 && midW <= 500, `expected dragged width in Mobile range, got ${midW}`);
  assert.ok(midH >= 600 && midH <= 720, `expected dragged height around 660, got ${midH}`);
  assert.equal(await card.getAttribute("data-breakpoint"), "mobile");
  assert.equal(await badge.textContent(), `${midW}×${midH} · Mobile`);

  const mobileLayoutLive = await readIframeLayout();
  assert.equal(mobileLayoutLive.innerWidth, midW);
  assert.equal(mobileLayoutLive.bg, "rgb(252, 236, 232)");
  assert.equal(mobileLayoutLive.columns, 1);
  assert.equal(mobileLayoutLive.mode, '"mobile"');

  // Release to persist to server
  await page.mouse.up();
  await page.waitForTimeout(180);

  // Reload page and verify persisted Mobile dimensions survive reload
  await page.reload();
  await page.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("data-w"), String(midW));
  assert.equal(await card.getAttribute("data-h"), String(midH));
  assert.equal(await badge.textContent(), `${midW}×${midH} · Mobile`);
  const afterReloadLayout = await readIframeLayout();
  assert.equal(afterReloadLayout.innerWidth, midW);
  assert.equal(afterReloadLayout.columns, 1);

  // Drag right-edge handle outward into Tablet breakpoint (640..1023) without changing height
  const scaleAfter = await page.evaluate(() => parseInt(document.querySelector("output").textContent, 10) / 100);
  const eBox = await card.locator('[data-resize="e"]').boundingBox();
  assert.ok(eBox, "expected right-edge resize handle bounding box");
  const eStartX = eBox.x + eBox.width / 2;
  const eStartY = eBox.y + eBox.height / 2;
  await page.mouse.move(eStartX, eStartY);
  await page.mouse.down();
  await page.mouse.move(eStartX + 360 * scaleAfter, eStartY + 120, { steps: 6 });
  await page.mouse.up();

  const tabletW = Number(await card.getAttribute("data-w"));
  const tabletH = Number(await card.getAttribute("data-h"));
  assert.ok(tabletW >= 640 && tabletW <= 1023, `expected Tablet width 640..1023, got ${tabletW}`);
  assert.equal(tabletH, midH, "right-edge handle must preserve height");
  assert.equal(await card.getAttribute("data-breakpoint"), "tablet");
  const tabletLayout = await readIframeLayout();
  assert.equal(tabletLayout.columns, 2);
  assert.equal(tabletLayout.mode, '"tablet"');
});

test("1-tap Mobile/Tablet/Desktop presets persist, respect writerGeneration, and work locally in read-only mode", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "landing-1",
      designId: "design-landing",
      label: "Landing",
      by: "Mira",
      page: "Landing",
      route: "/landing",
    },
  ];
  const previews = { "design-landing": responsivePreviewHtml("Landing Page") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "presets-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="landing-1"]');
  const badge = card.locator("[data-viewport-badge]");

  // Default omitted w/h starts at 480x408
  assert.equal(await card.getAttribute("data-w"), "480");
  assert.equal(await card.getAttribute("data-h"), "408");
  assert.equal(await badge.textContent(), "480×408 · Mobile");

  // 1-tap Desktop preset -> 1280x800
  await card.locator('[data-preset="desktop"]').click();
  await page.waitForFunction(() => document.querySelector('article[data-id="landing-1"]')?.dataset.w === "1280");
  assert.equal(await badge.textContent(), "1280×800 · Desktop");
  assert.equal(await card.locator('[data-preset="desktop"]').getAttribute("aria-pressed"), "true");

  // 1-tap Tablet preset -> 768x900
  await card.locator('[data-preset="tablet"]').click();
  await page.waitForFunction(() => document.querySelector('article[data-id="landing-1"]')?.dataset.w === "768");
  assert.equal(await badge.textContent(), "768×900 · Tablet");
  assert.equal(await card.locator('[data-preset="tablet"]').getAttribute("aria-pressed"), "true");

  // 1-tap Mobile preset -> 390x844
  await card.locator('[data-preset="mobile"]').click();
  await page.waitForFunction(() => document.querySelector('article[data-id="landing-1"]')?.dataset.w === "390");
  assert.equal(await badge.textContent(), "390×844 · Mobile");
  assert.equal(await card.locator('[data-preset="mobile"]').getAttribute("aria-pressed"), "true");
  await page.waitForTimeout(180);

  // Reload confirms persisted Mobile preset (390x844)
  await page.reload();
  await page.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("data-w"), "390");
  assert.equal(await card.getAttribute("data-h"), "844");
  assert.equal(await badge.textContent(), "390×844 · Mobile");

  // Writer-generation guard: restore server to gen 2 with Tablet dimensions while stale tab is open
  // Pause polls on the browser briefly by intercepting polling GET/POST without change so stale tab sends gen 1 on click
  await page.route("**/board", async route => {
    const body = route.request().postDataJSON();
    if (!body?.change) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          boardId: "presets-e2e",
          writerGeneration: 1,
          cards: [{
            id: "landing-1", label: "Landing", by: "Mira", x: 0, y: 0, w: 390, h: 844, version: 3,
          }],
          people: ["Mira"],
          conflict: false,
        }),
      });
    }
    return route.continue();
  });

  const restored = await host.handle.restore(
    new Request(host.origin + "/board", { headers: { cookie: "fixture=mira" } }),
    { placements: [{ id: "landing-1", x: 0, y: 0, w: 768, h: 900 }] },
  );
  assert.equal(restored.writerGeneration, 2);

  // Stale tab clicks Desktop preset -> server rejects with 409 GENERATION_MISMATCH -> board wipes cleanly
  await card.locator('[data-preset="desktop"]').click();
  await page.getByText("Board restored · reopen from EmDash to resync", { exact: true }).waitFor();
  assert.equal(await page.locator("article").count(), 0);

  // Verify server still holds restored 768x900 (stale gen-1 preset did NOT overwrite!)
  const checkRes = await host.handle(new Request(host.origin + "/board", {
    method: "POST",
    headers: { origin: host.origin, "Content-Type": "application/json", cookie: "fixture=mira" },
    body: JSON.stringify({ includePreviews: false }),
  }));
  const checkState = await checkRes.json();
  assert.equal(checkState.writerGeneration, 2);
  assert.equal(checkState.cards[0].w, 768);
  assert.equal(checkState.cards[0].h, 900);

  // Read-only mode: clicking presets updates dimensions locally without writing to server
  const roHost = await startBoardServer(db, members, {
    items,
    previews,
    boardId: "readonly-presets",
    mountOptions: { readOnly: true },
  });
  t.after(roHost.close);
  const roPage = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  let roWrites = 0;
  roPage.on("request", req => {
    if (req.url() === roHost.origin + "/board" && req.postDataJSON()?.change) roWrites++;
  });
  await roPage.goto(roHost.origin + "/mira");
  await roPage.getByText("View-only access", { exact: true }).waitFor();
  const roCard = roPage.locator('article[data-id="landing-1"]');
  await roCard.locator('[data-preset="desktop"]').click();
  assert.equal(await roCard.getAttribute("data-w"), "1280");
  assert.equal(await roCard.getAttribute("data-h"), "800");
  await roPage.waitForTimeout(200);
  // Persists across local polls and triggers zero server writes
  assert.equal(await roCard.getAttribute("data-w"), "1280");
  assert.equal(roWrites, 0);
  await roPage.close();
});

test("Interact / Scroll-inside mode scrolls tall sandboxed iframe without zooming canvas and exits via Escape, Done, or background click", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "tall-page",
      designId: "design-tall",
      label: "Long Storefront",
      by: "Mira",
      page: "Store",
      route: "/store",
      w: 390,
      h: 640,
    },
  ];
  const previews = { "design-tall": responsivePreviewHtml("Scrollable Page") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "scroll-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="tall-page"]');
  const interactBtn = card.locator('[data-action="interact"]');
  await page.waitForFunction(() => document.querySelector('article[data-id="tall-page"] iframe'));

  const readScrollTop = async () => {
    const frameHandle = await card.locator("iframe").elementHandle();
    const frame = await frameHandle.contentFrame();
    return frame.evaluate(() => ({
      scrollTop: document.scrollingElement.scrollTop,
      scrollHeight: document.scrollingElement.scrollHeight,
      clientHeight: document.scrollingElement.clientHeight,
    }));
  };

  // Before Interact mode: iframe is sandboxed & inert; wheel zooms canvas instead of scrolling iframe
  const initialMeta = await page.evaluate(() => {
    const f = document.querySelector('article[data-id="tall-page"] iframe');
    return { sandbox: f.getAttribute("sandbox"), inert: f.inert };
  });
  assert.deepEqual(initialMeta, { sandbox: "", inert: true });
  const initialMetrics = await readScrollTop();
  assert.ok(initialMetrics.scrollHeight > initialMetrics.clientHeight + 400,
    `expected tall scrollable document, got ${JSON.stringify(initialMetrics)}`);
  assert.equal(initialMetrics.scrollTop, 0);

  // Activate Scroll / Interact mode via toolbar button
  await interactBtn.click();
  await page.locator('article[data-id="tall-page"].interacting').waitFor();
  assert.equal(await interactBtn.getAttribute("aria-pressed"), "true");
  assert.equal(await interactBtn.textContent(), "Done");
  const activeMeta = await page.evaluate(() => {
    const f = document.querySelector('article[data-id="tall-page"] iframe');
    return { sandbox: f.getAttribute("sandbox"), inert: f.inert };
  });
  assert.deepEqual(activeMeta, { sandbox: "", inert: false });

  // Wheel over the iframe scrolls the inner page without changing Canvas zoom or plane transform
  const zoomBefore = await page.locator("output").textContent();
  const planeBefore = await page.locator(".plane").getAttribute("style");
  const slotBox = await card.locator(".preview-slot").boundingBox();
  assert.ok(slotBox, "expected preview slot bounding box");
  await page.mouse.move(slotBox.x + slotBox.width / 2, slotBox.y + slotBox.height / 2);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(150);

  const afterScroll = await readScrollTop();
  assert.ok(afterScroll.scrollTop > 100, `expected iframe scrollTop > 100, got ${afterScroll.scrollTop}`);
  assert.equal(await page.locator("output").textContent(), zoomBefore);
  assert.equal(await page.locator(".plane").getAttribute("style"), planeBefore);

  // Pressing Escape exits Interact mode cleanly
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector('article[data-id="tall-page"]').classList.contains("interacting"));
  assert.equal(await interactBtn.getAttribute("aria-pressed"), "false");
  assert.equal(await interactBtn.textContent(), "Scroll");
  assert.equal(await page.evaluate(() => document.querySelector('article[data-id="tall-page"] iframe').inert), true);

  // Double-clicking the preview area enters Interact mode, and clicking Done exits it
  await page.mouse.dblclick(slotBox.x + slotBox.width / 2, slotBox.y + slotBox.height / 2);
  await page.locator('article[data-id="tall-page"].interacting').waitFor();
  const pill = page.locator("[data-interact-pill]");
  await pill.waitFor({ state: "visible" });
  assert.equal(await pill.locator("[data-interact-label]").textContent(), "Long Storefront");
  await pill.locator('[data-action="exit-interact"]').click();
  await page.waitForFunction(() => !document.querySelector('article[data-id="tall-page"]').classList.contains("interacting"));
  assert.equal(await pill.isHidden(), true);

  // Clicking outside on Canvas background also exits Interact mode so users are never trapped
  await interactBtn.click();
  await page.locator('article[data-id="tall-page"].interacting').waitFor();
  await pill.waitFor({ state: "visible" });
  const mainBox = await page.locator("main").boundingBox();
  await page.mouse.click(mainBox.x + 20, mainBox.y + 20);
  await page.waitForFunction(() => !document.querySelector('article[data-id="tall-page"]').classList.contains("interacting"));
  assert.equal(await pill.isHidden(), true);
});

test("mobile touch gesture contract: unselected body pans, tap selects, header or selected moves, double-tap shows Done scrolling pill", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "mobile-home",
      designId: "design-mobile-home",
      label: "Mobile Storefront",
      by: "Mira",
      page: "Home",
      route: "/",
    },
  ];
  const previews = { "design-mobile-home": responsivePreviewHtml("Mobile Storefront") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "mobile-gestures-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="mobile-home"]');
  const slot = card.locator(".preview-slot");
  const head = card.locator(".card-head");
  const pill = page.locator("[data-interact-pill]");
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y), id: 1 }],
  });

  // 1. Touch drag on unselected screen preview body (.preview-slot) pans canvas without moving card
  const slotBox1 = await slot.boundingBox();
  const planeBeforePan = await page.locator(".plane").getAttribute("style");
  const cardXBefore = await card.getAttribute("data-x");
  const cardYBefore = await card.getAttribute("data-y");
  await touch("touchStart", slotBox1.x + slotBox1.width / 2, slotBox1.y + slotBox1.height / 2);
  await touch("touchMove", slotBox1.x + slotBox1.width / 2 + 50, slotBox1.y + slotBox1.height / 2 + 40);
  await touch("touchEnd");
  await page.waitForFunction(prev => document.querySelector(".plane").getAttribute("style") !== prev, planeBeforePan);
  assert.equal(await card.getAttribute("data-x"), cardXBefore);
  assert.equal(await card.getAttribute("data-y"), cardYBefore);
  assert.equal(await card.evaluate(el => el.classList.contains("selected-card")), false);

  // 2. Touch drag on unselected screen header (.card-head) moves screen immediately
  const headBox = await head.boundingBox();
  await touch("touchStart", headBox.x + 24, headBox.y + headBox.height / 2);
  await touch("touchMove", headBox.x + 64, headBox.y + headBox.height / 2 + 30);
  await touch("touchEnd");
  await page.waitForFunction(prev => document.querySelector('article[data-id="mobile-home"]').dataset.x !== prev, cardXBefore);
  const movedXAfterHead = Number(await card.getAttribute("data-x"));
  assert.ok(movedXAfterHead > Number(cardXBefore), `expected header drag to move card right, got ${movedXAfterHead}`);

  // 3. Single tap on screen selects it (.selected-card); dragging selected screen body moves it
  const slotBox2 = await slot.boundingBox();
  const tapX = slotBox2.x + slotBox2.width / 2;
  const tapY = slotBox2.y + slotBox2.height / 2;
  await touch("touchStart", tapX, tapY);
  await touch("touchEnd");
  await page.locator('article[data-id="mobile-home"].selected-card').waitFor();

  const xBeforeSelectedDrag = await card.getAttribute("data-x");
  await page.waitForTimeout(360); // wait past double-tap window before dragging selected body
  await touch("touchStart", tapX, tapY);
  await touch("touchMove", tapX + 45, tapY + 25);
  await touch("touchEnd");
  await page.waitForFunction(prev => document.querySelector('article[data-id="mobile-home"]').dataset.x !== prev, xBeforeSelectedDrag);

  // 4. Single tap on empty canvas background deselects screen
  const mainBox = await page.locator("main").boundingBox();
  await touch("touchStart", mainBox.x + 16, mainBox.y + 16);
  await touch("touchEnd");
  await page.waitForFunction(() => !document.querySelector('article[data-id="mobile-home"]').classList.contains("selected-card"));

  // 5. Touch double-tap on preview body enters Scroll mode & shows floating Done scrolling pill
  const slotBox3 = await slot.boundingBox();
  const dtX = slotBox3.x + slotBox3.width / 2;
  const dtY = slotBox3.y + slotBox3.height / 2;
  await touch("touchStart", dtX, dtY);
  await touch("touchEnd");
  await page.waitForTimeout(60);
  await touch("touchStart", dtX, dtY);
  await touch("touchEnd");
  await page.locator('article[data-id="mobile-home"].interacting').waitFor();
  await pill.waitFor({ state: "visible" });
  assert.equal(await pill.locator("[data-interact-label]").textContent(), "Mobile Storefront");

  // Tapping Done scrolling exits Scroll mode cleanly and hides the pill
  await pill.locator('[data-action="exit-interact"]').tap();
  await page.waitForFunction(() => !document.querySelector('article[data-id="mobile-home"]').classList.contains("interacting"));
  assert.equal(await pill.isHidden(), true);
});

test("rapid preset switches while the first save is delayed serialize against acknowledged versions without CAS conflicts", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "rapid-card",
      designId: "design-rapid",
      label: "Rapid Preset Screen",
      by: "Mira",
      page: "Home",
      route: "/",
    },
  ];
  const previews = { "design-rapid": responsivePreviewHtml("Rapid Preset Screen") };
  const host = await startBoardServer(db, members, {
    items,
    previews,
    boardId: "rapid-presets-e2e",
    mountOptions: { pollIntervalMs: 5000 },
  });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(6000);

  let releaseFirstWrite;
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve; });
  let firstWriteCaptured;
  const firstWriteSeen = new Promise(resolve => { firstWriteCaptured = resolve; });
  const writeLog = [];

  await page.route("**/board", async route => {
    const body = route.request().postDataJSON();
    if (body?.change) {
      const idx = writeLog.length;
      const entry = { request: body.change, response: null };
      writeLog.push(entry);
      if (idx === 0) {
        firstWriteCaptured();
        await firstWriteGate;
      }
      const response = await route.fetch();
      const json = await response.json();
      entry.response = {
        conflict: json.conflict,
        card: json.cards.find(c => c.id === "rapid-card"),
      };
      return route.fulfill({ response, body: JSON.stringify(json) });
    }
    return route.continue();
  });

  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="rapid-card"]');
  await card.locator('[data-preset="desktop"]').click();
  await firstWriteSeen;

  // Click Tablet then Mobile rapidly while the Desktop save is still in flight.
  await card.locator('[data-preset="tablet"]').click();
  await card.locator('[data-preset="mobile"]').click();
  assert.equal(await card.getAttribute("data-w"), "390");
  assert.equal(await card.getAttribute("data-h"), "844");

  // Release the delayed Desktop save and wait for the follow-up Mobile write to settle.
  releaseFirstWrite();
  await page.waitForFunction(() => document.querySelector("[role=status]").textContent === "Connected");
  await page.waitForFunction(() => document.querySelector('article[data-id="rapid-card"]')?.dataset.w === "390");

  assert.equal(writeLog.length, 2, `expected Desktop + coalesced Mobile writes, got ${writeLog.length}`);
  assert.equal(writeLog[0].request.version, null);
  assert.equal(writeLog[0].request.w, 1280);
  assert.equal(writeLog[0].request.h, 800);
  assert.equal(writeLog[0].response.conflict, false);
  const firstAckVersion = writeLog[0].response.card.version;
  assert.ok(firstAckVersion !== null && firstAckVersion !== undefined, "expected acknowledged version after first save");

  assert.equal(writeLog[1].request.version, firstAckVersion);
  assert.equal(writeLog[1].request.w, 390);
  assert.equal(writeLog[1].request.h, 844);
  assert.equal(writeLog[1].response.conflict, false);
  assert.notEqual(writeLog[1].response.card.version, firstAckVersion);

  assert.equal(await page.locator("[role=status]").textContent(), "Connected");
  assert.equal(await card.getAttribute("data-w"), "390");
  assert.equal(await card.getAttribute("data-h"), "844");

  // Reload to confirm persisted Mobile dimensions on the server.
  await page.unroute("**/board");
  await page.reload();
  await page.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("data-w"), "390");
  assert.equal(await card.getAttribute("data-h"), "844");
});

test("explicit viewport heights size the preview iframe to exact advertised height while legacy cards remain 480x408", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "legacy-card",
      designId: "design-legacy",
      label: "Legacy Card",
      by: "Mira",
      page: "Legacy",
      route: "/legacy",
    },
    {
      placementId: "mobile-card",
      designId: "design-mobile",
      label: "Mobile Screen",
      by: "Mira",
      page: "Mobile",
      route: "/mobile",
      w: 390,
      h: 844,
    },
  ];
  const previews = {
    "design-legacy": responsivePreviewHtml("Legacy Card"),
    "design-mobile": responsivePreviewHtml("Mobile Screen"),
  };
  const host = await startBoardServer(db, members, { items, previews, boardId: "exact-height-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const legacyCard = page.locator('article[data-id="legacy-card"]');
  const mobileCard = page.locator('article[data-id="mobile-card"]');
  await page.waitForFunction(() => document.querySelectorAll("article iframe").length === 2);

  // Legacy card without explicit w/h keeps its exact 480x408 outer box.
  const legacyMetrics = await legacyCard.evaluate(el => ({
    width: el.offsetWidth,
    height: el.offsetHeight,
    viewportSized: el.classList.contains("viewport-sized"),
  }));
  assert.deepEqual(legacyMetrics, { width: 480, height: 408, viewportSized: false });

  // Mobile (390x844) gives the preview iframe the exact advertised 390x844 viewport.
  const mobileMetrics = await mobileCard.evaluate(el => {
    const slot = el.querySelector(".preview-slot");
    const iframe = el.querySelector("iframe");
    const plane = document.querySelector(".plane");
    const matrix = new DOMMatrixReadOnly(getComputedStyle(plane).transform);
    const rect = iframe.getBoundingClientRect();
    return {
      articleWidth: el.offsetWidth,
      articleHeight: el.offsetHeight,
      slotWidth: slot.offsetWidth,
      slotHeight: slot.offsetHeight,
      iframeScaledHeight: rect.height / matrix.a,
      iframeScaledWidth: rect.width / matrix.a,
      viewportSized: el.classList.contains("viewport-sized"),
    };
  });
  assert.equal(mobileMetrics.viewportSized, true);
  assert.equal(mobileMetrics.articleWidth, 390);
  assert.equal(mobileMetrics.slotWidth, 390);
  assert.equal(mobileMetrics.slotHeight, 844);
  assert.ok(mobileMetrics.articleHeight > 844, `expected outer article height > 844, got ${mobileMetrics.articleHeight}`);
  assert.ok(Math.abs(mobileMetrics.iframeScaledHeight - 844) < 1,
    `expected iframe bounding height / scale == 844, got ${mobileMetrics.iframeScaledHeight}`);
  assert.ok(Math.abs(mobileMetrics.iframeScaledWidth - 390) < 1,
    `expected iframe bounding width / scale == 390, got ${mobileMetrics.iframeScaledWidth}`);

  const mobileFrame = await (await mobileCard.locator("iframe").elementHandle()).contentFrame();
  const innerDims = await mobileFrame.evaluate(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
  assert.deepEqual(innerDims, { innerWidth: 390, innerHeight: 844 });

  // Clicking Fit all fits the full outer Mobile card (including chrome/footer) inside main.
  await page.locator('[data-action="fit"]').click();
  const fitCheck = await page.evaluate(() => {
    const mainRect = document.querySelector("main").getBoundingClientRect();
    const cardRect = document.querySelector('article[data-id="mobile-card"]').getBoundingClientRect();
    return {
      topOk: cardRect.top >= mainRect.top - 1,
      bottomOk: cardRect.bottom <= mainRect.bottom + 1,
      leftOk: cardRect.left >= mainRect.left - 1,
      rightOk: cardRect.right <= mainRect.right + 1,
    };
  });
  assert.deepEqual(fitCheck, { topOk: true, bottomOk: true, leftOk: true, rightOk: true });

  // Clicking Mobile preset on the legacy card switches its iframe to exact 390x844.
  await legacyCard.locator('[data-preset="mobile"]').click();
  await page.waitForFunction(() => document.querySelector('article[data-id="legacy-card"]')?.dataset.h === "844");
  const promotedFrame = await (await legacyCard.locator("iframe").elementHandle()).contentFrame();
  const promotedInner = await promotedFrame.evaluate(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
  assert.deepEqual(promotedInner, { innerWidth: 390, innerHeight: 844 });
});

test("add and duplicate with supplied w/h and omitted x/y persist dimensions at default slot coordinates across reopen", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const origin = "http://127.0.0.1:4321";
  const initialItems = [
    { placementId: "home-1", designId: "d-home", label: "Home", by: "Mira", page: "Home", route: "/" },
  ];
  const previews = {
    "d-home": responsivePreviewHtml("Home"),
    "d-mobile": responsivePreviewHtml("Mobile"),
    "d-plain": responsivePreviewHtml("Plain"),
  };
  const makeHost = () => boardHost({
    origin,
    db,
    storeId: "demo",
    boardId: "omit-xy-dims",
    title: "Omit XY Dimensions",
    items: initialItems,
    previews,
    member: () => mira(),
  });
  const postBoard = (handle, body) => handle(new Request(origin + "/board", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));

  const handle = makeHost();
  const initialRes = await postBoard(handle, { includePreviews: false });
  assert.equal(initialRes.status, 200);
  const initialState = await initialRes.json();

  // handle.add with w/h supplied and x/y omitted -> slot 1 default coords (520, 0) + 390x844.
  const addedState = await handle.add(new Request(origin + "/board"), {
    boardVersion: initialState.boardVersion,
    item: { placementId: "mobile-added", designId: "d-mobile", label: "Added Mobile", by: "Mira" },
    w: 390,
    h: 844,
  });
  assert.equal(addedState.conflict, false);
  const addedNow = addedState.cards.find(c => c.id === "mobile-added");
  assert.equal(addedNow.x, 520);
  assert.equal(addedNow.y, 0);
  assert.equal(addedNow.w, 390);
  assert.equal(addedNow.h, 844);
  assert.notEqual(addedNow.version, null);

  // HTTP duplicate with w/h supplied and x/y omitted -> slot 2 default coords (1040, 0) + 390x844.
  const dupRes = await postBoard(handle, {
    includePreviews: false,
    change: {
      op: "duplicate",
      boardVersion: addedState.boardVersion,
      sourceId: "home-1",
      placementId: "mobile-dup",
      label: "Dup Mobile",
      w: 390,
      h: 844,
    },
  });
  assert.equal(dupRes.status, 200);
  const dupState = await dupRes.json();
  assert.equal(dupState.conflict, false);
  const dupNow = dupState.cards.find(c => c.id === "mobile-dup");
  assert.equal(dupNow.x, 1040);
  assert.equal(dupNow.y, 0);
  assert.equal(dupNow.w, 390);
  assert.equal(dupNow.h, 844);
  assert.notEqual(dupNow.version, null);

  // handle.add with both coordinates AND dimensions omitted preserves legacy unpersisted default position.
  const plainState = await handle.add(new Request(origin + "/board"), {
    boardVersion: dupState.boardVersion,
    item: { placementId: "plain-added", designId: "d-plain", label: "Plain Added", by: "Mira" },
  });
  assert.equal(plainState.conflict, false);

  // Reopen a fresh board instance against the same DB and verify dimensions + default coords survive.
  const reopenedHost = makeHost();
  const reopenRes = await postBoard(reopenedHost, { includePreviews: false });
  assert.equal(reopenRes.status, 200);
  const reopened = await reopenRes.json();
  const reopenedAdded = reopened.cards.find(c => c.id === "mobile-added");
  const reopenedDup = reopened.cards.find(c => c.id === "mobile-dup");
  const reopenedPlain = reopened.cards.find(c => c.id === "plain-added");

  assert.equal(reopenedAdded.x, 520);
  assert.equal(reopenedAdded.y, 0);
  assert.equal(reopenedAdded.w, 390);
  assert.equal(reopenedAdded.h, 844);
  assert.notEqual(reopenedAdded.version, null);

  assert.equal(reopenedDup.x, 1040);
  assert.equal(reopenedDup.y, 0);
  assert.equal(reopenedDup.w, 390);
  assert.equal(reopenedDup.h, 844);
  assert.notEqual(reopenedDup.version, null);

  assert.equal(reopenedPlain.x, 0);
  assert.equal(reopenedPlain.y, 448);
  assert.equal(reopenedPlain.version, null);
  assert.equal("w" in reopenedPlain, false);
  assert.equal("h" in reopenedPlain, false);
});

test("WebSocket resize conflict on a legacy placement without w/h restores omitted default dimensions", async t => {
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const previewDoc = responsivePreviewHtml("Legacy WS Card");
  const server = createServer((req, res) => {
    if (req.url === "/ws-test") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}${css}</style><div id="root"></div>
        <script type="module">${script}
        mountBoard(
          document.querySelector("#root"),
          connectBoard("/board", { transport: "websocket", wsUrl: "ws://127.0.0.1/ws", metadataRefreshIntervalMs: 0 }),
          undefined,
          { title: "WS Conflict Regression" },
        );</script>`);
    }
    if (req.url === "/board" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        boardId: "ws-legacy-conflict",
        writerGeneration: 1,
        cards: [{
          id: "legacy-ws",
          label: "Legacy Card",
          by: "Mira",
          x: 0,
          y: 0,
          version: 1,
          preview: previewDoc,
        }],
        people: ["Mira"],
        conflict: false,
      }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(6000);

  await page.addInitScript(() => {
    const sentFrames = [];
    window.__sentWsFrames = sentFrames;
    let conflictVersion = 1;
    class MockWebSocket extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 0;
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event("open"));
          this.dispatchEvent(new MessageEvent("message", {
            data: JSON.stringify({
              type: "snapshot",
              boardId: "ws-legacy-conflict",
              writerGeneration: 1,
              seq: 1,
              role: "editor",
              people: ["Mira"],
              cards: [{
                id: "legacy-ws",
                label: "Legacy Card",
                by: "Mira",
                x: 0,
                y: 0,
                version: 1,
              }],
            }),
          }));
        }, 10);
      }
      send(raw) {
        if (raw === "ping") return;
        const msg = JSON.parse(raw);
        sentFrames.push(msg);
        if (msg.type === "move") {
          conflictVersion += 1;
          // Reply with an authoritative conflict card that omits w/h.
          setTimeout(() => {
            this.dispatchEvent(new MessageEvent("message", {
              data: JSON.stringify({
                type: "ack",
                clientOpId: msg.clientOpId,
                conflict: true,
                seq: conflictVersion,
                card: {
                  id: "legacy-ws",
                  x: 140 + (conflictVersion - 2) * 20,
                  y: 75,
                  version: conflictVersion,
                },
              }),
            }));
          }, 20);
        }
      }
      close() {
        this.readyState = 3;
      }
    }
    window.WebSocket = MockWebSocket;
  });

  await page.goto(origin + "/ws-test");
  await page.getByText("Saved to project", { exact: true }).waitFor();

  const card = page.locator('article[data-id="legacy-ws"]');
  const badge = card.locator("[data-viewport-badge]");
  assert.equal(await card.getAttribute("data-w"), "480");
  assert.equal(await card.getAttribute("data-h"), "408");

  // 1. Clicking Desktop preset hits WS conflict with authoritative card omitting w/h -> reverts to 480x408.
  await card.locator('[data-preset="desktop"]').click();
  await page.getByText("Moved elsewhere · synced", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("data-w"), "480");
  assert.equal(await card.getAttribute("data-h"), "408");
  assert.equal(await card.getAttribute("data-x"), "140");
  assert.equal(await card.getAttribute("data-y"), "75");
  assert.equal(await badge.textContent(), "480×408 · Mobile");
  assert.equal(await card.locator('[data-preset="desktop"]').getAttribute("aria-pressed"), "false");
  const afterPresetConflict = await card.evaluate(el => ({
    width: el.offsetWidth,
    height: el.offsetHeight,
    viewportSized: el.classList.contains("viewport-sized"),
    slotHeight: el.querySelector(".preview-slot").style.height,
  }));
  assert.deepEqual(afterPresetConflict, { width: 480, height: 408, viewportSized: false, slotHeight: "" });

  // 2. Dragging SE resize handle on the same legacy card and hitting WS conflict also reverts cleanly to 480x408.
  const seBox = await card.locator('[data-resize="se"]').boundingBox();
  await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(seBox.x + seBox.width / 2 + 120, seBox.y + seBox.height / 2 + 120, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('article[data-id="legacy-ws"]')?.dataset.x === "160");
  assert.equal(await card.getAttribute("data-w"), "480");
  assert.equal(await card.getAttribute("data-h"), "408");
  assert.equal(await badge.textContent(), "480×408 · Mobile");
});

test("second finger landing on a resize handle triggers pinch takeover instead of resizing", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "pinch-home",
      designId: "design-pinch-home",
      label: "Pinch Storefront",
      by: "Mira",
      page: "Home",
      route: "/",
      w: 390,
      h: 640,
    },
  ];
  const previews = { "design-pinch-home": responsivePreviewHtml("Pinch Storefront") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "pinch-vs-resize-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);

  let writeCount = 0;
  page.on("request", req => {
    if (req.url() === host.origin + "/board" && req.postDataJSON()?.change) writeCount++;
  });

  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="pinch-home"]');
  const seHandle = card.locator('[data-resize="se"]');
  const mainBox = await page.locator("main").boundingBox();
  const seBox = await seHandle.boundingBox();
  assert.ok(mainBox && seBox, "expected main and SE resize handle bounding boxes");

  const startZoom = parseInt(await page.locator("output").textContent(), 10);
  const wBefore = await card.getAttribute("data-w");
  const hBefore = await card.getAttribute("data-h");
  const f1X = Math.round(mainBox.x + 20);
  const f1Y = Math.round(mainBox.y + 20);
  const f2X = Math.round(seBox.x + seBox.width / 2);
  const f2Y = Math.round(seBox.y + seBox.height / 2);
  const hitTarget = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.dataset?.resize ?? null, [f2X, f2Y]);
  assert.equal(hitTarget, "se", "expected second finger coordinates to land directly on [data-resize='se']");

  const cdp = await context.newCDPSession(page);
  // Finger 1 touches empty canvas background.
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ id: 1, x: f1X, y: f1Y }],
  });
  // Finger 2 lands directly on the card's SE resize handle.
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { id: 1, x: f1X, y: f1Y },
      { id: 2, x: f2X, y: f2Y },
    ],
  });
  // Move both fingers apart to pinch-zoom the board.
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [
      { id: 1, x: Math.max(4, f1X - 10), y: Math.max(mainBox.y + 4, f1Y - 10) },
      { id: 2, x: Math.min(386, f2X + 35), y: Math.min(840, f2Y + 45) },
    ],
  });
  const resizingDuringPinch = await page.evaluate(() => ({
    rootResizing: document.querySelector(".board").classList.contains("resizing"),
    cardResizing: document.querySelector('article[data-id="pinch-home"]').classList.contains("resizing-card"),
  }));
  assert.deepEqual(resizingDuringPinch, { rootResizing: false, cardResizing: false });

  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForFunction(prev => parseInt(document.querySelector("output").textContent, 10) !== prev, startZoom);

  const endZoom = parseInt(await page.locator("output").textContent(), 10);
  assert.ok(endZoom > startZoom, `expected pinch zoom to increase zoom from ${startZoom}%, got ${endZoom}%`);
  assert.equal(await card.getAttribute("data-w"), wBefore);
  assert.equal(await card.getAttribute("data-h"), hBefore);
  await page.waitForTimeout(120);
  assert.equal(writeCount, 0, `expected zero resize writes during pinch takeover, got ${writeCount}`);
});

test("consecutive handle resizes while the first save is delayed serialize against acknowledged versions without CAS conflicts", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "rapid-resize-card",
      designId: "design-rapid-resize",
      label: "Rapid Resize Screen",
      by: "Mira",
      page: "Home",
      route: "/",
      w: 768,
      h: 700,
    },
  ];
  const previews = { "design-rapid-resize": responsivePreviewHtml("Rapid Resize Screen") };
  const host = await startBoardServer(db, members, {
    items,
    previews,
    boardId: "rapid-resize-e2e",
  });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const writes = [];
  await page.route("**/board", route => {
    if (!route.request().postDataJSON()?.change) return route.continue();
    writes.push(route);
  });
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="rapid-resize-card"]');
  const handle = card.locator('[data-resize="se"]');
  async function resizeBy(dx, dy) {
    await handle.hover();
    const box = await handle.boundingBox();
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 4 });
  }
  function waitForWrite(count) {
    return t.waitFor(() => assert.equal(writes.length, count), { timeout: 6000 });
  }
  async function acknowledge(index, expectedVersion) {
    const route = writes[index];
    const { change } = route.request().postDataJSON();
    assert.equal(change.version, expectedVersion);
    const response = await route.fetch({ timeout: 6000 });
    const state = await response.json();
    assert.equal(state.conflict, false);
    const ack = state.cards.find(c => c.id === change.id);
    assert.notEqual(ack.version, expectedVersion);
    assert.equal(ack.w, change.w);
    assert.equal(ack.h, change.h);
    await route.fulfill({ response });
    return ack.version;
  }
  // Polling resumes only once the board has processed the outstanding write.
  const waitForIdle = () => page.waitForRequest(request =>
    request.url() === host.origin + "/board" && !request.postDataJSON()?.change);

  // Shrink first so the corner stays above the footer for the next gesture.
  let version = null;
  let target;
  for (const midDrag of [false, true]) {
    const index = writes.length;
    await resizeBy(-120, -90);
    await page.mouse.up();
    await waitForWrite(index + 1);
    await resizeBy(70, 50);
    if (!midDrag) await page.mouse.up();
    assert.equal(writes.length, index + 1);
    version = await acknowledge(index, version);
    if (midDrag) {
      await waitForIdle();
      await page.mouse.up();
    }
    await waitForWrite(index + 2);
    target = await card.evaluate(el => ({ w: Number(el.dataset.w), h: Number(el.dataset.h) }));
    const { change } = writes[index + 1].request().postDataJSON();
    assert.equal(change.w, target.w);
    assert.equal(change.h, target.h);
    version = await acknowledge(index + 1, version);
    await waitForIdle();
    assert.equal(await page.locator("[role=status]").textContent(), "Connected");
  }

  assert.equal(writes.length, 4);
  await page.unroute("**/board");
  await page.reload();
  await page.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("data-w"), String(target.w));
  assert.equal(await card.getAttribute("data-h"), String(target.h));
});

test("Escape exits Scroll mode cleanly after clicking and scrolling inside the strict sandboxed iframe", async t => {
  const { db, user } = await store(t);
  const mira = () => ({ ...user, name: "Mira" });
  const members = new Map([["fixture=mira", mira]]);
  const items = [
    {
      placementId: "focus-scroll-card",
      designId: "design-focus-scroll",
      label: "Scrollable Focus Screen",
      by: "Mira",
      page: "Store",
      route: "/store",
      w: 390,
      h: 640,
    },
  ];
  const previews = { "design-focus-scroll": responsivePreviewHtml("Scrollable Focus Screen") };
  const host = await startBoardServer(db, members, { items, previews, boardId: "scroll-escape-focus-e2e" });
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.origin + "/mira");
  await page.getByText("Connected", { exact: true }).waitFor();

  const card = page.locator('article[data-id="focus-scroll-card"]');
  const interactBtn = card.locator('[data-action="interact"]');
  const pill = page.locator("[data-interact-pill]");
  await page.waitForFunction(() => document.querySelector('article[data-id="focus-scroll-card"] iframe'));

  // Enter Scroll mode and verify strict sandbox="" and tabIndex=-1.
  await interactBtn.click();
  await page.locator('article[data-id="focus-scroll-card"].interacting').waitFor();
  await pill.waitFor({ state: "visible" });
  const iframeMeta = await page.evaluate(() => {
    const f = document.querySelector('article[data-id="focus-scroll-card"] iframe');
    return { sandbox: f.getAttribute("sandbox"), tabIndex: f.tabIndex, inert: f.inert };
  });
  assert.deepEqual(iframeMeta, { sandbox: "", tabIndex: -1, inert: false });

  // Explicitly click inside the sandboxed iframe, then wheel-scroll it.
  const slotBox = await card.locator(".preview-slot").boundingBox();
  assert.ok(slotBox, "expected preview slot bounding box");
  await page.mouse.click(slotBox.x + slotBox.width / 2, slotBox.y + 80);
  await page.mouse.wheel(0, 600);
  const frame = await (await card.locator("iframe").elementHandle()).contentFrame();
  await frame.waitForFunction(() => document.scrollingElement.scrollTop > 100);

  // Press Escape -> must exit Scroll mode cleanly and hide the Done scrolling pill.
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector('article[data-id="focus-scroll-card"]').classList.contains("interacting"));
  assert.equal(await pill.isHidden(), true);
  assert.equal(await page.evaluate(() => {
    const f = document.querySelector('article[data-id="focus-scroll-card"] iframe');
    return f.getAttribute("sandbox") === "" && f.inert === true;
  }), true);

  // Re-enter Scroll mode, click inside the iframe again, confirm focus returns to Done scrolling, and press Escape.
  await interactBtn.click();
  await page.locator('article[data-id="focus-scroll-card"].interacting').waitFor();
  await page.mouse.click(slotBox.x + slotBox.width / 2, slotBox.y + 120);
  await page.waitForFunction(() => document.activeElement?.dataset?.action === "exit-interact");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector('article[data-id="focus-scroll-card"]').classList.contains("interacting"));
  assert.equal(await pill.isHidden(), true);
});
