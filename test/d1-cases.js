import assert from "node:assert/strict";
import { sql } from "kysely";
import { RevisionRepository } from "emdash";

export async function checkRollback({ db, connect, page }) {
  const editor = connect();
  const before = await editor.open();
  const revisions = new RevisionRepository(db);
  const history = () => revisions.findByEntry("pages", page.id);
  const initial = await history();
  const review = await editor.review(before.base, "Winter sale");
  // Exercise actual zero-row writes (including a successful page update
  // followed by a failed review CAS) and a failed final insert.
  for (const trigger of [
    sql`CREATE TRIGGER fault BEFORE UPDATE ON ec_pages BEGIN SELECT RAISE(IGNORE); END`,
    sql`CREATE TRIGGER fault BEFORE UPDATE ON _plugin_storage BEGIN SELECT RAISE(IGNORE); END`,
    sql`CREATE TRIGGER fault BEFORE INSERT ON _plugin_storage BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
  ]) {
    await trigger.execute(db);
    await assert.rejects(editor.save(review), /Page changed|interrupted/);
    await sql`DROP TRIGGER fault`.execute(db);
    assert.deepEqual(await editor.open(), before);
    assert.deepEqual(await history(), initial);
    assert.equal(await editor.outcome(review.id), null);
  }
  // A role from an earlier session lookup cannot outlive account revocation.
  await db.updateTable("users").set({ disabled: 1 }).where("id", "=", "merchant").execute();
  await assert.rejects(editor.save(review), /access revoked/);
  assert.deepEqual(await history(), initial);
  await db.updateTable("users").set({ disabled: 0 }).where("id", "=", "merchant").execute();
  const result = await editor.save(review);
  assert.deepEqual(await editor.outcome(review.id), result);
  assert.equal((await history()).length, initial.length + 1);
}
