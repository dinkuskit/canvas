import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pkg from "../package.json" with { type: "json" };
import { BOARD_VIEW_CSS, BOARD_VIEW_JS } from "../worker/src/board-assets.js";

test("npm packs all public entries and only their runtime files", () => {
  // Inspect npm’s actual file selection without writing into the checkout.
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    encoding: "utf8",
  }));
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  assert.equal(pkg.publishConfig.access, "public");
  assert.notEqual(pkg.private, true);
  const entries = Object.values(pkg.exports);
  const expected = [
    "package.json", "LICENSE", "README.md",
    ...entries.map(path => path.slice(2)),
    "src/draft-commit.js", "src/hero.js", "src/board/project.js", "src/board/session.js",
  ];
  assert.deepEqual(pack.files.map(file => file.path).sort(), expected.sort());
});

test("worker/src/board-assets.js matches src/board/view.{js,css} byte-for-byte", async () => {
  const [viewJs, viewCss] = await Promise.all([
    readFile(new URL("../src/board/view.js", import.meta.url), "utf8"),
    readFile(new URL("../src/board/view.css", import.meta.url), "utf8"),
  ]);
  assert.equal(BOARD_VIEW_JS, viewJs);
  assert.equal(BOARD_VIEW_CSS, viewCss);
});
