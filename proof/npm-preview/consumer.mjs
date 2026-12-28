import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { canvas } from "@dinkuskit/canvas";
import { mountEditor } from "@dinkuskit/canvas/editor";
import { connectBoard, mountBoard } from "@dinkuskit/canvas/board";
import { boardHost, projectBoard } from "@dinkuskit/canvas/board/host";

for (const fn of [mountEditor, connectBoard, mountBoard, boardHost, projectBoard]) {
  assert.equal(typeof fn, "function");
}
const editor = canvas({ storeId: "shop", entryId: "home", actor: async () => null });
await assert.rejects(editor.open(), /Access denied/);
const board = new URL(import.meta.resolve("@dinkuskit/canvas/board.css"));
const controls = new URL(import.meta.resolve("@dinkuskit/canvas/editor.css"));
assert.match(await readFile(board, "utf8"), /\.board\s*\{/);
assert.match(await readFile(controls, "utf8"), /\[data-canvas\]/);
console.log("Canvas package passed");
