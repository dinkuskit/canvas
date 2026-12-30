# DinkusKit Canvas

Try a different headline and save a draft in [EmDash](https://github.com/emdash-cms/emdash).
The published page stays the same until you choose to publish.

## Choose a starting point

- **EmDash plugin · unreleased.** [Build and load it locally](https://github.com/dinkuskit/canvas/blob/main/docs/guide.md#build-and-test)
  from the [plugin directory](https://github.com/dinkuskit/canvas/tree/main/plugin)
  to add a Canvas panel to the EmDash 1.8.0 page editor. It connects pages to a
  Visual Board and brings incoming board proposals back for human review in EmDash.
- **Host library · available on npm.** Developers can embed
  [`@dinkuskit/canvas`](https://www.npmjs.com/package/@dinkuskit/canvas)
  in a trusted application for visual comparisons. Installing the library
  alone leaves the EmDash admin unchanged.

## Share a page to the Visual Board and review in EmDash

Native EmDash handles direct single-field edits. Use the Canvas plugin to share
a page to your connected Visual Board and review proposals that come back.

1. Set **Board address** in Canvas settings and turn on **Enable plugin MCP tools**
   in EmDash's plugin manager.
2. Open a page, choose **Share to board** in the **Canvas** panel, pick a headline,
   and choose **Share with board**, then **Open board**.
3. When a proposal arrives from the board, choose **Approve**, then **Review in editor**
   to inspect the proposed change. You can still cancel without editing the page.
4. Choose **Apply changes** to update the open form. EmDash autosaves it
   as a draft. Only **Publish changes** makes it public.

If the original text has changed, send a fresh proposal from the board.

## Compare designs on a phone

The library supports StoreHero and HomeOpener headlines.
[Try the mobile Home headline preview](https://dinkuskit.com/docs/developers/canvas)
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

Repository guides follow `main`. For an installed library, use its [matching tag](https://github.com/dinkuskit/canvas/tags).

[Release guide](https://github.com/dinkuskit/canvas/blob/main/docs/RELEASE.md) · [MIT license](LICENSE)
