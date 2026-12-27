// Disposable local example using the same EmDash seed and renderer as the browser test.
import { store } from "../helpers/store.js";
import { alternatives, listen } from "./http.js";
import { renderOptions } from "./render.js";

const cleanup = [];
const { db, connect, page, user } = await store({ after: fn => cleanup.push(fn) });
const pair = await alternatives(connect, page);
const host = await listen(db, pair, await renderOptions(pair), new Map([
  ["fixture=mira", () => ({ ...user, name: "Mira" })],
  ["fixture=jon", () => ({ ...user, id: "other-editor", name: "Jon" })],
]));
console.log("Separate browser profiles required. Open", host.origin + "/mira", "and", host.origin + "/jon");
process.once("SIGINT", async () => {
  host.close();
  for (const end of cleanup) await end();
});
