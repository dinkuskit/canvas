# Native hero selection

Use the [README checks](../../README.md#run-the-proof) and `actionlint`. The
local run used Node 24.22.0, EmDash 1.8.0 and the pinned template-store
HomeOpener. All 39 tests passed. Workflow validation passed. TLC explored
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
