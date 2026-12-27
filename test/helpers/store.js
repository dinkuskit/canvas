import { readFile } from "node:fs/promises";
import { Kysely } from "kysely";
import { ContentRepository, applySeed } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Role } from "@emdash-cms/auth";
import { canvas } from "../../src/index.js";

export async function store(t, db = new Kysely({ dialect: createDialect({ url: ":memory:" }) }), { seed = "template", setup } = {}) {
  t.after(() => db.destroy());
  await runMigrations(db);
  const { version, collections, blockTypes, content } = JSON.parse(
    await readFile(`runs/${seed}/starter/seed/seed.json`, "utf8"));
  const home = content.pages.find(p => p.slug === "home");
  setup?.(home);
  await applySeed(db, {
    version, collections: collections.filter(c => c.slug === "pages"),
    blockTypes, content: { pages: [home] },
  }, { includeContent: true });
  const pages = new ContentRepository(db);
  const page = await pages.findBySlug("pages", "home");
  const user = { id: "merchant", storeId: "demo", role: Role.EDITOR };
  await db.insertInto("users").values(["merchant", "other-editor"].map(id => ({
    id, email: id + "@example.test", role: user.role, email_verified: 1,
  }))).execute();
  const connect = options => canvas({
    db, storeId: "demo", entryId: page.id, coEditing: false, actor: () => user, ...options,
  });
  return { db, user, connect, pages, page, home };
}
