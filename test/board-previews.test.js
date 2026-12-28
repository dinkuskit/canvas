import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const COUNT = 60;
const preview = n => `<!doctype html><body style="margin:0;background:#fcfbf6"><h1>Design ${n}</h1></body>`;

async function openBoard(browser, { nativeMove = true } = {}) {
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const cards = Array.from({ length: COUNT }, (_, i) => ({
    id: `card-${i + 1}`, designId: `design-${i + 1}`, label: `Night ${i + 1}`, by: "Mira",
    page: `Event ${i + 1}`, route: `/events/${i + 1}`, group: "events",
    x: (i % 3) * 520, y: Math.floor(i / 3) * 448, version: null, preview: preview(i + 1),
  }));
  await page.setContent(`<!doctype html><style>body{margin:0}${css}</style><div id="root"></div>`);
  await page.evaluate(native => {
    if (!native) delete Element.prototype.moveBefore;
    window.jump = id => {
      document.querySelector('[data-action="jump"]').click();
      document.querySelector(`.jump-menu [data-jump="${id}"]`)
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    };
  }, nativeMove);
  await page.addScriptTag({
    type: "module",
    content: `${script}
      const cards = ${JSON.stringify(cards).replaceAll("<", "\\u003c")};
      mountBoard(document.querySelector("#root"), async () => ({ cards: structuredClone(cards), people: ["Mira"] }),
        undefined, { chat: { title: "Notes" } });`,
  });
  await page.getByText("Connected", { exact: true }).waitFor();
  return page;
}

const mountedFrames = page => page.evaluate(() => [...document.querySelectorAll("iframe")].map(frame => ({
  card: frame.closest("article").dataset.id,
  sandbox: frame.getAttribute("sandbox"),
  inert: frame.inert,
  title: frame.title,
  srcdoc: frame.srcdoc,
})));

const expected = n => ({ card: `card-${n}`, sandbox: "", inert: true, title: `Night ${n}`, srcdoc: preview(n) });

async function assertFocused(page, n) {
  await page.waitForFunction(id => {
    const frame = document.querySelector(`article.focused-card[data-id="${id}"] iframe`);
    return frame && getComputedStyle(frame).visibility === "visible";
  }, `card-${n}`);
  const frames = await mountedFrames(page);
  assert.equal(frames.filter(frame => frame.card === `card-${n}`).length, 1);
  // Every mounted frame, focused or neighbouring, carries its own card's design.
  for (const frame of frames) assert.deepEqual(frame, expected(Number(frame.card.slice(5))));
  const content = await (await page.$(`article[data-id="card-${n}"] iframe`)).contentFrame();
  await content.getByText(`Design ${n}`, { exact: true }).waitFor();
}

// Waits until every visible card, and only those, has a loaded preview.
const settled = page => page.waitForFunction(() => {
  const main = document.querySelector("main").getBoundingClientRect();
  return [...document.querySelectorAll("article")].every(card => {
    const box = card.getBoundingClientRect();
    const visible = box.right >= main.left && box.left <= main.right && box.bottom >= main.top && box.top <= main.bottom;
    const frame = card.querySelector("iframe");
    return visible ? frame && getComputedStyle(frame).visibility === "visible" : !frame;
  });
});

const offCenter = page => page.evaluate(() => {
  const main = document.querySelector("main").getBoundingClientRect();
  const card = document.querySelector(".focused-card").getBoundingClientRect();
  return Math.max(
    Math.abs(main.left + main.width / 2 - card.left - card.width / 2),
    Math.abs(main.top + main.height / 2 - card.top - card.height / 2),
  );
});

test("focus switches show correct sandboxed previews, with and without moveBefore", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const nativeMove of [true, false]) {
    const page = await openBoard(browser, { nativeMove });
    assert.equal((await mountedFrames(page)).length, 0);
    for (const n of [1, 31, 60]) {
      await page.evaluate(id => window.jump(id), `card-${n}`);
      await assertFocused(page, n);
      await settled(page);
    }
    // Switch again before earlier documents can finish loading.
    await page.evaluate(() => ["card-7", "card-25", "card-44"].forEach(id => window.jump(id)));
    await assertFocused(page, 44);
    await settled(page);
    // Sustained switching must not accumulate one browsing context per card.
    const peak = await page.evaluate(async count => {
      let most = 0;
      for (let n = 1; n <= count; n++) {
        window.jump(`card-${n}`);
        most = Math.max(most, document.querySelectorAll("iframe").length);
        await new Promise(requestAnimationFrame);
      }
      window.jump("card-44");
      return most;
    }, COUNT);
    assert.ok(peak <= 18, `expected a bounded preview pool, got ${peak} frames`);
    await assertFocused(page, 44);
    await settled(page);
    await assertFocused(page, 44);
    // Leaving straight after a switch must not mount previews in the overview later.
    await page.evaluate(() => {
      window.jump("card-10");
      document.querySelector('[data-action="overview"]').click();
    });
    await page.evaluate(() => new Promise(done => setTimeout(done, 200)));
    assert.equal((await mountedFrames(page)).length, 0);
    await page.close();
  }
});

test("a reused preview stays hidden until its new document loads", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openBoard(browser);
  await page.evaluate(() => window.jump("card-1"));
  await assertFocused(page, 1);
  await settled(page);
  const result = await page.evaluate(() => {
    const before = new Set(document.querySelectorAll("iframe"));
    window.jump("card-40");
    const after = document.querySelector('article[data-id="card-40"] iframe');
    return { reused: before.has(after), visibility: after.style.visibility, supported: "moveBefore" in Element.prototype };
  });
  assert.equal(result.reused, result.supported);
  if (result.reused) assert.equal(result.visibility, "hidden");
  await assertFocused(page, 40);
});

test("focus uses the current board size after window and chat changes", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openBoard(browser);
  await page.evaluate(() => window.jump("card-10"));
  assert.ok(await offCenter(page) < 2);
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.evaluate(() => window.jump("card-20"));
  assert.ok(await offCenter(page) < 2);
  // Toggle and focus in one task, before any resize notification can arrive.
  await page.evaluate(() => {
    document.querySelector('[data-action="chat"]').click();
    document.querySelector('article[data-id="card-30"] [data-action="focus"]').click();
  });
  assert.ok(await offCenter(page) < 2);
});

test("Jump to rows reset, move and filter when the list is reopened", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openBoard(browser);
  const selected = () => page.locator('.jump-menu li[aria-selected="true"]').evaluateAll(rows => rows.map(row => row.dataset.jump));
  await page.keyboard.press("/");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.deepEqual(await selected(), ["card-2"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  assert.deepEqual(await selected(), ["__overview__"]);
  await page.locator(".jump-search").fill("night 33");
  assert.deepEqual(await selected(), ["card-33"]);
  await page.locator(".jump-search").fill("");
  assert.equal(await page.locator(".jump-menu li").count(), COUNT + 1);
  await page.locator(".jump-search").fill("night 33");
  await page.keyboard.press("Enter");
  await assertFocused(page, 33);
});

test("Compare mode refreshes preview iframe, revisionId, and original wording when a shared revision updates", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const script = await readFile("src/board/view.js", "utf8");
  const css = await readFile("src/board/view.css", "utf8");
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  await page.setContent(`<!doctype html><style>body{margin:0}${css}</style><div id="root"></div>`);
  await page.addScriptTag({
    type: "module",
    content: `${script}
      let rev = "rev_1";
      let before = "Autumn Screening";
      let html = '<!doctype html><body><h1>Autumn Film Night</h1><p>Current: Autumn Screening</p></body>';
      window.bumpRevision = () => {
        rev = "rev_2";
        before = "Winter Screening";
        html = '<!doctype html><body><h1>Autumn Film Night</h1><p>Current: Winter Screening</p></body>';
      };
      mountBoard(document.querySelector("#root"), async () => ({
        cards: [
          {
            id: "c1", designId: "d1", pageId: "events", revisionId: rev, group: "events",
            page: "Events", label: "Headline", by: "Mira", original: before,
            x: 0, y: 0, version: null, preview: '<!doctype html><body><h1>' + before + '</h1></body>',
          },
          {
            id: "c2", designId: "d2", pageId: "events", revisionId: rev, group: "events",
            page: "Events", label: "Headline", by: "Mira", original: before,
            x: 520, y: 0, version: null, preview: html,
          },
        ],
        people: ["Mira"],
      }), undefined, { pollIntervalMs: 60 });`,
  });
  await page.getByText("Connected", { exact: true }).waitFor();
  await page.locator('[data-action="compare"]').click();
  await page.locator("#root.comparing").waitFor();
  await page.waitForFunction(() => document.querySelector('article[data-id="c2"] iframe')?.srcdoc.includes("Autumn Screening"));

  await page.evaluate(() => window.bumpRevision());
  await page.waitForFunction(() => {
    const card = document.querySelector('article[data-id="c2"]');
    const frame = card?.querySelector("iframe");
    return document.querySelector("#root")?.classList.contains("comparing") &&
      card?.dataset.revisionId === "rev_2" &&
      card?.querySelector("p s")?.textContent === "Winter Screening" &&
      frame?.srcdoc.includes("Winter Screening");
  });
});
