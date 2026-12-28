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
  designId?: string;
  createdAt: string;
}

/** One authorized page headline or variant shared on a connected board. */
interface SharedDesign {
  placementId: string;
  designId: string;
  pageId: string;
  pageTitle: string;
  route: string;
  revisionId: string;
  target: Target;
  label: string;
  before: string;
  text: string;
  limit: number;
  by: string;
  createdAt: string;
}

/** A copy of shared headlines or variants that editors chose to show a connected board. */
interface Share {
  v?: 2;
  entryId: string;
  target: Target;
  label: string;
  text: string;
  limit: number;
  sharedBy: string;
  createdAt: string;
  expiresAt: string;
  primaryDesignId?: string;
  designs?: SharedDesign[];
}

const SHARE_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_PROPOSALS = 20;
const MAX_DESIGNS = 60;
const BOARD_DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker";

// Storage values are typed by the collection's declared shape.
const proposals = (ctx: PluginContext) => ctx.storage.proposals!;
const shares = (ctx: PluginContext) => ctx.storage.shares!;
const byName = (route: SandboxedRouteContext) => route.user?.name?.trim() || "An editor";

function targetEquals(a: Target, b: Target): boolean {
  return a.field === b.field && a.blockKey === b.blockKey &&
    a.blockType === b.blockType && a.blockField === b.blockField;
}

function pageTitleOf(fields: Record<string, unknown>, entryId: string): string {
  const title = typeof fields.title === "string" ? fields.title.trim() : "";
  return title ? title.slice(0, 160) : entryId;
}

function routeOf(fields: Record<string, unknown> | undefined): string {
  const rawSlug = typeof fields?.slug === "string" ? fields.slug.trim().replace(/^\/+/, "") : "";
  if (!rawSlug) return "";
  return rawSlug === "home" ? "/" : `/${rawSlug}`;
}

function revisionIdOf(baseRevision: unknown, createdAt: string, used: readonly string[]): string {
  const raw = typeof baseRevision === "string" && baseRevision.trim() ? baseRevision.trim() : `rev_${createdAt}`;
  return used.includes(raw) ? `rev_${raw}` : raw;
}

/** Normalizes both v2 multi-design shares and legacy v1 single-headline shares. */
function designsOf(shareId: string, share: Share): SharedDesign[] {
  if (Array.isArray(share.designs) && share.designs.length) return share.designs;
  const pageId = share.entryId;
  const designId = `dsn_${shareId}`;
  // Legacy v1 Worker state persisted the single card under "shared-headline".
  const placementId = "shared-headline";
  const revisionId = revisionIdOf(`rev_${share.createdAt}`, share.createdAt, [pageId, designId, placementId]);
  return [{
    placementId,
    designId,
    pageId,
    pageTitle: pageId,
    route: "",
    revisionId,
    target: share.target,
    label: share.label,
    before: share.text,
    text: share.text,
    limit: share.limit,
    by: share.sharedBy,
    createdAt: share.createdAt,
  }];
}

function shareRecord(
  designs: SharedDesign[],
  sharedBy: string,
  createdAt: string,
  expiresAt: string,
  primaryDesignId?: string,
): Share {
  const first = designs[0]!;
  return {
    v: 2,
    entryId: first.pageId,
    target: first.target,
    label: first.label,
    text: first.text,
    limit: first.limit,
    sharedBy,
    createdAt,
    expiresAt,
    primaryDesignId: primaryDesignId ?? first.designId,
    designs,
  };
}

async function proposalsFor(ctx: PluginContext, entryId: string) {
  const { items } = await proposals(ctx).query({ where: { entryId }, limit: 100 });
  return (items as Array<{ id: string; data: Proposal }>)
    .sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
}

async function activeShares(ctx: PluginContext) {
  const { items } = await shares(ctx).query({ limit: 100 });
  const live: Array<{ id: string; data: Share }> = [];
  for (const item of items as typeof live) {
    if (Date.parse(item.data.expiresAt) > Date.now()) live.push(item);
    else await shares(ctx).delete(item.id);
  }
  return live.sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
}

async function upsertSharedDesign(
  ctx: PluginContext,
  input: Omit<SharedDesign, "placementId" | "designId" | "revisionId" | "createdAt"> & { baseRevision?: string },
): Promise<{ shareId: string; design: SharedDesign } | { error: "TOO_MANY_DESIGNS" }> {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + SHARE_TTL).toISOString();
  const live = await activeShares(ctx);

  if (live.length) {
    const primary = live[0]!;
    const current = designsOf(primary.id, primary.data).slice();
    const primaryDesignId = primary.data.primaryDesignId ?? current[0]!.designId;
    const matchIndex = current.findIndex(d =>
      d.pageId === input.pageId && targetEquals(d.target, input.target) && d.text === input.text);
    if (matchIndex !== -1) {
      const existing = current[matchIndex]!;
      const updated: SharedDesign = {
        ...existing,
        pageTitle: input.pageTitle,
        route: input.route,
        revisionId: revisionIdOf(input.baseRevision, createdAt, [existing.placementId, existing.designId, input.pageId]),
        label: input.label,
        before: input.before,
        text: input.text,
        limit: input.limit,
        by: input.by,
        createdAt,
      };
      current[matchIndex] = updated;
      await shares(ctx).put(primary.id, shareRecord(current, primary.data.sharedBy, primary.data.createdAt, primary.data.expiresAt, primaryDesignId));
      return { shareId: primary.id, design: updated };
    }
    if (current.length >= MAX_DESIGNS) return { error: "TOO_MANY_DESIGNS" };
    const placementId = `plc_${crypto.randomUUID()}`;
    const designId = `dsn_${crypto.randomUUID()}`;
    const added: SharedDesign = {
      placementId,
      designId,
      pageId: input.pageId,
      pageTitle: input.pageTitle,
      route: input.route,
      revisionId: revisionIdOf(input.baseRevision, createdAt, [placementId, designId, input.pageId]),
      target: input.target,
      label: input.label,
      before: input.before,
      text: input.text,
      limit: input.limit,
      by: input.by,
      createdAt,
    };
    current.push(added);
    await shares(ctx).put(primary.id, shareRecord(current, primary.data.sharedBy, primary.data.createdAt, primary.data.expiresAt, primaryDesignId));
    return { shareId: primary.id, design: added };
  }

  const shareId = crypto.randomUUID();
  // Match the legacy Worker's "shared-headline" card ID so plugin-first upgrades keep saved coordinates.
  const placementId = "shared-headline";
  const designId = `dsn_${crypto.randomUUID()}`;
  const first: SharedDesign = {
    placementId,
    designId,
    pageId: input.pageId,
    pageTitle: input.pageTitle,
    route: input.route,
    revisionId: revisionIdOf(input.baseRevision, createdAt, [placementId, designId, input.pageId]),
    target: input.target,
    label: input.label,
    before: input.before,
    text: input.text,
    limit: input.limit,
    by: input.by,
    createdAt,
  };
  await shares(ctx).put(shareId, shareRecord([first], input.by, createdAt, expiresAt));
  return { shareId, design: first };
}

function parseUnshareValue(value: string): { shareId: string; designId?: string } {
  const sep = value.indexOf(":");
  if (sep === -1) return { shareId: value };
  return { shareId: value.slice(0, sep), designId: value.slice(sep + 1) || undefined };
}

async function removeSharedDesign(ctx: PluginContext, value: string, restrictPageId?: string): Promise<boolean> {
  const { shareId, designId } = parseUnshareValue(value);
  const share = await shares(ctx).get(shareId) as Share | null;
  if (!share) return false;
  const current = designsOf(shareId, share);
  const primaryDesignId = share.primaryDesignId ?? current[0]!.designId;
  if (!designId) {
    if (!restrictPageId) return shares(ctx).delete(shareId);
    const remaining = current.filter(d => d.pageId !== restrictPageId);
    if (remaining.length === current.length) return false;
    if (!remaining.length) return shares(ctx).delete(shareId);
    await shares(ctx).put(shareId, shareRecord(remaining, share.sharedBy, share.createdAt, share.expiresAt, primaryDesignId));
    return true;
  }
  const remaining = current.filter(d => !(d.designId === designId && (!restrictPageId || d.pageId === restrictPageId)));
  if (remaining.length === current.length) return false;
  if (!remaining.length) return shares(ctx).delete(shareId);
  await shares(ctx).put(shareId, shareRecord(remaining, share.sharedBy, share.createdAt, share.expiresAt, primaryDesignId));
  return true;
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
function siteOriginOf(ctx: PluginContext, route?: SandboxedRouteContext): string {
  if (typeof ctx.site?.url === "string" && ctx.site.url.trim()) return ctx.site.url.trim();
  if (typeof route?.request?.url === "string" && route.request.url) {
    try { return new URL(route.request.url).origin; } catch {}
  }
  return "";
}

function boardLink(ctx: PluginContext, board: URL, shareId: string, route?: SandboxedRouteContext): string {
  const url = new URL(board);
  url.searchParams.set("site", siteOriginOf(ctx, route));
  url.searchParams.set("plugin", ctx.plugin.id);
  url.searchParams.set("share", shareId);
  return url.href;
}

const context = (text: string): Block => ({ type: "context", text });

function proposalBlocks(id: string, proposal: Proposal, canShare: boolean): Block[] {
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
        ...(canShare ? [{ type: "button" as const, action_id: "share_proposal", label: "Send to board", value: id }] : []),
        { type: "button", action_id: "remove", label: approved ? "Remove" : "Decline", value: id },
      ],
    },
  ];
}

type Toast = NonNullable<BlockResponse["toast"]>;

async function panel(ctx: PluginContext, entryId: string, route?: SandboxedRouteContext, message?: string, type: Toast["type"] = "success"): Promise<BlockResponse> {
  const board = await boardUrl(ctx);
  const blocks: Block[] = [];
  for (const { id, data } of await proposalsFor(ctx, entryId)) blocks.push(...proposalBlocks(id, data, Boolean(board)), { type: "divider" });
  if (!blocks.length) blocks.push(context("Suggest new wording for this page. Nothing changes until you review it in the editor."));
  blocks.push({
    type: "actions",
    elements: [{ type: "button", action_id: "compose", label: "Suggest wording" }],
  });
  // Shares outlive a cleared board address, so per-page shared designs must stay visible to be stopped.
  for (const { id, data } of await activeShares(ctx)) {
    for (const design of designsOf(id, data)) {
      if (design.pageId !== entryId) continue;
      blocks.push({ type: "divider" }, context(`Shared with your board until ${data.expiresAt.slice(0, 10)}: ${design.text}`), {
        type: "actions",
        elements: [
          ...(board ? [{
            type: "link" as const, label: "Open board", appearance: "primary" as const,
            target: { kind: "external" as const, url: boardLink(ctx, board, id, route) },
          }] : []),
          { type: "button", action_id: "unshare", label: "Stop sharing", value: `${id}:${design.designId}` },
        ],
      });
    }
  }
  return { blocks, ...(message && { toast: { message, type } }) };
}

async function composer(ctx: PluginContext, draft: EditorDraftSnapshot, route?: SandboxedRouteContext): Promise<BlockResponse> {
  const lines = pageText(draft.fields);
  if (!lines.length) return panel(ctx, draft.entryId, route, "This page has no headline Canvas can suggest changes for.", "info");
  const options = lines.map(line => ({ value: line.id, label: `${line.label}: ${line.text}`.slice(0, 120) }));
  const target = { type: "select" as const, action_id: "target", label: "Text", options, initial_value: options[0]!.value };
  const blocks: Block[] = [{
    type: "form", block_id: "propose",
    fields: [target, { type: "text_input", action_id: "text", label: "New wording" }],
    submit: { action_id: "propose", label: "Add proposal" },
  }];
  if (await boardUrl(ctx)) {
    blocks.push({ type: "divider" }, context("Or show this line or an alternative variant on your connected board. Collaborators see only shared designs and can send proposals back."), {
      type: "form", block_id: "share",
      fields: [
        target,
        { type: "text_input", action_id: "variant", label: "Alternative wording (optional)" },
      ],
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
  const again = (message?: string, type?: Toast["type"]) => panel(ctx, entry.id, route, message, type);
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
        return { ...await composer(ctx, draft, route), toast: { message: `Enter new wording of up to ${line.limit} characters.`, type: "error" } };
      }
      const id = await propose(ctx, { ...shared, before: line.text, text, by: byName(route), source: "editor" });
      return id ? again("Proposal added. The page has not changed.") : again("Decline a proposal before adding another.", "error");
    }
    if (input.action_id === "share" && await boardUrl(ctx)) {
      const rawVariant = typeof input.values.variant === "string" ? input.values.variant.trim() : "";
      let text = line.text;
      if (rawVariant) {
        const cleaned = cleanText(rawVariant, line.limit);
        if (!cleaned) {
          return { ...await composer(ctx, draft, route), toast: { message: `Enter alternative wording of up to ${line.limit} characters.`, type: "error" } };
        }
        text = cleaned;
      }
      const result = await upsertSharedDesign(ctx, {
        pageId: entry.id,
        pageTitle: pageTitleOf(draft.fields, entry.id),
        route: routeOf(draft.fields),
        baseRevision: draft.baseRevision,
        target: line.target,
        label: line.label,
        before: line.text,
        text,
        limit: line.limit,
        by: byName(route),
      });
      if ("error" in result) return again(`Board limit (${MAX_DESIGNS} shared designs) reached. Stop sharing a design first.`, "error");
      return again("Shared. Open the board to continue.");
    }
    return again();
  }

  if (input.action_id === "compose") return composer(ctx, draft, route);
  if (typeof input.value !== "string") return again();
  if (input.action_id === "unshare") {
    await removeSharedDesign(ctx, input.value, entry.id);
    return again("Sharing stopped. The page has not changed.");
  }

  const proposal = await proposals(ctx).get(input.value) as Proposal | null;
  if (proposal?.entryId !== entry.id) return again("That proposal is gone.", "info");
  if (input.action_id === "share_proposal" && await boardUrl(ctx)) {
    const line = findText(draft.fields, proposal.target);
    const limit = line?.limit ?? 160;
    const text = cleanText(proposal.text, limit);
    if (!text) return again("Proposal text cannot be shared.", "error");
    const result = await upsertSharedDesign(ctx, {
      pageId: entry.id,
      pageTitle: pageTitleOf(draft.fields, entry.id),
      route: routeOf(draft.fields),
      baseRevision: draft.baseRevision,
      target: proposal.target,
      label: proposal.label,
      before: line?.text ?? proposal.before,
      text,
      limit,
      by: byName(route),
    });
    if ("error" in result) return again(`Board limit (${MAX_DESIGNS} shared designs) reached. Stop sharing a design first.`, "error");
    return again("Sent to board. Open the board to continue.");
  }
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
    stopped = await removeSharedDesign(ctx, input.value);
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
  const board = await boardUrl(ctx);
  blocks.push({ type: "header", text: "Shared with your board" });
  let sharedCount = 0;
  for (const { id, data } of live) {
    for (const design of designsOf(id, data)) {
      sharedCount++;
      blocks.push({
        type: "section",
        text: `${design.pageTitle} (${design.route}) · ${design.text} (shared by ${design.by} until ${data.expiresAt.slice(0, 10)})`,
        accessory: { type: "button", action_id: "unshare", label: "Stop sharing", value: `${id}:${design.designId}` },
      });
    }
    if (board) {
      blocks.push({
        type: "actions",
        elements: [{
          type: "link", label: "Open board", appearance: "primary",
          target: { kind: "external", url: boardLink(ctx, board, id, route) },
        }],
      });
    }
  }
  if (!sharedCount) {
    if (board) {
      blocks.push(context("Nothing is shared."));
    } else {
      blocks.push(
        context("Canvas works in EmDash without a board. To review shared designs across pages on a board, deploy the optional Board Worker in 1 click, paste its /open URL in Canvas settings, and turn on Canvas MCP tools."),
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
const proposeInput = z.strictObject({
  share: shareId,
  text: z.string().min(1).max(320),
  designId: z.string().min(1).max(128).optional(),
  revisionId: z.string().min(1).max(256).optional(),
});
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
  const designs = designsOf(input.data.share, share);
  const primaryDesignId = share.primaryDesignId ?? designs[0]?.designId;
  const primary = designs.find(d => d.designId === primaryDesignId);
  const designIds = new Set(designs.map(d => d.designId));
  const pageIds = [...new Set(designs.map(d => d.pageId))];
  const allProposals: Array<{ id: string; data: Proposal }> = [];
  for (const pageId of pageIds) {
    allProposals.push(...await proposalsFor(ctx, pageId));
  }
  const replies = allProposals
    .filter(({ data }) => {
      if (data.source !== "board") return false;
      if (data.designId) return designIds.has(data.designId);
      return designs.some(d =>
        d.pageId === data.entryId && targetEquals(d.target, data.target) &&
        (data.before === d.before || data.before === d.text));
    })
    .sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));

  return {
    boardId: input.data.share,
    title: "Canvas Board",
    // Keep legacy top-level projection bound strictly to primaryDesignId; never retarget to another design.
    ...(primary && { label: primary.label, text: primary.text, limit: primary.limit }),
    expiresAt: share.expiresAt,
    designs: designs.map(d => ({
      placementId: d.placementId,
      designId: d.designId,
      pageId: d.pageId,
      pageTitle: d.pageTitle,
      route: d.route,
      revisionId: d.revisionId,
      label: d.label,
      before: d.before,
      text: d.text,
      limit: d.limit,
      by: d.by,
      createdAt: d.createdAt,
    })),
    proposals: replies.map(({ id, data }) => ({
      id,
      ...(data.designId && { designId: data.designId }),
      pageId: data.entryId,
      label: data.label,
      text: data.text,
      by: data.by,
      status: data.status,
      createdAt: data.createdAt,
    })),
  };
}

async function boardPropose(route: SandboxedRouteContext, ctx: PluginContext) {
  const input = proposeInput.safeParse(route.input);
  if (!input.success) return { error: "INVALID_INPUT" };
  const share = await findShare(ctx, input.data.share);
  if (!share) return unavailable;
  const designs = designsOf(input.data.share, share);
  const primaryDesignId = share.primaryDesignId ?? designs[0]?.designId;
  const design = input.data.designId
    ? designs.find(d => d.designId === input.data.designId)
    : designs.find(d => d.designId === primaryDesignId);
  if (!design) return { error: "DESIGN_UNAVAILABLE" };
  if (input.data.revisionId !== undefined && input.data.revisionId !== design.revisionId) {
    return { error: "STALE_REVISION", currentRevisionId: design.revisionId };
  }
  const text = cleanText(input.data.text, design.limit);
  if (!text || text === design.before || text === design.text) return { error: "INVALID_TEXT" };
  const id = await propose(ctx, {
    entryId: design.pageId,
    target: design.target,
    label: design.label,
    before: design.before,
    text,
    by: byName(route),
    source: "board",
    designId: design.designId,
  });
  return id ? { id, status: "open", designId: design.designId, pageId: design.pageId } : { error: "TOO_MANY_PROPOSALS" };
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
        description: "Read designs an editor shared with the board, and the proposals sent for them.",
        route: "board/open",
        input: openInput,
      },
      board_propose: {
        description: "Send alternative wording for a shared design. An editor must approve and save it in EmDash.",
        route: "board/propose",
        input: proposeInput,
      },
    },
  },
};

export default plugin;
