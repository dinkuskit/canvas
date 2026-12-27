import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { chromium } from "@playwright/test";

test("two editors reopen a saved StoreHero in Workspace after the preview process exits", async t => {
  const file = "runs/project-" + crypto.randomUUID() + ".db";
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function preview(mode) {
    const child = fork("test/board/project-host.js", [file, mode]);
    const exit = once(child, "exit");
    async function stop() {
      if (child.connected) child.send("stop");
      assert.equal((await exit)[0], 0);
    }
    t.after(stop);
    const ready = await Promise.race([once(child, "message"), exit]);
    assert.ok(ready[0]?.origin, "preview failed to start");
    return { ...ready[0], stop };
  }

  async function open(host, name, save = false) {
    const tab = await browser.newPage({ viewport: { width: 1366, height: 880 } });
    tab.setDefaultTimeout(8000);
    await tab.goto(host.origin + "/" + name);
    await tab.getByText("Northline · Spring collection").waitFor();
    if (save) await tab.getByText("Add to project").click();
    const button = tab.getByText("Design · " + host.revision.slice(-8));
    await button.waitFor();
    if (!save && name === "mira") await tab.screenshot({ path: "runs/workspace.png" });
    await button.click();
    await tab.getByText("Saved to project", { exact: true }).waitFor();
    for (const [i, text] of ["Find your trail", "Out here early"].entries()) {
      const frame = tab.frameLocator("iframe").nth(i);
      assert.equal(await frame.locator('[data-canvas-block="starter-store-hero"] h1').textContent(), text);
      const img = frame.getByAltText("Sunrise over the ridge");
      assert.equal(await img.evaluate(async node => { await node.decode(); return node.naturalWidth; }), 400);
    }
    return tab;
  }

  async function move(tab, i, dx, dy) {
    const rect = await tab.locator("article").nth(i).boundingBox();
    await tab.mouse.move(rect.x + 65, rect.y + 120);
    await tab.mouse.down();
    await tab.mouse.move(rect.x + 65 + dx, rect.y + 120 + dy);
    await tab.mouse.up();
  }
  const cards = tab => tab.locator("article").evaluateAll(nodes =>
    nodes.map(n => [n.style.transform, n.querySelector("iframe").srcdoc, n.querySelector("s").textContent]));
  const first = await preview("start");
  const mira = await open(first, "mira", true);
  const jon = await open(first, "jon");
  await mira.getByText("Mira · Jon").waitFor();
  await move(mira, 0, -12, 20);
  await jon.waitForFunction(() => document.querySelector("article").style.transform.includes("-12px"));
  await move(jon, 1, 20, -46);
  await mira.waitForFunction(() => document.querySelectorAll("article")[1].style.transform.includes("-46px"));
  await mira.getByText("Saved to project").waitFor();
  const before = await cards(mira);
  assert.equal(before[0][2], "A field guide to the outdoors");
  await mira.screenshot({ path: "runs/before-restart.png" });
  await Promise.all([mira.close(), jon.close()]);
  await first.stop();

  const second = await preview("resume");
  assert.equal(second.live, first.live);
  assert.equal(second.revision, first.revision);
  assert.notEqual(second.revision, second.live);
  const reopened = await open(second, "mira");
  const other = await open(second, "jon");
  await reopened.getByText("Mira · Jon").waitFor();
  for (const tab of [reopened, other]) assert.deepEqual(await cards(tab), before);
  await reopened.screenshot({ path: "runs/reopened.png" });
});
