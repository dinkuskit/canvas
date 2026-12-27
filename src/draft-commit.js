import { sql } from "kysely";
import { monotonicFactory } from "ulidx";
import { invalidateCollectionCache, RevisionRepository } from "emdash";
import { notifyRoom } from "emdash/internal/co-editing/notifications";

const revisionId = monotonicFactory();

// EmDash 1.8's executeAtomicBatchIfSupported isn't exported. Use the same
// adapter contract as restoreDraftRevision, or one SQLite transaction.
async function atomic(db, queries) {
  const { adapter } = db.getExecutor();
  if (typeof adapter.executeAtomicBatch === "function") {
    await adapter.executeAtomicBatch(queries.map(query => query.compile(db)));
  } else {
    await db.transaction().execute(async trx => {
      for (const query of queries) await query.execute(trx);
    });
  }
}

export async function commitDraft(db, { page, data, role, key, row, design }) {
  const { actorId, entryId, id } = row.value.pending;
  const resource = { ...design, revision: revisionId() };
  const consumed = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const review = sql`plugin_id = 'dinkus-canvas' AND collection = 'reviews' AND id = ${key}`;
  // The last scalar subquery returns NULL on either missed CAS. The
  // NOT NULL constraint on _plugin_storage.data then aborts *inside*
  // the batch, before D1 can commit an orphan revision or stale pointer.
  try {
    await atomic(db, [
      sql`INSERT INTO revisions (id, collection, entry_id, data, author_id)
          VALUES (${resource.revision}, 'pages', ${entryId}, ${JSON.stringify(data)}, ${actorId})`,
      sql`UPDATE ec_pages SET draft_revision_id = ${resource.revision}, version = version + 1
          WHERE id = ${entryId} AND slug = 'home' AND status = 'published'
            AND deleted_at IS NULL AND scheduled_at IS NULL
            AND version = ${page.version} AND updated_at = ${page.updatedAt}
            AND live_revision_id = ${page.liveRevisionId}
            AND draft_revision_id IS ${page.draftRevisionId ?? null}
            AND EXISTS (SELECT 1 FROM users WHERE id = ${actorId} AND role = ${role} AND disabled = 0)`,
      sql`UPDATE _plugin_storage SET revision = ${consumed}, updated_at = ${timestamp},
            data = ${JSON.stringify({ receipt: { id, resource } })}
          WHERE ${review} AND revision = ${row.revision} AND data = ${JSON.stringify(row.value)}`,
      sql`INSERT INTO _plugin_storage (plugin_id, collection, id, revision, data)
          VALUES ('dinkus-canvas', 'receipts', ${id}, ${crypto.randomUUID()},
            (SELECT ${JSON.stringify({ key, resource })} FROM ec_pages
             WHERE id = ${entryId} AND draft_revision_id = ${resource.revision}
               AND version = ${page.version + 1}
               AND EXISTS (SELECT 1 FROM _plugin_storage WHERE ${review} AND revision = ${consumed})))`,
    ]);
  } catch (error) {
    if (/NOT NULL constraint failed: _plugin_storage.data/.test(error.message)) {
      throw new Error("Page changed, access revoked or review changed. Reopen the design.", { cause: error });
    }
    throw error;
  }
  invalidateCollectionCache("pages");
  notifyRoom({ collection: "pages", id: entryId });
  await new RevisionRepository(db).queuePruning("pages", entryId, resource.revision);
  return resource;
}
