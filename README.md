# DinkusKit Canvas

Try a different headline and save a draft in [EmDash](https://github.com/emdash-cms/emdash).
The published page stays the same until you choose to publish.

## Try a wording change in EmDash

The standalone [Canvas plugin](https://github.com/dinkuskit/canvas/tree/main/plugin) adds a panel to the page editor.
It works without a board, Workspace, Pi or a hosted service. You can
[build and load the plugin locally](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#build-and-test) on
EmDash 1.8.0. This plugin is still unreleased.

1. Open a page and choose **Suggest wording** in the **Canvas** panel.
   Start with the page title.
2. Choose **Approve**, then **Review in editor** to see the proposed change.
   You can still cancel without editing the page.
3. Choose **Apply changes** to update the open form. EmDash autosaves it
   as a draft. Only **Publish changes** makes it public.

If the original text has changed, start a fresh proposal.

## Compare designs on a phone

The separate `@dinkuskit/canvas` library gives a trusted host a visual editor
for StoreHero and HomeOpener headlines. [Try the mobile preview](https://dinkuskit.com/docs/developers/canvas)
to compare a change with the original. A host can also connect Workspace
to [reopen the saved revision](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#save-and-reopen-a-comparison-in-workspace)
on a second device.

An [experimental comparison board](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#experimental-comparison-board)
lets collaborators explore alternatives. To share from the plugin, you can
[host the board on Cloudflare](https://github.com/dinkuskit/canvas/blob/main/worker/README.md) and connect it in Canvas
settings. Sharing is off by default.

## Run the proof

[Set up the test fixtures and run the checks](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#run-the-proof)
or read the [host integration guide](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#host-integration).

[Release guide](https://github.com/dinkuskit/canvas/blob/main/docs/RELEASE.md) · [MIT license](LICENSE)
