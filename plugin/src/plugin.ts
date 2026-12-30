import type { Block, BlockResponse, EditorDraftSnapshot } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedPlugin, SandboxedRouteContext } from "emdash/plugin";
import { z } from "zod";
import { BridgeBudgetError, type BudgetGate, isBridgeBudgetError, runWithBudget } from "./budget.js";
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
const SHARE_PAGE_LIMIT = 100;
const SHARE_MAX_SCAN_PAGES = 5;
const PANEL_TAIL_RESERVE = 3;
const SHARE_WRITE_RESERVE = 6;
const IN_PROGRESS_CLAIM_TTL_MS = 30_000;
const UNSHARE_MAX_ATTEMPTS = 3;
const CLEANUP_TASK = "canvas-share-cleanup";
const CLEANUP_SCHEDULE = "0 * * * *";
const CLEANUP_CURSOR_KEY = "share_cleanup_cursor";
const ACTIVE_SHARE_KEY = "active_share";
const CRON_SWEEP_CALL_LIMIT = 27;
const CRON_QUERY_PAGE_LIMIT = 12;
const BOARD_DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/canvas/tree/main/worker";

interface ActiveShareLock {
  shareId: string;
  expiresAt: string;
  claimedAt?: string;
  leaseUntil?: string;
  state?: "pending" | "active";
}

function isActiveInProgressClaim(lock: ActiveShareLock, now: number): boolean {
  if (lock.state === "active") return false;
  if (typeof lock.leaseUntil === "string") {
    const leaseUntil = Date.parse(lock.leaseUntil);
    if (Number.isFinite(leaseUntil)) return leaseUntil > now;
  }
  if (typeof lock.claimedAt === "string") {
    const claimedAt = Date.parse(lock.claimedAt);
    if (Number.isFinite(claimedAt)) return now - claimedAt < IN_PROGRESS_CLAIM_TTL_MS;
  }
  return false;
}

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

interface ActiveSharesResult {
  live: Array<{ id: string; data: Share }>;
  truncated: boolean;
}

async function activeShares(
  ctx: PluginContext,
  gate: BudgetGate,
  { reserveTail = 0, maxPages = SHARE_MAX_SCAN_PAGES }: { reserveTail?: number; maxPages?: number } = {},
): Promise<ActiveSharesResult> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const live: Array<{ id: string; data: Share }> = [];
  let cursor: string | undefined;
  let truncated = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (gate.remaining() <= reserveTail) {
      truncated = true;
      break;
    }
    const page = await shares(ctx).query({
      where: { expiresAt: { gt: nowIso } },
      orderBy: { createdAt: "asc" },
      limit: SHARE_PAGE_LIMIT,
      ...(cursor !== undefined && { cursor }),
    });
    for (const item of page.items as Array<{ id: string; data: Share }>) {
      if (Date.parse(item.data.expiresAt) > now) live.push(item);
    }
    if (!page.hasMore) {
      truncated = false;
      break;
    }
    if (!page.cursor || pageIndex + 1 >= maxPages) {
      truncated = true;
      break;
    }
    cursor = page.cursor;
  }

  live.sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
  return { live, truncated };
}

type ShareUpsertInput = Omit<SharedDesign, "placementId" | "designId" | "revisionId" | "createdAt"> & {
  baseRevision?: string;
};
type ShareUpsertResult =
  | { shareId: string; design: SharedDesign }
  | { error: "TOO_MANY_DESIGNS" | "SHARE_SCAN_TRUNCATED" | "SHARE_CONFLICT" };

async function addDesignToShare(
  ctx: PluginContext,
  shareId: string,
  input: ShareUpsertInput,
  now: number,
): Promise<ShareUpsertResult> {
  const row = await shares(ctx).getVersioned(shareId) as { value: Share; revision: string } | null;
  if (!row || Date.parse(row.value.expiresAt) <= now) return { error: "SHARE_CONFLICT" };
  const primary = row.value;
  const createdAt = new Date(now).toISOString();
  const current = designsOf(shareId, primary).slice();
  const primaryDesignId = primary.primaryDesignId ?? current[0]!.designId;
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
    const saved = await shares(ctx).compareAndSet(
      shareId,
      row.revision,
      shareRecord(current, primary.sharedBy, primary.createdAt, primary.expiresAt, primaryDesignId),
    );
    return saved.applied ? { shareId, design: updated } : { error: "SHARE_CONFLICT" };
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
  const saved = await shares(ctx).compareAndSet(
    shareId,
    row.revision,
    shareRecord(current, primary.sharedBy, primary.createdAt, primary.expiresAt, primaryDesignId),
  );
  return saved.applied ? { shareId, design: added } : { error: "SHARE_CONFLICT" };
}

async function upsertSharedDesign(
  ctx: PluginContext,
  gate: BudgetGate,
  input: ShareUpsertInput,
): Promise<ShareUpsertResult> {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + SHARE_TTL).toISOString();
  const { live, truncated } = await activeShares(ctx, gate, {
    reserveTail: SHARE_WRITE_RESERVE + PANEL_TAIL_RESERVE,
  });

  if (live.length) {
    return addDesignToShare(ctx, live[0]!.id, input, now);
  }
  if (truncated) {
    return { error: "SHARE_SCAN_TRUNCATED" };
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
  let claimRevision: string | undefined;
  let claimLeaseUntilMs: number | undefined;
  if (ctx.kv) {
    const lock = await ctx.kv.getVersioned<ActiveShareLock>(ACTIVE_SHARE_KEY);
    if (lock?.value && Date.parse(lock.value.expiresAt) > now) {
      const existing = await shares(ctx).get(lock.value.shareId) as Share | null;
      if (existing && Date.parse(existing.expiresAt) > now) {
        return addDesignToShare(ctx, lock.value.shareId, input, now);
      }
      if (isActiveInProgressClaim(lock.value, now)) {
        return { error: "SHARE_CONFLICT" };
      }
    }
    const leaseUntilMs = now + IN_PROGRESS_CLAIM_TTL_MS;
    const claimed = await ctx.kv.compareAndSet(ACTIVE_SHARE_KEY, lock?.revision ?? null, {
      shareId,
      expiresAt,
      claimedAt: createdAt,
      leaseUntil: new Date(leaseUntilMs).toISOString(),
      state: "pending",
    } satisfies ActiveShareLock);
    if (!claimed.applied) {
      const winner = await ctx.kv.get<ActiveShareLock>(ACTIVE_SHARE_KEY);
      if (winner && Date.parse(winner.expiresAt) > now) {
        return addDesignToShare(ctx, winner.shareId, input, now);
      }
      return { error: "SHARE_CONFLICT" };
    }
    claimRevision = claimed.revision;
    claimLeaseUntilMs = leaseUntilMs;
  }

  const releaseClaim = async (keepPanelReserve: boolean): Promise<void> => {
    if (!ctx.kv || !claimRevision) return;
    const needed = keepPanelReserve ? 1 + PANEL_TAIL_RESERVE : 1;
    if (!gate.canAfford(needed)) return;
    try {
      if (typeof ctx.kv.compareAndDelete === "function") {
        await ctx.kv.compareAndDelete(ACTIVE_SHARE_KEY, claimRevision);
      } else {
        await ctx.kv.compareAndSet(ACTIVE_SHARE_KEY, claimRevision, {
          shareId,
          expiresAt: new Date(0).toISOString(),
          state: "active",
        } satisfies ActiveShareLock);
      }
    } catch {
      // Best-effort release; lease expiry bounds any leaked claim.
    }
  };

  if (claimLeaseUntilMs !== undefined && Date.now() >= claimLeaseUntilMs) {
    await releaseClaim(true);
    return { error: "SHARE_CONFLICT" };
  }

  let created: { applied: boolean; revision?: string };
  try {
    created = await shares(ctx).compareAndSet(
      shareId,
      null,
      shareRecord([first], input.by, createdAt, expiresAt),
    );
  } catch (error) {
    await releaseClaim(false);
    throw error;
  }
  if (!created.applied) {
    await releaseClaim(true);
    return { error: "SHARE_CONFLICT" };
  }
  if (ctx.kv && claimRevision && gate.canAfford(1 + PANEL_TAIL_RESERVE)) {
    try {
      await ctx.kv.compareAndSet(ACTIVE_SHARE_KEY, claimRevision, {
        shareId,
        expiresAt,
        claimedAt: createdAt,
        state: "active",
      } satisfies ActiveShareLock);
    } catch {
      // Share row already exists; readers check the row before consulting claim state.
    }
  }
  return { shareId, design: first };
}

function parseUnshareValue(value: string): { shareId: string; designId?: string } {
  const sep = value.indexOf(":");
  if (sep === -1) return { shareId: value };
  return { shareId: value.slice(0, sep), designId: value.slice(sep + 1) || undefined };
}

type RemoveSharedDesignResult = "removed" | "not_found" | "conflict";

async function removeSharedDesign(
  ctx: PluginContext,
  gate: BudgetGate,
  value: string,
  restrictPageId?: string,
): Promise<RemoveSharedDesignResult> {
  const { shareId, designId } = parseUnshareValue(value);
  for (let attempt = 0; attempt < UNSHARE_MAX_ATTEMPTS; attempt += 1) {
    if (!gate.canAfford(2 + PANEL_TAIL_RESERVE)) return "conflict";
    const row = await shares(ctx).getVersioned(shareId) as { value: Share; revision: string } | null;
    if (!row) return "not_found";
    const share = row.value;
    const current = designsOf(shareId, share);
    const primaryDesignId = share.primaryDesignId ?? current[0]!.designId;
    if (!designId) {
      if (!restrictPageId) {
        if ((await shares(ctx).compareAndDelete(shareId, row.revision)).applied) return "removed";
        continue;
      }
      const remaining = current.filter(d => d.pageId !== restrictPageId);
      if (remaining.length === current.length) return "not_found";
      const res = !remaining.length
        ? await shares(ctx).compareAndDelete(shareId, row.revision)
        : await shares(ctx).compareAndSet(
          shareId,
          row.revision,
          shareRecord(remaining, share.sharedBy, share.createdAt, share.expiresAt, primaryDesignId),
        );
      if (res.applied) return "removed";
      continue;
    }
    const remaining = current.filter(d => !(d.designId === designId && (!restrictPageId || d.pageId === restrictPageId)));
    if (remaining.length === current.length) return "not_found";
    const res = !remaining.length
      ? await shares(ctx).compareAndDelete(shareId, row.revision)
      : await shares(ctx).compareAndSet(
        shareId,
        row.revision,
        shareRecord(remaining, share.sharedBy, share.createdAt, share.expiresAt, primaryDesignId),
      );
    if (res.applied) return "removed";
  }
  return "conflict";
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

async function panel(
  ctx: PluginContext,
  gate: BudgetGate,
  entryId: string,
  route?: SandboxedRouteContext,
  message?: string,
  type: Toast["type"] = "success",
): Promise<BlockResponse> {
  const board = await boardUrl(ctx);
  const blocks: Block[] = [];
  for (const { id, data } of await proposalsFor(ctx, entryId)) {
    blocks.push(...proposalBlocks(id, data, Boolean(board)), { type: "divider" });
  }
  if (board) {
    if (!blocks.length) {
      blocks.push(context("Share this page to your Visual Board to explore designs visually. Proposals sent from the board appear here for review before anything changes."));
    }
    blocks.push({
      type: "actions",
      elements: [{ type: "button", action_id: "share_picker", label: "Share to board" }],
    });
  } else {
    blocks.push(
      context("Connect a Visual Board to share pages for visual review and receive proposals in EmDash. Deploy the Board Worker in 1 click, paste its /open URL in Canvas settings, and turn on Canvas MCP tools."),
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
  // Shares outlive a cleared board address, so per-page shared designs must stay visible to be stopped.
  const { live } = await activeShares(ctx, gate);
  for (const { id, data } of live) {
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

async function sharePicker(
  ctx: PluginContext,
  gate: BudgetGate,
  draft: EditorDraftSnapshot,
  route?: SandboxedRouteContext,
): Promise<BlockResponse> {
  if (!await boardUrl(ctx)) {
    return panel(ctx, gate, draft.entryId, route, "Set a Board address in Canvas settings to share with your Visual Board.", "info");
  }
  const lines = pageText(draft.fields);
  if (!lines.length) {
    return panel(ctx, gate, draft.entryId, route, "This page has no headline Canvas can share with the board.", "info");
  }
  const options = lines.map(line => ({ value: line.id, label: `${line.label}: ${line.text}`.slice(0, 120) }));
  const target = { type: "select" as const, action_id: "target", label: "Text", options, initial_value: options[0]!.value };
  return {
    blocks: [
      context("Share a page headline or an alternative variant on your connected Visual Board. Collaborators see only shared designs and can send proposals back."),
      {
        type: "form",
        block_id: "share",
        fields: [
          target,
          { type: "text_input", action_id: "variant", label: "Alternative wording (optional)" },
        ],
        submit: { action_id: "share", label: "Share with board" },
      },
      { type: "actions", elements: [{ type: "button", action_id: "back", label: "Back" }] },
    ],
  };
}

const interactionInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("page_load") }),
  z.object({ type: z.literal("panel_load") }),
  z.object({ type: z.literal("block_action"), action_id: z.string(), value: z.unknown().optional() }),
  z.object({ type: z.literal("form_submit"), action_id: z.string(), values: z.record(z.string(), z.unknown()) }),
]);

function shareErrorToast(error: "TOO_MANY_DESIGNS" | "SHARE_SCAN_TRUNCATED" | "SHARE_CONFLICT"): string {
  if (error === "TOO_MANY_DESIGNS") {
    return `Board limit (${MAX_DESIGNS} shared designs) reached. Stop sharing a design first.`;
  }
  if (error === "SHARE_SCAN_TRUNCATED") {
    return "Too many expired shares are waiting for cleanup. Try sharing again shortly.";
  }
  return "Board sharing changed. Try again.";
}

async function editorPanel(route: SandboxedRouteContext, ctx: PluginContext, gate: BudgetGate): Promise<BlockResponse> {
  const entry = route.ui?.surface === "content-editor-panel" ? route.ui.entry : undefined;
  const parsed = interactionInput.safeParse(route.input);
  if (!entry || !parsed.success) return { blocks: [context("Open Canvas from a saved page.")] };
  const input = parsed.data;
  const again = (message?: string, type?: Toast["type"]) => panel(ctx, gate, entry.id, route, message, type);
  if (input.type === "page_load" || input.type === "panel_load" || input.action_id === "back") return again();

  // Present only on a button press, after EmDash matched it to the saved revision.
  const { draft } = route.input as { draft?: EditorDraftSnapshot };
  if (draft?.entryId !== entry.id) return again("Reopen the page and try again.", "error");

  if (input.type === "form_submit") {
    if (input.action_id !== "share") return again();
    if (!await boardUrl(ctx)) {
      return again("Set a Board address in Canvas settings to share with your Visual Board.", "info");
    }
    const line = pageText(draft.fields).find(candidate => candidate.id === input.values.target);
    if (!line) return again("That text is no longer on the page.", "error");
    const rawVariant = typeof input.values.variant === "string" ? input.values.variant.trim() : "";
    let text = line.text;
    if (rawVariant) {
      const cleaned = cleanText(rawVariant, line.limit);
      if (!cleaned) {
        return { ...await sharePicker(ctx, gate, draft, route), toast: { message: `Enter alternative wording of up to ${line.limit} characters.`, type: "error" } };
      }
      text = cleaned;
    }
    const result = await upsertSharedDesign(ctx, gate, {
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
    if ("error" in result) return again(shareErrorToast(result.error), "error");
    return again("Shared. Open the board to continue.");
  }

  if (input.action_id === "share_picker") return sharePicker(ctx, gate, draft, route);
  if (typeof input.value !== "string") return again();
  if (input.action_id === "unshare") {
    const outcome = await removeSharedDesign(ctx, gate, input.value, entry.id);
    if (outcome === "conflict") {
      return again("Board sharing changed while stopping. Try again.", "error");
    }
    return again("Sharing stopped. The page has not changed.");
  }

  const proposal = await proposals(ctx).get(input.value) as Proposal | null;
  if (proposal?.entryId !== entry.id) return again("That proposal is gone.", "info");
  if (input.action_id === "share_proposal" && await boardUrl(ctx)) {
    const line = findText(draft.fields, proposal.target);
    const limit = line?.limit ?? 160;
    const text = cleanText(proposal.text, limit);
    if (!text) return again("Proposal text cannot be shared.", "error");
    const result = await upsertSharedDesign(ctx, gate, {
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
    if ("error" in result) return again(shareErrorToast(result.error), "error");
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
    if (line?.text !== proposal.before) return again("This text changed after the proposal was made. Send a new proposal from the board.", "error");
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

async function overview(route: SandboxedRouteContext, ctx: PluginContext, gate: BudgetGate): Promise<BlockResponse> {
  const parsed = interactionInput.safeParse(route.input);
  const input = parsed.success ? parsed.data : undefined;
  let toast: Toast | undefined;
  if (input?.type === "block_action" && input.action_id === "unshare" && typeof input.value === "string") {
    const outcome = await removeSharedDesign(ctx, gate, input.value);
    if (outcome === "removed") {
      toast = { message: "Sharing stopped.", type: "success" };
    } else if (outcome === "conflict") {
      toast = { message: "Board sharing changed while stopping. Try again.", type: "error" };
    }
  }
  const blocks: Block[] = [{ type: "header", text: "Canvas" }];
  const { items } = await proposals(ctx).query({ orderBy: { createdAt: "desc" }, limit: 50 });
  for (const { data } of items as Array<{ id: string; data: Proposal }>) {
    blocks.push({
      type: "section", text: `${data.text} (${data.status === "approved" ? "approved" : "waiting for approval"})`,
      accessory: { type: "link", label: "Open page", target: { kind: "content", collection: "pages", id: data.entryId } },
    });
  }
  if (!items.length) blocks.push(context("No incoming board proposals yet. Share a page from the Canvas editor panel to review designs on your Visual Board."));
  const { live } = await activeShares(ctx, gate);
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
        context("Connect a Visual Board to share pages across your storefront and send proposals back to EmDash. Deploy the Board Worker in 1 click, paste its /open URL in Canvas settings, and turn on Canvas MCP tools."),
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
  return { blocks, ...(toast && { toast }) };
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

async function boardProposalsFor(
  ctx: PluginContext,
  gate: BudgetGate,
  pageIds: string[],
): Promise<Array<{ id: string; data: Proposal }>> {
  if (!pageIds.length) return [];
  const allowedPages = new Set(pageIds);
  const found: Array<{ id: string; data: Proposal }> = [];
  let cursor: string | undefined;

  while (gate.remaining() > 0) {
    const page = await proposals(ctx).query({
      where: { entryId: { in: pageIds }, source: "board" },
      orderBy: { createdAt: "asc" },
      limit: 100,
      ...(cursor !== undefined && { cursor }),
    });
    for (const item of page.items as Array<{ id: string; data: Proposal }>) {
      if (item.data.source === "board" && allowedPages.has(item.data.entryId)) {
        found.push(item);
      }
    }
    if (!page.hasMore || !page.cursor) return found;
    cursor = page.cursor;
  }

  throw new BridgeBudgetError("route:board/open", "proposals.query", gate.spent, gate.reserved, gate.limit);
}

async function boardOpen(route: SandboxedRouteContext, ctx: PluginContext, gate: BudgetGate) {
  const input = openInput.safeParse(route.input);
  if (!input.success) return { error: "INVALID_INPUT" };
  const share = await findShare(ctx, input.data.share);
  if (!share) return unavailable;
  const designs = designsOf(input.data.share, share);
  const primaryDesignId = share.primaryDesignId ?? designs[0]?.designId;
  const primary = designs.find(d => d.designId === primaryDesignId);
  const designIds = new Set(designs.map(d => d.designId));
  const pageIds = [...new Set(designs.map(d => d.pageId))];
  const allProposals = await boardProposalsFor(ctx, gate, pageIds);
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

async function scheduleCleanup(ctx: PluginContext): Promise<void> {
  await ctx.cron?.schedule(CLEANUP_TASK, { schedule: CLEANUP_SCHEDULE });
}

async function sweepExpiredShares(
  ctx: PluginContext,
  gate: BudgetGate,
  nowMs = Date.now(),
): Promise<number> {
  const runSweep = async (cursorCtx?: PluginContext): Promise<number> => {
    let cursor: string | undefined;
    let cursorChanged = false;
    if (ctx.kv) {
      const saved = await ctx.kv.get<string>(CLEANUP_CURSOR_KEY);
      if (typeof saved === "string" && saved) cursor = saved;
    }

    const nowIso = new Date(nowMs).toISOString();
    let deleted = 0;

    while (gate.remaining() >= 3) {
      const batchLimit = Math.min(CRON_QUERY_PAGE_LIMIT, Math.floor((gate.remaining() - 1) / 2));
      if (batchLimit <= 0) break;
      let page;
      try {
        page = await shares(ctx).query({
          where: { expiresAt: { lte: nowIso } },
          orderBy: { createdAt: "asc" },
          limit: batchLimit,
          ...(cursor !== undefined && { cursor }),
        });
      } catch (error) {
        if (isBridgeBudgetError(error)) throw error;
        if (cursor !== undefined) {
          cursor = undefined;
          cursorChanged = true;
          break;
        }
        throw error;
      }

      let completedPage = true;
      for (const item of page.items as Array<{ id: string; data: Share }>) {
        if (Date.parse(item.data.expiresAt) > nowMs) continue;
        if (gate.remaining() < 2) {
          completedPage = false;
          break;
        }
        const current = await shares(ctx).getVersioned(item.id) as { value: Share; revision: string } | null;
        if (!current || Date.parse(current.value.expiresAt) > nowMs) continue;
        const res = await shares(ctx).compareAndDelete(item.id, current.revision);
        if (res.applied) deleted += 1;
      }

      if (!completedPage) break;
      if (!page.hasMore || !page.cursor) {
        if (cursor !== undefined) {
          cursor = undefined;
          cursorChanged = true;
        }
        break;
      }
      if (cursor !== page.cursor) {
        cursor = page.cursor;
        cursorChanged = true;
      }
    }

    if (cursorCtx?.kv && cursorChanged) {
      if (cursor !== undefined) await cursorCtx.kv.set(CLEANUP_CURSOR_KEY, cursor);
      else await cursorCtx.kv.delete(CLEANUP_CURSOR_KEY);
    }
    return deleted;
  };

  if (ctx.kv) {
    return gate.reserve(1, cursorCtx => runSweep(cursorCtx));
  }
  return runSweep();
}

const editorOnly = { public: false, permission: "content:edit_any" } as const;

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:install": async (_event, rawCtx) =>
      runWithBudget(rawCtx, "hook:plugin:install", ctx => scheduleCleanup(ctx)),
    "plugin:activate": async (_event, rawCtx) =>
      runWithBudget(rawCtx, "hook:plugin:activate", ctx => scheduleCleanup(ctx)),
    cron: async (event, rawCtx) => {
      await runWithBudget(
        rawCtx,
        "hook:cron",
        (ctx, gate) => event.name === CLEANUP_TASK ? sweepExpiredShares(ctx, gate) : Promise.resolve(0),
        CRON_SWEEP_CALL_LIMIT,
      );
    },
  },
  routes: {
    admin: {
      ...editorOnly,
      methods: ["POST"],
      handler: (route, rawCtx) => runWithBudget(rawCtx, "route:admin", (ctx, gate) => overview(route, ctx, gate)),
    },
    "editor/panel": {
      ...editorOnly,
      methods: ["POST"],
      handler: (route, rawCtx) => runWithBudget(rawCtx, "route:editor/panel", (ctx, gate) => editorPanel(route, ctx, gate)),
    },
    "board/open": {
      ...editorOnly,
      methods: ["POST"],
      handler: (route, rawCtx) => runWithBudget(rawCtx, "route:board/open", (ctx, gate) => boardOpen(route, ctx, gate)),
    },
    "board/propose": {
      ...editorOnly,
      methods: ["POST"],
      handler: (route, rawCtx) => runWithBudget(rawCtx, "route:board/propose", ctx => boardPropose(route, ctx)),
    },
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
