# DinkusKit Canvas

Select a store's HomeOpener headline on a phone, edit it, compare the preview and save an EmDash draft. Open the saved Design on another device by its exact revision. Publishing stays in the CMS.

This first editor is an embeddable component for a trusted merchant host. It works without Workspace, Pi or MCP. It has no deployment, public write endpoint, Registry installation or model connection.

## Run the proof

Use Node from `.nvmrc`. With a local copy of [template-store](https://github.com/dinkuskit/template-store) at `../template-store` containing the pinned commit, run these commands from Canvas.

```sh
npm ci --ignore-scripts
npx playwright install chromium
mkdir -p runs/template
git -C ../template-store archive afa24fa6604f7e98beb13bff6bd58246b9a2f301 \
  starter/seed/seed.json starter/src/features/store-shell/blocks/HomeOpener.astro |
  tar -xf - -C runs/template
npm test
```

The tests migrate an in-memory SQLite database with EmDash 1.8.0, apply the starter's pages schema, block types and Home seed, compile the original Astro component and render it with Astro's container. A test-only Playwright bridge connects isolated mobile and desktop Chromium contexts to request-scoped operations. Screenshots go into `runs/`. No shopper traffic, account, model or MCP endpoint is involved.

Run `npm run model` with Java and `TLA2TOOLS_JAR` pointing at the checksum-verified TLC 1.7.4 jar from CI. The bounded model interleaves two editors, revocations and three saves, checking that each save has the current base and permission and leaves live content unchanged.

## Host integration

1. Construct `canvas({ db, storeId, entryId, actor })` per authenticated request from `@dinkuskit/canvas`. Resolve the Home page ID in the current store. Supply a transaction-capable EmDash database and `actor(trx)` that reads current membership and EmDash role for the authenticated session and returns `{ id, storeId, role }`. Keep those bindings server-side. The editor requires both draft read and edit-any permissions. Only published, unscheduled Home pages with a live revision and the unique version-one `store-home-opener` block are supported.
2. Expose `open(ref?)`, `review(base, headline)`, `save(review)` and `outcome(id)` through the merchant's authenticated, CSRF-protected editor transport. Bind these operations to the human editor. Keep shared caches, public routes, assistants and MCP grants out of this transport. No publication operation is provided.
3. Render the matching HomeOpener inside a dedicated `data-canvas` preview. Import `@dinkuskit/canvas/editor.css` and call `mountEditor(root, port, ref?)` from `@dinkuskit/canvas/editor`. Listen to `design-saved` on the root to persist or share the returned reference through the host. The optional [Workspace](https://github.com/dinkuskit/workspace) picker accepts it directly.

```json
{"v":1,"storeId":"shop","owner":"canvas","kind":"design","id":"homeEntry","revision":"draftRevision"}
```

The Design identifies this page's visual layout at an exact EmDash revision. Missing or unrelated revisions fail closed. An older revision opens read-only. To recover prior text, preview it against the current base and save a new draft. Removing a Design from a project changes no EmDash content.

## Save boundaries

A review binds the actor, store, entry, block, base, original and proposed text and expires after five minutes. The latest review per editor and page supersedes the previous one. It writes no CMS revision. The explicit save rechecks permission and the exact review, then creates and stages a revision with EmDash's version and revision-pointer checks. The transaction consumes the review and records the latest receipt for that editor and page. After a lost response, check `outcome` before trying anything else. If unconfirmed, reopen and inspect the current draft. EmDash retains the version history under its own retention policy.

The browser bridge is a test fixture. A real store still needs the authenticated host wiring above. Transaction behavior is verified on SQLite only. An assistant proposal or its approval cannot substitute for a verified draft save.
