import type { Block, BlockResponse, EditorDraftSnapshot } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedPlugin, SandboxedRouteContext } from "emdash/plugin";
import { z } from "zod";
import { cleanText, findText, pageText, replaceText } from "./page-text.js";
import type { Target } from "./page-text.js";

interface Proposal {
  entryId: string;
  target: Target;
  label: string;
  before: string;
  text: string;
  by: string;
  source: "editor" | "board";
  status: "open" | "approved";
  approvedBy?: string;
  createdAt: string;
}

/** A copy of one line that an editor chose to show a connected board. */
interface Share {
  entryId: string;
  target: Target;
  label: string;
  text: string;
  limit: number;
  sharedBy: string;
  createdAt: string;
  expiresAt: string;
}

const SHARE_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_PROPOSALS = 20;
const BOARD_DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker";

// Storage values are typed by the collection's declared shape.
const proposals = (ctx: PluginContext) => ctx.storage.proposals!;
const shares = (ctx: PluginContext) => ctx.storage.shares!;
const byName = (route: SandboxedRouteContext) => route.user?.name?.trim() || "An editor";

async function proposalsFor(ctx: PluginContext, entryId: string) {
  const { items } = await proposals(ctx).query({ where: { entryId }, limit: 100 });
  return (items as Array<{ id: string; data: Proposal }>)
    .sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
}

async function activeShares(ctx: PluginContext, entryId?: string) {
  const { items } = await shares(ctx).query({ ...(entryId && { where: { entryId } }), limit: 100 });
  const live: Array<{ id: string; data: Share }> = [];
  for (const item of items as typeof live) {
    if (Date.parse(item.data.expiresAt) > Date.now()) live.push(item);
    else await shares(ctx).delete(item.id);
  }
  return live;
}

async function propose(ctx: PluginContext, proposal: Omit<Proposal, "status" | "createdAt">) {
  if ((await proposalsFor(ctx, proposal.entryId)).length >= MAX_PROPOSALS) return null;
  const id = crypto.randomUUID();
  await proposals(ctx).put(id, { ...proposal, status: "open", createdAt: new Date().toISOString() });
  return id;
}

/** The merchant's board, or null while it is unset or not a safe address. */
async function boardUrl(ctx: PluginContext): Promise<URL | null> {
  const value = await ctx.settings.get("boardUrl");
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    return (url.protocol === "https:" || local) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** Identifiers only. The board signs the person in through EmDash's own OAuth consent page. */
function boardLink(ctx: PluginContext, board: URL, shareId: string): string {
  const url = new URL(board);
  url.searchParams.set("site", ctx.site.url);
  url.searchParams.set("plugin", ctx.plugin.id);
  url.searchParams.set("share", shareId);
  return url.href;
}

const context = (text: string): Block => ({ type: "context", text });

function proposalBlocks(id: string, proposal: Proposal): Block[] {
  const approved = proposal.status === "approved";
  return [
    { type: "section", text: proposal.text },
    context(`${proposal.label}, from ${proposal.by}${proposal.source === "board" ? " on the board" : ""}. ` +
      (approved ? `Approved by ${proposal.approvedBy}. Review it in the editor to use it.` : `Now: ${proposal.before}`)),
    {
      type: "actions",
      elements: [
        approved
          ? { type: "button", action_id: "place", label: "Review in editor", value: id, style: "primary" }
          : { type: "button", action_id: "approve", label: "Approve", value: id, style: "primary" },
        { type: "button", action_id: "remove", label: approved ? "Remove" : "Decline", value: id },
      ],
    },
  ];
}

type Toast = NonNullable<BlockResponse["toast"]>;

async function panel(ctx: PluginContext, entryId: string, message?: string, type: Toast["type"] = "success"): Promise<BlockResponse> {
  const blocks: Block[] = [];
  for (const { id, data } of await proposalsFor(ctx, entryId)) blocks.push(...proposalBlocks(id, data), { type: "divider" });
  if (!blocks.length) blocks.push(context("Suggest new wording for this page. Nothing changes until you review it in the editor."));
  blocks.push({
    type: "actions",
    elements: [{ type: "button", action_id: "compose", label: "Suggest wording" }],
  });
  const board = await boardUrl(ctx);
  // A share outlives a cleared board address, so it must stay visible to be stopped.
  for (const { id, data } of await activeShares(ctx, entryId)) {
    blocks.push({ type: "divider" }, context(`Shared with your board until ${data.expiresAt.slice(0, 10)}: ${data.text}`), {
      type: "actions",
      elements: [
        ...(board ? [{
          type: "link" as const, label: "Open board", appearance: "primary" as const,
          target: { kind: "external" as const, url: boardLink(ctx, board, id) },
        }] : []),
        { type: "button", action_id: "unshare", label: "Stop sharing", value: id },
      ],
    });
  }
  return { blocks, ...(message && { toast: { message, type } }) };
}

async function composer(ctx: PluginContext, draft: EditorDraftSnapshot): Promise<BlockResponse> {
  const lines = pageText(draft.fields);
  if (!lines.length) return panel(ctx, draft.entryId, "This page has no headline Canvas can suggest changes for.", "info");
  const options = lines.map(line => ({ value: line.id, label: `${line.label}: ${line.text}`.slice(0, 120) }));
  const target = { type: "select" as const, action_id: "target", label: "Text", options, initial_value: options[0]!.value };
  const blocks: Block[] = [{
    type: "form", block_id: "propose",
    fields: [target, { type: "text_input", action_id: "text", label: "New wording" }],
    submit: { action_id: "propose", label: "Add proposal" },
  }];
  if (await boardUrl(ctx)) {
    blocks.push({ type: "divider" }, context("Or show the current text to people on your connected board. They see this line only and can send proposals back."), {
      type: "form", block_id: "share", fields: [target],
      submit: { action_id: "share", label: "Share with board" },
    });
  }
  blocks.push({ type: "actions", elements: [{ type: "button", action_id: "back", label: "Back" }] });
  return { blocks };
}

const interactionInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("page_load") }),
  z.object({ type: z.literal("panel_load") }),
  z.object({ type: z.literal("block_action"), action_id: z.string(), value: z.unknown().optional() }),
  z.object({ type: z.literal("form_submit"), action_id: z.string(), values: z.record(z.string(), z.unknown()) }),
]);

async function editorPanel(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const entry = route.ui?.surface === "content-editor-panel" ? route.ui.entry : undefined;
  const parsed = interactionInput.safeParse(route.input);
  if (!entry || !parsed.success) return { blocks: [context("Open Canvas from a saved page.")] };
  const input = parsed.data;
  const again = (message?: string, type?: Toast["type"]) => panel(ctx, entry.id, message, type);
  if (input.type === "page_load" || input.type === "panel_load" || input.action_id === "back") return again();

  // Present only on a button press, after EmDash matched it to the saved revision.
  const { draft } = route.input as { draft?: EditorDraftSnapshot };
  if (draft?.entryId !== entry.id) return again("Reopen the page and try again.", "error");

  if (input.type === "form_submit") {
    const line = pageText(draft.fields).find(candidate => candidate.id === input.values.target);
    if (!line) return again("That text is no longer on the page.", "error");
    const shared = { entryId: entry.id, target: line.target, label: line.label };
    if (input.action_id === "propose") {
      const text = cleanText(input.values.text, line.limit);
      if (!text || text === line.text) {
        return { ...await composer(ctx, draft), toast: { message: `Enter new wording of up to ${line.limit} characters.`, type: "error" } };
      }
      const id = await propose(ctx, { ...shared, before: line.text, text, by: byName(route), source: "editor" });
      return id ? again("Proposal added. The page has not changed.") : again("Decline a proposal before adding another.", "error");
    }
    if (input.action_id === "share" && await boardUrl(ctx)) {
      // One line per page at a time, so the panel always shows everything exposed.
      for (const { id } of await activeShares(ctx, entry.id)) await shares(ctx).delete(id);
      const now = Date.now();
      await shares(ctx).put(crypto.randomUUID(), {
        ...shared, text: line.text, limit: line.limit, sharedBy: byName(route),
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + SHARE_TTL).toISOString(),
      });
      return again("Shared. Open the board to continue.");
    }
    return again();
  }

  if (input.action_id === "compose") return composer(ctx, draft);
  if (typeof input.value !== "string") return again();
  if (input.action_id === "unshare") {
    const share = await shares(ctx).get(input.value) as Share | null;
    if (share?.entryId === entry.id) await shares(ctx).delete(input.value);
    return again("Sharing stopped. The page has not changed.");
  }

  const proposal = await proposals(ctx).get(input.value) as Proposal | null;
  if (proposal?.entryId !== entry.id) return again("That proposal is gone.", "info");
  if (input.action_id === "remove") {
    await proposals(ctx).delete(input.value);
    return again("Proposal removed. The page has not changed.");
  }
  if (input.action_id === "approve") {
    const result = await proposals(ctx).updateIf(input.value, {
      where: { status: "open" }, set: { status: "approved", approvedBy: byName(route) },
    });
    return result.applied ? again("Approved. The page has not changed.") : again();
  }
  if (input.action_id === "place") {
    if (proposal.status !== "approved") return again("Approve the proposal first.", "error");
    const line = findText(draft.fields, proposal.target);
    if (line?.text === proposal.text) {
      await proposals(ctx).delete(input.value);
      return again("The editor already has this wording, so the proposal is done.", "info");
    }
    if (line?.text !== proposal.before) return again("This text changed after the proposal was made. Add a new proposal.", "error");
    return {
      ...await again(),
      patch: {
        type: "editor-draft-patch",
        operations: [{ op: "set", field: proposal.target.field, value: replaceText(draft.fields, proposal.target, proposal.text) }],
      },
    };
  }
  return again();
}

async function overview(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const parsed = interactionInput.safeParse(route.input);
  const input = parsed.success ? parsed.data : undefined;
  let stopped = false;
  if (input?.type === "block_action" && input.action_id === "unshare" && typeof input.value === "string") {
    stopped = await shares(ctx).delete(input.value);
  }
  const blocks: Block[] = [{ type: "header", text: "Canvas" }];
  const { items } = await proposals(ctx).query({ orderBy: { createdAt: "desc" }, limit: 50 });
  for (const { data } of items as Array<{ id: string; data: Proposal }>) {
    blocks.push({
      type: "section", text: `${data.text} (${data.status === "approved" ? "approved" : "waiting for approval"})`,
      accessory: { type: "link", label: "Open page", target: { kind: "content", collection: "pages", id: data.entryId } },
    });
  }
  if (!items.length) blocks.push(context("No proposals. Open a page and choose Canvas in the editor sidebar."));
  const live = await activeShares(ctx);
  blocks.push({ type: "header", text: "Shared with your board" });
  for (const { id, data } of live) {
    blocks.push({
      type: "section", text: `${data.text} (shared by ${data.sharedBy} until ${data.expiresAt.slice(0, 10)})`,
      accessory: { type: "button", action_id: "unshare", label: "Stop sharing", value: id },
    });
  }
  if (!live.length) {
    if (await boardUrl(ctx)) {
      blocks.push(context("Nothing is shared."));
    } else {
      blocks.push(
        context("Canvas works in EmDash without a board. To review shared headlines on a board, deploy the optional Board Worker in 1 click, paste its /open URL in Canvas settings, and turn on Canvas MCP tools."),
        {
          type: "actions",
          elements: [{
            type: "link",
            label: "1-Click Deploy Board to Cloudflare",
            appearance: "primary",
            target: { kind: "external", url: BOARD_DEPLOY_URL },
          }],
        },
      );
    }
  }
  return { blocks, ...(stopped && { toast: { message: "Sharing stopped.", type: "success" } }) };
}

const shareId = z.string().uuid();
const openInput = z.strictObject({ share: shareId });
const proposeInput = z.strictObject({ share: shareId, text: z.string().min(1).max(320) });
const unavailable = { error: "SHARE_UNAVAILABLE" };

async function findShare(ctx: PluginContext, id: string): Promise<Share | null> {
  const share = await shares(ctx).get(id) as Share | null;
  return share && Date.parse(share.expiresAt) > Date.now() ? share : null;
}

async function boardOpen(route: SandboxedRouteContext, ctx: PluginContext) {
  const input = openInput.safeParse(route.input);
  if (!input.success) return { error: "INVALID_INPUT" };
  const share = await findShare(ctx, input.data.share);
  if (!share) return unavailable;
  const replies = (await proposalsFor(ctx, share.entryId))
    .filter(({ data }) => data.source === "board" && data.target.blockKey === share.target.blockKey && data.before === share.text);
  return {
    label: share.label, text: share.text, limit: share.limit, expiresAt: share.expiresAt,
    proposals: replies.map(({ id, data }) => ({ id, text: data.text, by: data.by, status: data.status })),
  };
}

async function boardPropose(route: SandboxedRouteContext, ctx: PluginContext) {
  const input = proposeInput.safeParse(route.input);
  if (!input.success) return { error: "INVALID_INPUT" };
  const share = await findShare(ctx, input.data.share);
  if (!share) return unavailable;
  const text = cleanText(input.data.text, share.limit);
  if (!text || text === share.text) return { error: "INVALID_TEXT" };
  const id = await propose(ctx, {
    entryId: share.entryId, target: share.target, label: share.label, before: share.text,
    text, by: byName(route), source: "board",
  });
  return id ? { id, status: "open" } : { error: "TOO_MANY_PROPOSALS" };
}

const editorOnly = { public: false, permission: "content:edit_any" } as const;

const plugin: SandboxedPlugin = {
  routes: {
    admin: { ...editorOnly, methods: ["POST"], handler: overview },
    "editor/panel": { ...editorOnly, methods: ["POST"], handler: editorPanel },
    "board/open": { ...editorOnly, methods: ["POST"], handler: boardOpen },
    "board/propose": { ...editorOnly, methods: ["POST"], handler: boardPropose },
  },
  // Off until an administrator turns on this plugin's MCP tools. EmDash then
  // requires the mcp:tools:<plugin id> scope, which grants no content access.
  mcp: {
    tools: {
      board_open: {
        description: "Read one headline an editor shared with the board, and the proposals sent for it.",
        route: "board/open",
        input: openInput,
      },
      board_propose: {
        description: "Send alternative wording for a shared headline. An editor must approve and save it in EmDash.",
        route: "board/propose",
        input: proposeInput,
      },
    },
  },
};

export default plugin;
