# DinkusKit Canvas integration guide

[Back to Canvas](../README.md)

Run commands from the repository root unless a step changes directory.

## Run the proof

Use Node from `.nvmrc`. For tests only, use local copies of [template-store](https://github.com/dinkuskit/template-store) and [Workspace](https://github.com/dinkuskit/workspace) containing the pinned commits. Run these commands from Canvas.

```sh
npm ci --ignore-scripts
npx playwright install chromium
mkdir -p runs/template runs/store runs/workspace
git -C ../template-store archive afa24fa6604f7e98beb13bff6bd58246b9a2f301 \
  starter/seed/seed.json starter/src/features/store-shell/blocks/HomeOpener.astro |
  tar -xf - -C runs/template
git -C ../template-store archive 05c8bf544e014290d0f408d2185a5a43bf4526f5 \
  starter/seed/seed.json starter/src/features/store-shell/blocks/StoreHero.astro |
  tar -xf - -C runs/store
git -C ../workspace archive 6578c85dac30dddb0061e804aecd795361c02eb6 package.json src |
  tar -xf - -C runs/workspace
npm test
```

The tests migrate disposable SQLite and local workerd D1 databases with EmDash 1.8.0, apply the starter's pages schema, block types and Home seed, compile the original Astro component and render it with Astro's container. A test-only Playwright bridge connects isolated mobile and desktop Chromium contexts to request-scoped operations. Screenshots go into `runs/`. No shopper traffic, account, model or MCP endpoint is involved.

Run `npm run model` with Java and `TLA2TOOLS_JAR` pointing at the checksum-verified TLC 1.7.4 jar from CI. The bounded model interleaves two editors, revocations, replay after disconnect, a native revision change and up to three saves. It checks authorization, base identity, single consumption, receipt correspondence and unchanged live content. The model assumes atomic persistence. Database tests separately exercise rollback.

## Host integration

1. Construct `canvas({ db, storeId, entryId, actor, coEditing, blockKey })` per authenticated request from `@dinkuskit/canvas`. Resolve the Home page ID in the current store. Supply an EmDash SQLite or D1 database and `actor(db)` that reads current membership and EmDash role for the authenticated session and returns `{ id, storeId, role }`. Keep those bindings server-side. Set `coEditing: false` only when native co-editing is disabled throughout the store. Standalone saves fail closed for missing or enabled co-editing settings and when an EmDash room notifier is installed. An idle room can acquire a writer after a point-in-time check. Use native editing for room-enabled stores. The editor requires both draft read and edit-any permissions. Only published, unscheduled Home pages with a live revision are supported.
2. Expose `open(ref?)`, `review(base, headline)`, `save(review)` and `outcome(id)` through the merchant's authenticated, CSRF-protected editor transport. Bind these operations to the human editor. Keep shared caches, public routes, assistants and MCP grants out of this transport. No publication operation is provided.
3. Select one version-one `store_hero` or `home_opener` in the revision's `layout`. Supply its unique stored `_key` as `blockKey` on each request, including reopen and recovery. Keys may contain 1–128 letters (ASCII), digits, underscores or hyphens. Omitting the key preserves the original host behavior. Only a unique `home_opener` v1 with key `store-home-opener` can open, even alongside other heroes. Every other selection needs an explicit key, including a lone StoreHero. `open()` returns `blockKey`, `blockType` and `blockVersion` with an opaque `base` for this selection. Reopen before changing selections.
4. Render the selected block inside a dedicated `data-canvas` preview. Put `data-canvas-block={value._key}` on one container and `data-canvas-field="headline"` on its headline’s `h1` or `h2`. Leave static fallback markup unmarked. Missing or ambiguous targets fail closed. Import `@dinkuskit/canvas/editor.css` and call `mountEditor(root, port, ref?)` from `@dinkuskit/canvas/editor`. Listen to `design-saved` on the root to persist or share the returned reference through the host. The editor emits it once after a confirmed save or recovered receipt, before trying to reopen the revision. The optional [Workspace](https://github.com/dinkuskit/workspace) picker accepts it directly.

```json
{"v":1,"storeId":"shop","owner":"canvas","kind":"design","id":"homeEntry","revision":"draftRevision"}
```

A Design link identifies this page's visual layout at an exact EmDash revision. Missing or unrelated revisions fail closed. An older revision opens read-only. To recover prior text, preview it against the current base and save a new draft. Removing a Design from a project changes no EmDash content.

## Save boundaries

A review binds the actor, store, entry, block, base, original and proposed text and expires after five minutes. The latest review per editor and page supersedes the previous one. It writes no CMS revision. The explicit save rechecks permission and the exact review, then creates and stages a revision with EmDash's version and revision-pointer checks. The host must resolve current store membership on every request. The database checks that the EmDash account still has the supplied role and is enabled at commit.

The adapter uses the pinned EmDash 1.8 schema. It inserts a revision, conditionally advances the draft pointer, consumes the review and records a receipt in one atomic D1 batch or SQLite transaction. The receipt requires both guarded updates. A missed update triggers a constraint failure inside the batch, rolling back every statement. Recheck these assumptions before upgrading EmDash.

After a lost response, call `outcome(review.id)` before retrying. A later save does not replace that receipt. Reopening requires a retained revision and current access. A disconnect after commit may interrupt cache invalidation and the pruning request. If a save cannot be confirmed, reopen and inspect the current draft.

## Experimental comparison board

The local example in [test/board.test.js](../test/board.test.js) connects two authorized browser contexts. Use **Compare** to see the same block rendered with two alternative headlines, **Arrange** to move cards, and **Center** to return to the first card. Either editor can remove a card without deleting either alternative. Reconnect restores placements and reloads the alternatives.

The host supplies the immutable base layout, pinned Design and headline alternatives from merchant-owned storage. The example writes them to `runs/board-merchant.json` so they remain readable without Canvas or Pi. Canvas stores placements separately. One in-process coordinator polls for changes, rechecks membership and draft access and expires presence after five seconds. This board is separate from an EmDash entry room. The Fetch adapter below needs merchant session resolution and durable storage.

The option attributed to Pi is a labeled fixture. There is no provider call or AI approval in this prototype. A human must separately review and save through the same draft operation. Publishing stays in EmDash.

### Preview an option

Import `mountBoard` from `@dinkuskit/canvas/board` and its styles from `@dinkuskit/canvas/board.css`. Use separate roots for the board and the rendered page.

```js
const editor = await mountEditor(pageRoot, port, ref, onSaved);
const stop = mountBoard(boardRoot, sync, id => editor.previewOption(id));
```

Provide `port.reviewOption(base, id)` through the same authenticated transport. Only the option ID and current base travel from the browser. The host supplies `resolveOption(id)` to `canvas`. On preview and again at save, check the current user's access to this board and option, the intended Design and any required proposal approval. Return an immutable merchant-owned choice or deny access.

```js
{ id, by, label, headline,
  target: { design, base, blockKey, blockType, blockVersion, field: "headline", before } }
```

Use the same stored key in `pair.block` on multi-hero boards. Each choice carries the target above. Keep the previous wrapper around `[data-home-opener]` only when rendering the original `home_opener` v1 with key `store-home-opener`. Its older choices may omit type and version together. Existing Design links and save receipts still point to their exact revisions. Pending reviews created before type, version and field were bound cannot be saved. Reopen the Design and preview again to create a new review.

Canvas compares the target with the current Home revision and shows the author and proposed text. A preview writes no draft. Room-enabled stores can only preview. On standalone stores the human must choose **Save draft**. Keep the review ID privately for recovery. The optional `onSaved(design, reviewId)` runs once after confirmation, before reopening. A failed reopen does not discard the receipt. The host must still check current permissions when linking or opening a Design. A project picker can retry linking via the receipt without invoking save again. Omit these callbacks for manual editing.

## Native editing coverage

The browser fixture exercises native Edit mode on a top-level title before importing Canvas. A nested block headline instead uses a revision-guarded layout update. Tests verify stale writes in both directions. The fixture imports internal toolbar and save modules from the pinned EmDash build. It exercises the installed implementation through a local bridge and supplies synthetic identities.

[Hero selection tests](../test/hero.test.js) stage mixed native blocks in EmDash SQLite and use a minimal marked browser fixture to isolate selection. A second editor stages a new revision while a board participant stops polling. The test checks stale previews, access loss and preserved drafts with co-editing enabled. It uses the EmDash repositories directly and opens no live co-editing socket. [D1 tests](../test/d1.test.js) cover saving just the selected StoreHero in a mixed layout.

### Run the multiplayer board locally

After installing dependencies and extracting the pinned starter files under **Run the proof**, run `node test/board/demo.js`. Open the two printed links in separate browser profiles (a regular and a private window work). Drag a card, pinch with two fingers or roll the wheel over a detail. Drag the background to pan. **Compare** temporarily fits both previews without moving either placement. Close a window, move a card from the other one, then reopen the first link. Ctrl+C ends the disposable store.

This example binds to loopback. Its two synthetic identities share a disposable SQLite database and require no account or provider. Never expose the fixture server publicly. Use the merchant host below for real authorization and durable storage.

### Host a comparison in your own account

1. Choose a unique same-origin path per immutable comparison. In the trusted EmDash host, load the pinned pair and render two self-contained storefront documents keyed by option ID. Use the same saved block key for both. Keep all layout access in that host. Only include the selected hero and approved public styling in the documents. Never place unrelated draft fields or private URLs in them.
2. Mount the Fetch handler below behind the host's session middleware and request size limit. Set `origin` to the configured HTTPS origin. Resolve the session, board membership, option access and current EmDash role on **every** request. Deny with null. Supply a persistent EmDash database. Keep one handler per comparison for shared presence. Never reuse a path or option ID for a different source.
3. Mount the browser component on the same origin. It polls every 650 ms. A failed request clears the previews and queued gestures. Reconnect reads the latest accepted positions. A conflicting move refreshes the card. Moves made while disconnected are not queued.

```js
// Merchant server
import { boardHost } from "@dinkuskit/canvas/board/host";
const handleComparison = boardHost({ origin, db, pair, previews, member: resolveCurrentEditor });
// Route POST for this comparison to handleComparison(request).
```

```js
// Merchant browser bundle
import { connectBoard, mountBoard } from "@dinkuskit/canvas/board";
import "@dinkuskit/canvas/board.css";
const stop = mountBoard(root, connectBoard(comparisonPath));
```

The placement endpoint has no content write or publication operation. Keep the optional preview callback in the authenticated editor. For a separate board origin, the intended bridge grants one selected headline and returns one proposed headline for explicit review. Recheck the key, revision, grant and role in EmDash before review. A scoped grant cannot read the layout or use the editor session endpoint. This example does not implement cross-origin authorization.

For Cloudflare, a guided installer would bind the merchant's existing EmDash identity and D1 database, route each comparison to one coordinator for presence, then verify access and reconnect with two editors. A managed host can supply the same dependencies. Today these are manual integration steps. The tests use local D1 and a loopback server. No installer, distributed presence or deployed Worker is included.

### Save and reopen a comparison in Workspace

Use this optional adapter when the merchant wants a shared project. Start the project with **Add to project** in the Workspace picker. Open the Design to arrange the two options. Each accepted move persists independently. After the preview process exits, reopen that same Design from the project. Both editors see the latest confirmed positions and the original render, even if the Home draft has since changed. An earlier Design stays historical.

```js
import { projectBoard } from "@dinkuskit/canvas/board/host";

// One server handler per project and exact Design, shared by the editors.
const board = projectBoard({ origin, db, projectId, resource, workspace, member });

// In the authenticated picker add action, with server-owned inputs only
await board.save(request, pair, previews);

// On the board's dedicated same-origin POST route, including after restart
return board.handle(request);
```

- Keep the EmDash database on persistent storage outside the preview. Bind `workspace(request)` to the current actor and store. Its `open` must resolve the Design under current permissions. In `member(request, db, projectId, optionIds)`, check the session, current project **edit** permission, access to both options and current EmDash role on every call. Return the editor or null. A visible Workspace link alone conveys no edit permission.
- Use a trusted, CSRF-protected picker action. Resolve the selected project and exact Design server-side. Never accept option records or markup from a browser. Render only the approved keyed hero. Resolve and validate its media in the host, embedding images as data URLs and styles inline. The stored version includes both documents and a checksum. Canvas checks byte integrity on cold open and restricts network loads in the frame. The host remains responsible for verifying the rendered content and media before saving. Keep the whole comparison under 1,000,000 UTF-8 bytes of JSON including identity and metadata.
- Wire the Workspace `mountProjects` port's `add` to the save action and `open` to Workspace. On `resource-open`, mount the normal board with a unique URL for that project and Design revision. Reconstruct the handler from those identities on restart. No original render inputs are needed. Keep the EmDash revision, project and plugin storage together. There is no recovery from deletion or rollback of the database itself.
- Workspace links the Design first. A failure before the comparison is stored can leave a plain Design link. Retry with identical inputs. Canvas checks the stored bytes before confirming. Concurrent different first saves cannot replace each other. Use another project or Design revision for a different pair. Each project starts with its own placements. Unlinking hides the board and preserves the source. Reopening never reattaches a removed link.
- The [browser test](../test/resume.test.js) uses two Chromium contexts, the pinned Workspace picker, the real StoreHero renderer and a new process on the same SQLite file. Its [loopback host](../test/board/project-host.js) is a synthetic example with one Design per project. The [storage tests](../test/board/project-cases.js) run on SQLite and local D1. The bounded [project model](tla/Project.tla) exercises competing saves, lost replies, unlinking and restart under atomic storage operations. Permission checks are per request. The model does not simulate revocation in the middle of a database operation.

## EmDash plugin

[`plugin/`](../plugin) is a separate sandboxed plugin for EmDash 1.8.0. It adds a **Canvas** panel to the editor for `pages` so editors can share page headlines or variants to a connected Visual Board and review incoming board proposals before anything is saved. Direct single-field text edits stay in EmDash's native editor.

1. **Share to board** shares a selected page title or supported version-one block headline (and optional comparison variant) with your connected Visual Board for up to seven days.
2. Proposals sent from the board (`board_propose`) are stored in the plugin's own storage. **Approve** records a decision there. Neither changes the page.
3. **Review in editor** asks EmDash to show its **Review proposed changes** dialog. **Cancel** writes nothing. If the text has changed since the proposal, Canvas refuses.
4. **Apply changes** is the consent to write. It updates the open form and EmDash autosaves that as a draft about two seconds later. There is no further Save step.
5. **Publish changes** in EmDash is the only way to publish. The plugin has no content, publish or network capability.

EmDash's dialog shows the whole `layout` value as JSON, with the one changed line inside it. Title changes are shown as plain text. Turning off or removing the plugin leaves pages, drafts and Edit mode as they were. Pre-existing stored proposals remain readable and actionable across plugin upgrades.

### Optional board

Sharing is off until an administrator sets **Board address** in the plugin settings and turns on **Enable plugin MCP tools** in EmDash's plugin manager. An editor can then share one line for up to seven days. **Open board** passes the site address, plugin ID and share ID, never a token. The board signs the person in through EmDash's OAuth consent page with only the `mcp:tools:<plugin id>` scope, and uses EmDash's MCP endpoint to read that line and send proposals back. It cannot approve, save or publish.

Any of these ends access: **Stop sharing**, turning off the MCP tools, the board revoking its token, or the person losing their EmDash role. A connected board needs its own server, because EmDash's MCP endpoint sends no cross-origin headers. The consent page identifies the board by a client ID, not a name. [`plugin/test/board.js`](../plugin/test/board.js) is a minimal example, not a product.

### Build and test

```sh
cd plugin
npm ci --ignore-scripts
npx playwright install chromium
npm test
```

The test builds a **local bundle** and checks it against the Registry's 128 KiB limit. It then runs the plugin in a disposable EmDash site with a real browser, OAuth consent and the MCP endpoint, including a production build. The plugin is not published, and installing it from the Registry is untested. To try it, build it and add the default export of `plugin/dist/index.mjs` to `sandboxed` in your EmDash config, with `sandboxRunner` set as in [`plugin/test/site/astro.config.mjs`](../plugin/test/site/astro.config.mjs).

## Try the npm package locally

Use Node from `.nvmrc` and run `npm pack` in this checkout. From your EmDash 1.8.0 host project, install the resulting tarball.

```sh
npm install /path/to/dinkuskit-canvas-0.1.1.tgz
```

The npm package includes the editor, board, trusted host adapters and stylesheets. The merchant host supplies authentication, page access and preview rendering. Installing the library does not start a board server or register an EmDash plugin.

See the [isolated install check](../proof/npm-preview/PROOF.md) to verify each public import.
