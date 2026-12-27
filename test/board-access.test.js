import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { store } from "./helpers/store.js";
import { renderOptions } from "./board/render.js";
import { alternatives, listen } from "./board/http.js";
import { boardHost } from "../src/board/host.js";
import { comparison } from "../src/board/session.js";

test("boardHost reserves 403 for access denial and keeps validation or lookup errors recoverable", async t => {
  const { db, connect, page, user } = await store(t);
  const pair = await alternatives(connect, page);
  const previews = await renderOptions(pair);
  const origin = "https://board.example";
  let mode = "ok";
  const handle = boardHost({
    origin,
    db,
    pair,
    previews,
    member: () => {
      if (mode === "outage") throw new Error("Lookup unavailable");
      if (mode === "denied") return null;
      return { ...user, name: "Mira" };
    },
  });
  const post = change => handle(new Request(origin + "/comparison", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  }));

  assert.equal((await post()).status, 200);
  assert.equal((await post({ id: "weekend", version: null, x: 1000001, y: 0 })).status, 400);
  assert.equal((await post({ id: "missing", version: null, x: 0, y: 0 })).status, 400);
  mode = "outage";
  assert.equal((await post()).status, 503);
  mode = "ok";
  assert.equal((await post()).status, 200);
  mode = "denied";
  assert.equal((await post()).status, 403);
});

test("revoked access stops polling, transient errors recover, and card datasets track coordinates", async t => {
  const { db, connect, page, user } = await store(t);
  const pair = await alternatives(connect, page);
  const previews = await renderOptions(pair);
  const sync = comparison({ db, pair });
  const mira = () => {
    if (miraOutage) {
      miraOutage = false;
      throw new Error("Temporary lookup failure");
    }
    return { ...user, name: "Mira" };
  };
  let miraOutage = false;
  let jonAllowed = true;
  const jon = () => jonAllowed && { ...user, id: "other-editor", name: "Jon" };
  const members = new Map([["fixture=mira", mira], ["fixture=jon", jon]]);
  const host = await listen(db, pair, previews, members);
  t.after(host.close);

  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function openDevice(member, width, height) {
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
    await tab.goto(host.origin + (member === mira ? "/mira" : "/jon"));
    await tab.getByText("Connected", { exact: true }).waitFor();
    return tab;
  }

  const phone = await openDevice(mira, 390, 844);
  const desktop = await openDevice(jon, 1366, 900);
  await phone.getByText("Mira · Jon").waitFor();

  const initialOverflow = await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  assert.equal(initialOverflow, true);

  const initialCards = (await sync(mira)).cards;
  const initialDatasets = await phone.locator("article").evaluateAll(els =>
    els.map(el => ({ x: el.dataset.x, y: el.dataset.y }))
  );
  assert.deepEqual(
    initialDatasets,
    initialCards.map(card => ({ x: String(Math.round(card.x)), y: String(Math.round(card.y)) }))
  );

  // Drag the first card on the 390x844 touch viewport and verify dataset coordinates update.
  const firstBox = await phone.locator("article").first().boundingBox();
  const startX = Math.round(firstBox.x + 80);
  const startY = Math.round(firstBox.y + 120);
  const session = await phone.context().newCDPSession(phone);
  const touch = (type, x, y) => session.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : [{ x, y }],
  });
  await touch("touchStart", startX, startY);
  await touch("touchMove", startX + 34, startY + 35);
  const firstMove = phone.waitForResponse(res =>
    res.url() === host.origin + "/comparison" &&
    res.request().postDataJSON()?.change?.id === initialCards[0].id
  );
  await touch("touchEnd");
  await firstMove;

  const afterDrag = (await sync(mira)).cards[0];
  await phone.waitForFunction(
    ([x, y]) => {
      const el = document.querySelector("article");
      return el?.dataset.x === x && el?.dataset.y === y;
    },
    [String(Math.round(afterDrag.x)), String(Math.round(afterDrag.y))]
  );
  await desktop.waitForFunction(
    ([x, y]) => {
      const el = document.querySelector("article");
      return el?.dataset.x === x && el?.dataset.y === y;
    },
    [String(Math.round(afterDrag.x)), String(Math.round(afterDrag.y))]
  );
  const dragOverflow = await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  assert.equal(dragOverflow, true);

  // Transient member lookup failure goes through boardHost as 503 and recovers on the next poll.
  const transientResponse = phone.waitForResponse(
    res => res.url() === host.origin + "/comparison" && res.status() === 503
  );
  miraOutage = true;
  await transientResponse;
  await phone.getByText("Disconnected · retrying", { exact: true }).waitFor();
  assert.equal(await phone.locator("article").count(), 0);
  await phone.getByText("Connected", { exact: true }).waitFor();
  assert.equal(await phone.locator("article").count(), 2);

  // HTTP 403 mid-session clears cards, renders access-removed message, and stops polling.
  let jonRequestsAfterDeny = 0;
  let countAtStop = 0;
  let denied403Seen = false;
  desktop.on("request", req => {
    if (denied403Seen && req.url() === host.origin + "/comparison") jonRequestsAfterDeny++;
  });
  const firstDenied = desktop.waitForResponse(
    res => res.url() === host.origin + "/comparison" && res.status() === 403
  );
  jonAllowed = false;
  await firstDenied;
  denied403Seen = true;
  await desktop.getByText("Access removed · check project permissions", { exact: true }).waitFor();
  assert.equal(await desktop.locator("article").count(), 0);
  countAtStop = jonRequestsAfterDeny;
  await desktop.waitForTimeout(1500);
  assert.equal(jonRequestsAfterDeny, countAtStop);

  // Surviving peer continues moving cards cleanly after the other editor is revoked.
  const phoneCard = phone.locator("article").first();
  const movedBefore = (await sync(mira)).cards[0];
  const rect = await phoneCard.boundingBox();
  const p2x = Math.round(rect.x + rect.width * 0.5);
  const p2y = Math.round(rect.y + rect.height * 0.5);
  await touch("touchStart", p2x, p2y);
  await touch("touchMove", p2x + 25, p2y - 25);
  const secondMove = phone.waitForResponse(res =>
    res.url() === host.origin + "/comparison" &&
    res.request().postDataJSON()?.change?.id === movedBefore.id
  );
  await touch("touchEnd");
  await secondMove;
  const movedAfter = (await sync(mira)).cards[0];
  assert.notDeepEqual({ x: movedAfter.x, y: movedAfter.y }, { x: movedBefore.x, y: movedBefore.y });
  await phone.waitForFunction(
    ([x, y]) => {
      const el = document.querySelector("article");
      return el?.dataset.x === x && el?.dataset.y === y;
    },
    [String(Math.round(movedAfter.x)), String(Math.round(movedAfter.y))]
  );

  // HTTP 401 also halts polling and renders the access-removed message.
  let denied401Count = 0;
  let force401 = true;
  await phone.route(host.origin + "/comparison", route => {
    if (force401) {
      denied401Count++;
      return route.fulfill({ status: 401, body: "" });
    }
    return route.continue();
  });
  await phone.getByText("Access removed · check project permissions", { exact: true }).waitFor();
  assert.equal(await phone.locator("article").count(), 0);
  const countAt401 = denied401Count;
  await phone.waitForTimeout(1500);
  assert.equal(denied401Count, countAt401);
});
