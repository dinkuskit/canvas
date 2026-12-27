import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { store } from "./helpers/store.js";
import { renderOptions } from "./board/render.js";
import { alternatives, listen } from "./board/http.js";
import { comparison } from "../src/board/session.js";

test("independent placement versions, stale writers, membership and presence expiry", async t => {
  const { db, connect, user, page } = await store(t);
  let time = 0;
  const pair = await alternatives(connect, page);
  const sync = comparison({ db, pair, now: () => time });
  const mira = () => ({ ...user, name: "Mira" });
  const jon = () => ({ ...user, id: "other-editor", name: "Jon" });
  const move = { id: "weekend", version: null, x: 11, y: -5 };
  const results = await Promise.all([sync(mira, move), sync(jon, { ...move, x: 88 })]);
  assert.equal(results.filter(r => r.conflict).length, 1);
  const second = await sync(jon, { ...move, id: "daily" });
  assert.equal(second.conflict, false);
  assert.deepEqual(second.people.sort(), ["Jon", "Mira"]);
  await assert.rejects(sync(() => null, move));
  await assert.rejects(sync(() => ({ ...user, storeId: "elsewhere" }), move));
  await assert.rejects(sync(() => ({ ...user, role: 0 }), move));
  await assert.rejects(sync(mira, { ...move, x: Infinity }));
  await assert.rejects(sync(mira, { ...move, id: "unknown" }));
  time += 5001;
  assert.deepEqual((await sync(mira)).people, ["Mira"]);
});

test("two editors compare pinned alternatives, move, reconnect and unlink", async t => {
  const { db, connect, pages, page, user } = await store(t);
  const pair = await alternatives(connect, page);
  const file = "runs/board-merchant.json";
  await writeFile(file, JSON.stringify(pair, null, 2));
  const archive = async () => JSON.parse(await readFile(file, "utf8"));
  let sync = comparison({ db, pair: await archive() });
  const previews = await renderOptions(await archive());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const mira = () => ({ ...user, name: "Mira" });
  let allowed = true;
  const jon = () => allowed && { ...user, id: "other-editor", name: "Jon" };
  const members = new Map([["fixture=mira", mira], ["fixture=jon", jon]]);
  const host = await listen(db, pair, previews, members);
  t.after(host.close);
  async function device(member, width, height) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 500, hasTouch: width < 500 });
    const tab = await context.newPage();
    tab.setDefaultTimeout(6000);
    await tab.route("**/*", route => new URL(route.request().url()).origin === host.origin ? route.continue() : route.abort());
    const first = tab.waitForResponse(host.origin + "/comparison");
    await tab.goto(host.origin + (member === mira ? "/mira" : "/jon"));
    const response = await first;
    assert.match(response.headers()["cache-control"], /no-store/);
    assert.deepEqual(Object.keys((await response.json()).cards[0]).sort(),
      ["by", "id", "label", "preview", "version", "x", "y"]);
    await tab.getByText("Connected", { exact: true }).waitFor();
    return tab;
  }

  const phone = await device(mira, 390, 844);
  const desktop = await device(jon, 1366, 900);
  for (const tab of [phone, desktop]) {
    await tab.getByText("Mira · Jon").waitFor();
    for (const option of pair.options) {
      const heading = tab.frameLocator(`iframe[title="${option.label}"]`).locator("[data-home-opener] h1");
      assert.equal(await heading.textContent(), option.headline);
    }
  }
  await phone.getByText("Compare", { exact: true }).tap();
  await phone.locator(".board.comparing").waitFor();
  await phone.screenshot({ path: "runs/board-phone.png" });
  await phone.getByText("Arrange").tap();
  await phone.getByText("Compare", { exact: true }).waitFor();
  await desktop.screenshot({ path: "runs/board-desktop.png" });
  // Exercise the toolbar in the original touch context before attaching
  // the low-level input session used only for continuous drag gestures.
  const initialZoom = parseInt(await phone.locator("output").textContent(), 10);
  await phone.getByRole("button", { name: "Zoom in", exact: true }).tap();
  await phone.waitForFunction(start => parseInt(document.querySelector("output").textContent, 10) > start, initialZoom);
  await phone.getByRole("button", { name: "Center" }).tap();
  await phone.waitForFunction(start => parseInt(document.querySelector("output").textContent, 10) === start, initialZoom);
  const session = await phone.context().newCDPSession(phone);
  const touch = (type, x, y) => session.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ x, y }],
  });
  const pinch = (type, distance) => session.send("Input.dispatchTouchEvent", { type,
    touchPoints: distance ? [1, -1].map((sign, i) => ({ id: i + 1, x: 195 + sign * distance, y: 400 })) : [],
  });
  await pinch("touchStart", 40);
  await pinch("touchMove", 75);
  await pinch("touchEnd");
  await phone.waitForFunction(() => parseInt(document.querySelector("output").textContent) > 100);
  await phone.getByText("Center").click();
  await desktop.mouse.move(180, 280);
  await desktop.mouse.wheel(0, -120);
  await desktop.waitForFunction(() => parseInt(document.querySelector("output").textContent) > 100);
  await desktop.getByText("Center").click();
  await touch("touchStart", 100, 345);
  await touch("touchMove", 134, 380);
  await touch("touchEnd");
  await desktop.waitForFunction(() => document.querySelector("article").style.transform !== "translate(0px, 0px)");
  const card = desktop.locator("article").last();
  const rect = await card.boundingBox();
  await desktop.mouse.move(rect.x + 90, rect.y + 120);
  await desktop.mouse.down();
  await desktop.mouse.move(rect.x + 135, rect.y + 50);
  await desktop.mouse.up();
  await phone.waitForFunction(() => document.querySelectorAll("article")[1].style.transform.includes("-70px"));
  let moved = (await sync(mira)).cards;
  assert.ok(moved[0].x > 0 && moved[0].y > 0);
  assert.equal(moved[1].x, 565);
  const before = await phone.locator(".plane").getAttribute("style");
  await touch("touchStart", 300, 160);
  await touch("touchMove", 125, 160);
  await touch("touchEnd");
  await phone.waitForFunction(previous => document.querySelector(".plane").getAttribute("style") !== previous, before);

  await phone.context().setOffline(true);
  await phone.getByText(/Disconnected/).waitFor();
  const newer = await sync(jon, { id: moved[1].id, version: moved[1].version, x: 510, y: -44 });
  assert.equal(newer.conflict, false);
  assert.equal((await sync(mira, moved[1])).conflict, true);
  moved = newer.cards;
  await phone.context().setOffline(false);
  await phone.getByText("Connected", { exact: true }).waitFor();
  await phone.waitForFunction(() => document.querySelectorAll("article")[1]?.style.transform.includes("-44px"));
  assert.deepEqual((await sync(mira)).cards, moved);
  allowed = false;
  await desktop.getByText("Access removed · check project permissions", { exact: true }).waitFor();
  assert.equal(await desktop.locator("article").count(), 0);
  await desktop.context().close();
  await phone.context().close();
  allowed = true;
  sync = comparison({ db, pair: await archive() });
  const laptop = await device(jon, 1366, 900);
  assert.deepEqual((await sync(jon)).cards, moved);
  await laptop.screenshot({ path: "runs/board-reconnected.png" });
  await laptop.getByText("Remove card").first().click();
  await laptop.getByText("Option A").waitFor({ state: "detached" });
  const restored = comparison({ db, pair: await archive() });
  assert.equal((await restored(jon)).cards.length, 1);
  assert.equal((await restored(mira, { ...moved[0], x: 1 })).conflict, true);
  assert.equal((await restored(mira)).cards.length, 1);
  assert.deepEqual(await archive(), pair);
  assert.equal((await pages.findById("pages", page.id)).draftRevisionId, null);
  // Separate human action through Canvas. The fixture is never an editor.
  const review = await connect().review(pair.base, pair.options[1].headline);
  assert.equal((await pages.findById("pages", page.id)).draftRevisionId, null);
  const draft = await connect().save(review);
  assert.equal((await connect().open(draft)).headline, pair.options[1].headline);
  assert.equal((await sync(jon)).current, false);
  assert.equal((await pages.findById("pages", page.id)).liveRevisionId, pair.resource.revision);
  assert.deepEqual(await archive(), pair);
});

test("both remove clicks survive a pending board poll in click order", async t => {
  const { db, connect, page, user } = await store(t);
  const pair = await alternatives(connect, page);
  const previews = await renderOptions(pair);
  const sync = comparison({ db, pair });
  const member = () => ({ ...user, name: "Mira" });
  const changes = [];
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  tab.setDefaultTimeout(5000);
  await tab.route("**/*", route => route.abort());
  await tab.exposeFunction("syncBoard", async change => {
    if (change) changes.push(change);
    const state = await sync(member, change);
    for (const card of state.cards) card.preview = previews[card.id];
    return state;
  });
  await tab.setContent('<div id="root"></div>');
  await tab.addStyleTag({ path: "src/board/view.css" });
  await tab.addScriptTag({ type: "module", content: await readFile("src/board/view.js", "utf8") + `
    let polls = 0;
    mountBoard(document.querySelector("#root"), async change => {
      if (!change && ++polls === 2) await new Promise(resolve => { window.releasePoll = resolve; });
      const state = await syncBoard(change);
      if (polls === 3) window.drained = true;
      return state;
    });
  ` });
  await tab.waitForFunction(() => window.releasePoll);
  const remove = tab.getByRole("button", { name: "Remove card" });
  await remove.nth(0).click();
  await remove.nth(1).click();
  assert.deepEqual(changes, []);
  await tab.evaluate(() => window.releasePoll());
  await tab.waitForFunction(() => window.drained);
  assert.deepEqual(changes, pair.options.map(({ id }) => ({ id, version: null, remove: true })));
  assert.equal(await tab.locator("article").count(), 0);
  assert.deepEqual((await sync(member)).cards, []);
  assert.equal((await connect().open()).draft, false);
});
