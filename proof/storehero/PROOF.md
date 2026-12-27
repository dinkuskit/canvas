# Native hero selection

Use the [README checks](../../README.md#run-the-proof) and `actionlint`. The
local run used Node 24.22.0, EmDash 1.8.0 and the pinned template-store
HomeOpener. All 41 tests passed. Workflow validation passed. TLC explored
100,064 distinct states without an invariant violation. The existing model
covers atomic draft saves. The tests cover block selection.

- [Selection and board](../../test/hero.test.js) use synthetic StoreHero and
  HomeOpener values. Mobile Chromium previews one of two identical headlines
  after reordering. The saved draft matches the entire expected page, including
  the untouched sibling, image, links and title. Duplicate keys, unsupported
  versions, ambiguous markup and changed option targets are rejected.
- Two board members open the same draft with co-editing enabled. One stops
  polling while the other stages an EmDash revision with the hero moved and
  edited. On reconnect the board is stale. The first editor cannot overwrite
  the change, removing the card leaves the alternative intact, and revoked
  membership denies access. The live revision remains unchanged.
- [Local D1](../../test/d1.test.js) verifies a review cannot be saved through
  the sibling's key. Saving through the original selection updates only the
  headline and recovers the same Design from its receipt.

The StoreHero browser case uses minimal marked HTML. The two-member case
uses SQLite, real EmDash revision operations and simulated presence expiry.
This run does not cover a deployed renderer, live room sockets, a physical
device, an external model or publication.

## Existing data and host compatibility

The previous default selects `home_opener` v1 with key `store-home-opener`.
The [browser test](../../test/browser.test.js) leaves `blockKey` out of every
request. It puts a second HomeOpener first, previews and saves the original
on a phone, then opens that exact draft on a laptop. The first block and
published page remain unchanged. This failed before the fix because opening
a layout with two supported blocks returned `Design unavailable`.

The [upgrade tests](../../test/hero.test.js) load a mixed layout with saved
Design and option data, both forms of receipt and an unexpired pending review
in the old format. A host can still resolve the old option and recover the
saved revision. The pending review lacks a bound type, version and field.
Attempting to save it leaves the draft untouched. A fresh preview and save
change only the intended headline. Removing or replacing the original block,
duplicating its key or changing its version never selects a different hero.

A separate local upgrade check used the actual `src/index.js` and
`src/draft-commit.js` from [the previous host](https://github.com/dinkuskit/canvas/commit/5c1c94036c1b01f7fb93a5bd3fa77d97015b28f5).
That host saved a draft with two HomeOpeners and a StoreHero and left another
review pending. Loading the same SQLite database in this revision recovered
the original save by review ID, refused the obsolete review and accepted a
fresh review of the earlier option. After the new save, the old receipt still
opened the exact earlier revision read-only. The live pointer stayed unchanged.
