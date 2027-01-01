export const DEFAULT_CARD_WIDTH = 480;
export const DEFAULT_CARD_HEIGHT = 408;
export const MIN_VIEWPORT_WIDTH = 320;
export const MAX_VIEWPORT_WIDTH = 1600;
export const MIN_VIEWPORT_HEIGHT = 400;
export const MAX_VIEWPORT_HEIGHT = 1600;
export const VIEWPORT_PRESETS = Object.freeze({
  mobile: Object.freeze({ label: "Mobile", w: 390, h: 844 }),
  tablet: Object.freeze({ label: "Tablet", w: 768, h: 900 }),
  desktop: Object.freeze({ label: "Desktop", w: 1280, h: 800 }),
});

const CARD_W = DEFAULT_CARD_WIDTH;
const CARD_H = DEFAULT_CARD_HEIGHT;
const DEFAULT_CARD_CHROME_HEIGHT = 128;
const MIN_PREVIEW_WIDTH = 64;
const PREVIEW_OVERSCAN = 240;
const NEIGHBOR_DELAY = 50;
const MAX_SPARE_PREVIEWS = 8;
const MAX_WS_PAYLOAD_BYTES = 16_384;
const DRAG_BROADCAST_INTERVAL_MS = 40;
const REMOTE_DRAG_TTL_MS = 5_000;
const DOUBLE_TAP_WINDOW_MS = 320;
const DOUBLE_TAP_MAX_DIST = 24;
const FORBIDDEN_PREVIEW_KEYS = new Set(["preview", "previews", "srcdoc", "previewhtml"]);
const REVOCATION_CLOSE_CODES = new Set([4401, 4403, 4409, 4412]);

export const DEFAULT_POLL_INTERVAL_MS = 650;
const DEFAULT_METADATA_REFRESH_INTERVAL_MS = 10_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 10_000;

const textEncoder = new TextEncoder();

export function breakpointLabel(width) {
  const w = Number.isFinite(width) ? width : DEFAULT_CARD_WIDTH;
  if (w < 640) return "Mobile";
  if (w < 1024) return "Tablet";
  return "Desktop";
}

function clampViewportWidth(value) {
  return Math.max(MIN_VIEWPORT_WIDTH, Math.min(MAX_VIEWPORT_WIDTH, Math.round(value)));
}

function clampViewportHeight(value) {
  return Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, Math.round(value)));
}

function cardWidth(card) {
  return typeof card?.w === "number" && Number.isFinite(card.w)
    ? clampViewportWidth(card.w)
    : CARD_W;
}

function hasExplicitHeight(card) {
  return typeof card?.h === "number" && Number.isFinite(card.h);
}

function cardHeight(card) {
  return hasExplicitHeight(card)
    ? clampViewportHeight(card.h)
    : CARD_H;
}

function hasPreviewKey(value, depth = 0) {
  if (!value || typeof value !== "object") return false;
  if (depth > 12) return true;
  if (Array.isArray(value)) return value.some(item => hasPreviewKey(item, depth + 1));
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PREVIEW_KEYS.has(key.toLowerCase())) return true;
    if (hasPreviewKey(value[key], depth + 1)) return true;
  }
  return false;
}

function computeBackoffDelay(attempt, baseMs, maxMs, random) {
  const safe = Math.max(0, Math.min(20, Number.isFinite(attempt) ? Math.floor(attempt) : 0));
  const capped = Math.min(maxMs, baseMs * (2 ** safe));
  const r = Math.max(0, Math.min(1, Number(random())));
  return Math.round(capped * (0.5 + 0.5 * r));
}

function buildWebSocketUrl(baseUrl, reconnect) {
  const url = new URL(baseUrl);
  if (reconnect) url.searchParams.set("reconnect", "1");
  else url.searchParams.delete("reconnect");
  return url.toString();
}

function compatKey(card) {
  return card.group ?? card.page ?? card.resource?.id ?? null;
}

function isCompatible(a, b) {
  if (!a || !b || a.id === b.id) return false;
  const ka = compatKey(a);
  const kb = compatKey(b);
  return ka === null || kb === null || ka === kb;
}

function isMultiPageSet(cards, options) {
  return Boolean(options?.chat) || cards.length > 2 ||
    cards.some(card => Boolean(card.page || card.route || card.kind === "page" || card.resource));
}

// The host supplies trusted, sandboxed preview documents keyed by placement or
// design ID. No content writes or proposal approvals are exposed on this surface.
export function mountBoard(root, sync, onPreview, options = {}) {
  root.classList.add("board");
  root.innerHTML = `
    <header>
      <strong>Canvas</strong>
      <span class="board-title"></span>
      <div class="nav-controls">
        <button type="button" data-action="overview" hidden>Overview</button>
        <div class="jump-wrap">
          <button type="button" data-action="jump" aria-haspopup="listbox" aria-expanded="false">Jump to</button>
          <div class="jump-menu" hidden>
            <input type="search" class="jump-search" placeholder="Jump to page or design…" aria-label="Jump to page or design">
            <ul role="listbox" aria-label="Board destinations"></ul>
          </div>
        </div>
        <button type="button" data-action="chat" aria-pressed="false" hidden>Chat</button>
      </div>
      <aside></aside>
    </header>
    <section>
      <b></b>
      <div class="section-actions">
        <button type="button" data-action="pan" aria-pressed="false" title="Pan canvas (Space + drag)">Pan</button>
        <button type="button" data-action="compare" aria-pressed="false">Compare</button>
      </div>
    </section>
    <div class="workspace-shell">
      <aside class="chat-drawer" aria-label="Board chat" hidden></aside>
      <main>
        <div class="empty-state" role="region" aria-label="Empty board" hidden>
          <strong>No designs on this board yet</strong>
          <p>Add a storefront page or variant from your host to start arranging.</p>
        </div>
        <div class="plane"></div>
        <div class="interact-pill" data-interact-pill role="region" aria-label="Scroll mode controls" hidden>
          <span>Scrolling <strong data-interact-label></strong></span>
          <button type="button" data-action="exit-interact">Done scrolling</button>
        </div>
      </main>
    </div>
    <nav class="mobile-tabs" aria-label="Board views" hidden>
      <button type="button" data-tab="overview" aria-pressed="true">Overview</button>
      <button type="button" data-tab="focus" aria-pressed="false">Focus</button>
      <button type="button" data-tab="chat" aria-pressed="false" hidden>Chat</button>
    </nav>
    <footer>
      <button type="button" data-action="zoom-out" aria-label="Zoom out">−</button>
      <output></output>
      <button type="button" data-action="zoom-in" aria-label="Zoom in">+</button>
      <button type="button" data-action="fit">Fit all</button>
      <button type="button" data-action="center">Center</button>
      <span role="status">Connecting…</span>
    </footer>`;

  const titleEl = root.querySelector(".board-title");
  titleEl.textContent = options.title ?? "Home / Headline";
  const presenceEl = root.querySelector("header aside");
  const summaryEl = root.querySelector("section b");
  const main = root.querySelector("main");
  const plane = root.querySelector(".plane");
  const emptyState = root.querySelector(".empty-state");
  const interactPill = root.querySelector("[data-interact-pill]");
  const interactLabel = root.querySelector("[data-interact-label]");
  const exitInteractBtn = root.querySelector('[data-action="exit-interact"]');
  const status = root.querySelector("[role=status]");
  const output = root.querySelector("output");
  const overviewBtn = root.querySelector('[data-action="overview"]');
  const jumpBtn = root.querySelector('[data-action="jump"]');
  const jumpMenu = root.querySelector(".jump-menu");
  const jumpSearch = root.querySelector(".jump-search");
  const jumpList = root.querySelector(".jump-menu ul");
  const chatBtn = root.querySelector('[data-action="chat"]');
  const chatDrawer = root.querySelector(".chat-drawer");
  const panBtn = root.querySelector('[data-action="pan"]');
  const compareBtn = root.querySelector('[data-action="compare"]');
  const minusBtn = root.querySelector('[data-action="zoom-out"]');
  const plusBtn = root.querySelector('[data-action="zoom-in"]');
  const fitBtn = root.querySelector('[data-action="fit"]');
  const centerBtn = root.querySelector('[data-action="center"]');
  const mobileTabs = root.querySelector(".mobile-tabs");
  const tabOverview = root.querySelector('[data-tab="overview"]');
  const tabFocus = root.querySelector('[data-tab="focus"]');
  const tabChat = root.querySelector('[data-tab="chat"]');

  if (options.chat) {
    chatBtn.hidden = false;
    tabChat.hidden = false;
    if (options.chat instanceof HTMLElement) {
      chatDrawer.append(options.chat);
    } else {
      const heading = document.createElement("strong");
      heading.textContent = options.chat.title ?? "Assistant";
      const note = document.createElement("p");
      note.textContent = options.chat.emptyText ?? "Draft proposals stay separate from live storefront publishing.";
      chatDrawer.append(heading, note);
    }
  }

  // Personal viewport state is strictly client-local and never synced.
  const viewport = {
    mode: "overview", // "overview" | "focus" | "compare"
    focusedCardId: null,
    selectedCardId: null,
    interactingCardId: null,
    compareIds: [],
    scale: 1,
    left: 0,
    top: 0,
    panMode: false,
    spacePan: false,
    panelOpen: Boolean(options.chat?.defaultOpen),
    activeTab: "overview",
  };

  const nodes = new Map();
  const remoteDrags = new Map();
  const localDimensions = new Map();
  const pendingDimensions = new Map();
  const waiting = [];
  let comparePairIds = new Set();
  let drag, busy, stopped, initialized, conflict, saved;
  let boardWriterGeneration = null;
  let readOnly = Boolean(options.readOnly);
  let lastDragSentAt = 0;
  let lastSlotTap = null;
  let remoteDragTimer = null;
  let focusRestoreTimer = null;
  let live = null;
  let timer = null;
  let cards = [];
  let jumpIndex = 0;
  let size = null;

  // Reading main's box after DOM writes forces a synchronous reflow. Each camera
  // action measures once before writing; resize events arrive too late to rely on.
  function viewSize() {
    return size ??= { width: main.clientWidth, height: main.clientHeight };
  }

  function invalidateSize() {
    size = null;
  }

  function effectiveCardDims(card) {
    if (readOnly && localDimensions.has(card.id)) {
      return localDimensions.get(card.id);
    }
    if (!readOnly && pendingDimensions.has(card.id)) {
      return pendingDimensions.get(card.id);
    }
    return card;
  }

  function effectiveCardWidth(card) {
    return cardWidth(effectiveCardDims(card));
  }

  function effectiveCardHeight(card) {
    const dims = effectiveCardDims(card);
    const h = cardHeight(dims);
    if (!hasExplicitHeight(dims)) return h;
    const view = card?.id ? nodes.get(card.id) : null;
    if (view) {
      if (view.outerHeight !== null && view.outerHeight !== undefined) {
        return view.outerHeight;
      }
      if (!view.hidden && view.node.offsetHeight > h) {
        view.chromeHeight = view.node.offsetHeight - h;
        view.outerHeight = view.node.offsetHeight;
        return view.outerHeight;
      }
      if (view.chromeHeight > 0) {
        return h + view.chromeHeight;
      }
    }
    return h + DEFAULT_CARD_CHROME_HEIGHT;
  }

  function shouldMountPreview(card) {
    if (!card.preview) return false;
    if (viewport.interactingCardId === card.id) return true;
    if (viewport.mode === "compare") return comparePairIds.has(card.id);
    if (viewport.mode === "focus" && viewport.focusedCardId === card.id) return true;
    const vw = viewSize().width;
    const vh = viewSize().height;
    const cw = effectiveCardWidth(card);
    const ch = effectiveCardHeight(card);
    if (vw <= 0 || vh <= 0 || viewport.scale * cw < MIN_PREVIEW_WIDTH) return false;
    const left = card.x * viewport.scale + viewport.left;
    const top = card.y * viewport.scale + viewport.top;
    const right = left + cw * viewport.scale;
    const bottom = top + ch * viewport.scale;
    const overscan = viewport.mode === "focus" ? 0 : PREVIEW_OVERSCAN;
    return right >= -overscan && left <= vw + overscan &&
      bottom >= -overscan && top <= vh + overscan;
  }

  const loaded = new WeakSet();
  function setPreview(frame, card) {
    loaded.delete(frame);
    frame.onload = () => {
      loaded.add(frame);
      frame.style.visibility = "";
    };
    frame.title = card.label;
    frame.srcdoc = card.preview;
  }

  // Hand a departing sandboxed frame to the next card instead of rebuilding its
  // browsing context. It stays invisible until the new document has loaded so
  // the previous design never shows under another card.
  function reusePreview(frame, slot, card) {
    frame.style.visibility = "hidden";
    frame.inert = viewport.interactingCardId !== card.id;
    slot.moveBefore(frame, null);
    setPreview(frame, card);
  }

  // A focus switch loads the focused preview first. Partly visible neighbours
  // follow once the switch settles, and rapid switching skips them entirely.
  let settle;
  function syncPreviews(focusFirst = false) {
    clearTimeout(settle);
    if (focusFirst) settle = setTimeout(() => syncPreviews(), NEIGHBOR_DELAY);
    const mounts = [];
    const spare = [];
    const moved = new Set();
    for (const card of cards) {
      const view = nodes.get(card.id);
      if (!view) continue;
      const existing = view.slot.firstElementChild;
      if (shouldMountPreview(card)) {
        if (existing) {
          const shouldInert = viewport.interactingCardId !== card.id;
          if (existing.inert !== shouldInert) existing.inert = shouldInert;
          if (existing.srcdoc !== card.preview) setPreview(existing, card);
        } else if (!focusFirst || card.id === viewport.focusedCardId) {
          mounts.push([view.slot, card]);
        }
      } else if (existing) {
        spare.push(existing);
      }
    }
    // A frame still loading could reveal its old document late, so only loaded
    // frames are handed over.
    const reusable = typeof plane.moveBefore === "function" ? spare.filter(frame => loaded.has(frame)) : [];
    for (const [slot, card] of mounts) {
      const departing = reusable.pop();
      if (departing) {
        reusePreview(departing, slot, card);
        moved.add(departing);
        continue;
      }
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "");
      frame.tabIndex = -1;
      frame.inert = viewport.interactingCardId !== card.id;
      setPreview(frame, card);
      slot.append(frame);
    }
    // During a switch, a few departing frames wait offscreen for the neighbours.
    const idle = spare.filter(frame => !moved.has(frame));
    for (const frame of focusFirst ? idle.slice(MAX_SPARE_PREVIEWS) : idle) frame.remove();
  }

  // Writes are skipped when the card already has the requested position.
  function place(view, point) {
    if (view.x === point.x && view.y === point.y) return;
    view.x = point.x;
    view.y = point.y;
    view.node.style.transform = `translate(${point.x}px,${point.y}px)`;
    view.node.dataset.x = String(Math.round(point.x));
    view.node.dataset.y = String(Math.round(point.y));
  }

  function sizeCard(view, dims) {
    const w = cardWidth(dims);
    const h = cardHeight(dims);
    const explicitH = hasExplicitHeight(dims);
    if (view.w === w && view.h === h && view.explicitH === explicitH) return;
    view.w = w;
    view.h = h;
    view.explicitH = explicitH;
    view.outerHeight = null;
    view.node.style.width = w + "px";
    view.node.classList.toggle("viewport-sized", explicitH);
    if (explicitH) {
      view.node.style.height = "auto";
      view.slot.style.height = h + "px";
    } else {
      view.node.style.height = h + "px";
      view.slot.style.height = "";
    }
    view.node.dataset.w = String(w);
    view.node.dataset.h = String(h);
    const bp = breakpointLabel(w);
    view.node.dataset.breakpoint = bp.toLowerCase();
    view.viewportBadge.textContent = `${w}×${h} · ${bp}`;
    for (const [key, btn] of Object.entries(view.presetBtns)) {
      const preset = VIEWPORT_PRESETS[key];
      btn.ariaPressed = String(preset.w === w && preset.h === h);
    }
  }

  function setHidden(view, hidden) {
    if (view.hidden === hidden) return;
    view.hidden = hidden;
    view.node.hidden = hidden;
  }

  function syncCard(view, { focused, selectedCard, interacting, selected, selectable, multi }) {
    if (view.focused !== focused) {
      view.focused = focused;
      view.node.classList.toggle("focused-card", focused);
      view.focusBtn.ariaPressed = String(focused);
    }
    if (view.selectedCard !== selectedCard) {
      view.selectedCard = selectedCard;
      view.node.classList.toggle("selected-card", selectedCard);
    }
    if (view.interacting !== interacting) {
      view.interacting = interacting;
      view.node.classList.toggle("interacting", interacting);
      view.interactBtn.ariaPressed = String(interacting);
      view.interactBtn.textContent = interacting ? "Done" : "Scroll";
      const frame = view.slot.firstElementChild;
      if (frame) frame.inert = !interacting;
    }
    if (view.selected !== selected) {
      view.selected = selected;
      view.selectBtn.ariaPressed = String(selected);
      view.selectBtn.textContent = selected ? "Selected" : "Select";
    }
    if (view.selectable !== selectable) {
      view.selectable = selectable;
      view.selectBtn.hidden = !selectable;
    }
    if (view.multi !== multi) {
      view.multi = multi;
      view.focusBtn.hidden = !multi;
    }
  }

  function enterInteract(cardId) {
    const card = cards.find(item => item.id === cardId);
    const view = nodes.get(cardId);
    if (!card || !view) return;
    viewport.selectedCardId = card.id;
    viewport.interactingCardId = card.id;
    syncChrome();
    syncPreviews();
    const frame = view.slot.firstElementChild;
    if (frame) frame.inert = false;
  }

  function exitInteract(restoreFocus = false) {
    clearTimeout(focusRestoreTimer);
    focusRestoreTimer = null;
    if (!viewport.interactingCardId) return;
    const prevView = nodes.get(viewport.interactingCardId);
    viewport.interactingCardId = null;
    syncChrome();
    if (prevView) {
      const frame = prevView.slot.firstElementChild;
      if (frame) frame.inert = true;
      if (restoreFocus) prevView.interactBtn.focus();
    }
  }

  exitInteractBtn.onclick = () => exitInteract(false);

  function camera(focusFirst = false) {
    plane.style.transform = `translate(${viewport.left}px,${viewport.top}px) scale(${viewport.scale})`;
    main.style.backgroundPosition = `${viewport.left}px ${viewport.top}px`;
    output.textContent = Math.round(viewport.scale * 100) + "%";
    syncPreviews(focusFirst);
  }

  function zoom(amount, x, y, dx = 0, dy = 0) {
    invalidateSize();
    x ??= viewSize().width / 2;
    y ??= viewSize().height / 2;
    const floor = Math.min(.2, viewport.scale);
    const next = Math.max(floor, Math.min(2, viewport.scale * amount));
    viewport.left = x + dx - (x - viewport.left) * next / viewport.scale;
    viewport.top = y + dy - (y - viewport.top) * next / viewport.scale;
    viewport.scale = next;
    camera();
  }

  function resolveComparePair() {
    const selected = viewport.compareIds
      .map(id => cards.find(card => card.id === id))
      .filter(Boolean);
    if (selected.length === 2 && isCompatible(selected[0], selected[1])) {
      return selected;
    }
    if (viewport.focusedCardId) {
      const focused = cards.find(card => card.id === viewport.focusedCardId);
      const partner = focused && cards.find(card => isCompatible(focused, card));
      if (focused && partner) return [focused, partner];
    }
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        if (isCompatible(cards[i], cards[j])) return [cards[i], cards[j]];
      }
    }
    return [];
  }

  let chromeKey = "";
  function syncChrome() {
    const multi = isMultiPageSet(cards, options);
    // Only these toggles change the space main receives.
    const key = `${multi}|${viewport.panelOpen}|${viewport.activeTab === "chat"}`;
    if (key !== chromeKey) {
      chromeKey = key;
      invalidateSize();
    }
    root.classList.toggle("multipage", multi);
    root.classList.toggle("comparing", viewport.mode === "compare");
    root.classList.toggle("focused", viewport.mode === "focus");
    root.classList.toggle("panning", viewport.panMode || viewport.spacePan);
    root.classList.toggle("chat-open", Boolean(options.chat) && viewport.panelOpen);
    chatDrawer.hidden = !(Boolean(options.chat) && (viewport.panelOpen || viewport.activeTab === "chat"));
    chatBtn.ariaPressed = String(viewport.panelOpen);
    panBtn.ariaPressed = String(viewport.panMode);
    overviewBtn.hidden = viewport.mode === "overview";
    compareBtn.ariaPressed = String(viewport.mode === "compare");
    compareBtn.textContent = viewport.mode === "compare" ? "Arrange" : "Compare";
    compareBtn.disabled = resolveComparePair().length < 2;
    emptyState.hidden = !(initialized && !stopped && cards.length === 0);
    mobileTabs.hidden = !multi;
    tabOverview.ariaPressed = String(viewport.activeTab === "overview");
    tabFocus.ariaPressed = String(viewport.activeTab === "focus");
    tabChat.ariaPressed = String(viewport.activeTab === "chat");
    tabFocus.disabled = cards.length === 0;
    const interactingCard = viewport.interactingCardId
      ? cards.find(card => card.id === viewport.interactingCardId)
      : null;
    interactPill.hidden = !interactingCard;
    if (interactingCard) interactLabel.textContent = interactingCard.label;
    for (const card of cards) {
      const view = nodes.get(card.id);
      if (!view) continue;
      syncCard(view, {
        focused: viewport.mode === "focus" && viewport.focusedCardId === card.id,
        selectedCard: viewport.selectedCardId === card.id,
        interacting: viewport.interactingCardId === card.id,
        selected: viewport.compareIds.includes(card.id),
        selectable: cards.length > 2,
        multi,
      });
    }
  }

  function layout(sync = true) {
    if (sync) invalidateSize();
    const stacked = viewSize().width < 760;
    const comparing = viewport.mode === "compare";
    if (comparing) {
      const pair = resolveComparePair();
      if (pair.length < 2) {
        viewport.mode = "overview";
        comparePairIds = new Set();
      } else {
        comparePairIds = new Set(pair.map(c => c.id));
        if (viewport.interactingCardId && !comparePairIds.has(viewport.interactingCardId)) {
          viewport.interactingCardId = null;
        }
        for (const card of cards) {
          const view = nodes.get(card.id);
          if (view) setHidden(view, !comparePairIds.has(card.id));
        }
        const [first, second] = pair;
        sizeCard(nodes.get(first.id), effectiveCardDims(first));
        sizeCard(nodes.get(second.id), effectiveCardDims(second));
        const w0 = effectiveCardWidth(first);
        const h0 = effectiveCardHeight(first);
        const w1 = effectiveCardWidth(second);
        const h1 = effectiveCardHeight(second);
        if (stacked) {
          place(nodes.get(first.id), { x: 0, y: 0 });
          place(nodes.get(second.id), { x: 0, y: h0 + 24 });
        } else {
          place(nodes.get(first.id), { x: 0, y: 0 });
          place(nodes.get(second.id), { x: w0 + 40, y: 0 });
        }
        const width = stacked ? Math.max(w0, w1) : w0 + 40 + w1;
        const height = stacked ? h0 + 24 + h1 : Math.max(h0, h1);
        viewport.scale = Math.min(1, (viewSize().width - 24) / width, (viewSize().height - 24) / height);
        viewport.left = (viewSize().width - width * viewport.scale) / 2;
        viewport.top = (viewSize().height - height * viewport.scale) / 2;
        syncChrome();
        camera();
        return;
      }
    }
    comparePairIds = new Set();
    for (const card of cards) {
      const view = nodes.get(card.id);
      if (!view) continue;
      setHidden(view, false);
      sizeCard(view, effectiveCardDims(card));
      place(view, card);
    }
    syncChrome();
    if (sync) syncPreviews();
  }

  function revealCanvas(nextTab) {
    invalidateSize();
    if (viewport.activeTab === "chat" || (viewport.panelOpen && viewSize().width === 0)) {
      viewport.panelOpen = false;
      viewport.activeTab = nextTab;
      syncChrome();
    }
  }

  function fitAll() {
    revealCanvas("overview");
    viewport.mode = "overview";
    viewport.focusedCardId = null;
    viewport.interactingCardId = null;
    viewport.activeTab = "overview";
    syncChrome();
    invalidateSize();
    if (!cards.length) {
      viewport.scale = 1;
      viewport.left = 0;
      viewport.top = 0;
      layout(false);
      camera();
      return;
    }
    for (const card of cards) {
      const view = nodes.get(card.id);
      if (view) {
        setHidden(view, false);
        sizeCard(view, effectiveCardDims(card));
      }
    }
    const minX = Math.min(...cards.map(c => c.x));
    const minY = Math.min(...cards.map(c => c.y));
    const maxX = Math.max(...cards.map(c => c.x + effectiveCardWidth(c)));
    const maxY = Math.max(...cards.map(c => c.y + effectiveCardHeight(c)));
    const spanW = Math.max(CARD_W, maxX - minX);
    const spanH = Math.max(CARD_H, maxY - minY);
    const padX = Math.min(36, viewSize().width * 0.08);
    const padY = Math.min(36, viewSize().height * 0.08);
    const availW = Math.max(1, viewSize().width - padX);
    const availH = Math.max(1, viewSize().height - padY);
    viewport.scale = Math.min(1, availW / spanW, availH / spanH);
    viewport.left = (viewSize().width - spanW * viewport.scale) / 2 - minX * viewport.scale;
    viewport.top = (viewSize().height - spanH * viewport.scale) / 2 - minY * viewport.scale;
    layout(false);
    camera();
  }

  function reset() {
    viewport.mode = "overview";
    viewport.focusedCardId = null;
    viewport.interactingCardId = null;
    viewport.activeTab = "overview";
    syncChrome();
    invalidateSize();
    if (isMultiPageSet(cards, options) && cards.length > 2) {
      return fitAll();
    }
    const first = cards[0] ?? { x: 0, y: 0 };
    const second = cards[1];
    for (const card of [first, second]) {
      const view = card?.id ? nodes.get(card.id) : null;
      if (view) {
        setHidden(view, false);
        sizeCard(view, effectiveCardDims(card));
      }
    }
    const firstW = effectiveCardWidth(first);
    const firstH = effectiveCardHeight(first);
    const pairW = second ? Math.max(firstW, (second.x + effectiveCardWidth(second)) - first.x) : firstW;
    const width = viewSize().width < 760 || cards.length <= 1 ? firstW : Math.max(1000, pairW);
    const height = second && viewSize().width >= 760 ? Math.max(firstH, effectiveCardHeight(second)) : firstH;
    viewport.scale = Math.min(1, (viewSize().width - 36) / width, (viewSize().height - 36) / height);
    viewport.left = (viewSize().width - width * viewport.scale) / 2 - first.x * viewport.scale;
    viewport.top = (viewSize().height - height * viewport.scale) / 2 - first.y * viewport.scale;
    layout(false);
    camera();
  }

  function focusCard(id, focusDom = false) {
    const card = cards.find(item => item.id === id);
    if (!card) return enterOverview();
    revealCanvas("focus");
    if (viewport.interactingCardId && viewport.interactingCardId !== card.id) {
      viewport.interactingCardId = null;
    }
    viewport.mode = "focus";
    viewport.focusedCardId = card.id;
    viewport.activeTab = "focus";
    const focusView = nodes.get(card.id);
    if (focusView) {
      setHidden(focusView, false);
      sizeCard(focusView, effectiveCardDims(card));
    }
    const cw = effectiveCardWidth(card);
    const ch = effectiveCardHeight(card);
    const pad = viewSize().width < 760 ? 20 : 48;
    viewport.scale = Math.max(.25, Math.min(1.25, (viewSize().width - pad) / cw, (viewSize().height - pad) / ch));
    viewport.left = (viewSize().width - cw * viewport.scale) / 2 - card.x * viewport.scale;
    viewport.top = (viewSize().height - ch * viewport.scale) / 2 - card.y * viewport.scale;
    layout(false);
    camera(true);
    if (focusDom) nodes.get(card.id)?.node.focus();
  }

  function enterOverview(focusButton = false) {
    if (isMultiPageSet(cards, options)) fitAll();
    else reset();
    if (focusButton) jumpBtn.focus();
  }

  let jumpKey = "";
  function renderJumpOptions() {
    const query = jumpSearch.value.trim().toLowerCase();
    const entries = [{ id: "__overview__", label: "Overview", meta: `${cards.length} design${cards.length === 1 ? "" : "s"}` }];
    for (const card of cards) {
      const hay = [card.label, card.page, card.route, card.by, card.designId, card.id]
        .filter(Boolean).join(" ").toLowerCase();
      if (!query || hay.includes(query)) {
        entries.push({
          id: card.id,
          label: card.label,
          meta: card.route ?? card.page ?? card.by,
        });
      }
    }
    if (query && !"overview all".includes(query) && entries.length > 1) {
      entries.shift();
    }
    jumpIndex = Math.max(0, Math.min(jumpIndex, entries.length - 1));
    // Reuse the rows when the same destinations are listed again.
    const key = JSON.stringify(entries);
    if (key === jumpKey) {
      for (const [i, li] of [...jumpList.children].entries()) {
        const selected = String(i === jumpIndex);
        if (li.ariaSelected !== selected) li.ariaSelected = selected;
      }
      return;
    }
    jumpKey = key;
    jumpList.replaceChildren();
    for (const [i, entry] of entries.entries()) {
      const li = document.createElement("li");
      li.role = "option";
      li.dataset.jump = entry.id;
      li.ariaSelected = String(i === jumpIndex);
      const label = document.createElement("strong");
      label.textContent = entry.label;
      const meta = document.createElement("small");
      meta.textContent = entry.meta;
      li.append(label, meta);
      li.onmousedown = event => {
        event.preventDefault();
        selectJump(entry.id);
      };
      jumpList.append(li);
    }
  }

  function openJump() {
    jumpMenu.hidden = false;
    jumpBtn.ariaExpanded = "true";
    jumpSearch.value = "";
    jumpIndex = 0;
    renderJumpOptions();
    jumpSearch.focus();
  }

  function closeJump(restoreFocus = false) {
    if (jumpMenu.hidden) return;
    jumpMenu.hidden = true;
    jumpBtn.ariaExpanded = "false";
    if (restoreFocus) jumpBtn.focus();
  }

  function selectJump(id) {
    closeJump(false);
    revealCanvas(id === "__overview__" ? "overview" : "focus");
    if (id === "__overview__") enterOverview(false);
    else focusCard(id, true);
  }

  jumpBtn.onclick = () => {
    if (jumpMenu.hidden) openJump();
    else closeJump(true);
  };
  jumpSearch.oninput = () => {
    jumpIndex = 0;
    renderJumpOptions();
  };
  jumpSearch.onkeydown = event => {
    const items = [...jumpList.querySelectorAll('[role="option"]')];
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length) {
        jumpIndex = (jumpIndex + 1) % items.length;
        renderJumpOptions();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) {
        jumpIndex = (jumpIndex - 1 + items.length) % items.length;
        renderJumpOptions();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = items[jumpIndex]?.dataset.jump;
      if (target) selectJump(target);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeJump(true);
    }
  };
  overviewBtn.onclick = () => enterOverview(false);
  fitBtn.onclick = fitAll;
  centerBtn.onclick = reset;
  minusBtn.onclick = () => zoom(.8);
  plusBtn.onclick = () => zoom(1.25);
  panBtn.onclick = () => {
    viewport.panMode = !viewport.panMode;
    syncChrome();
  };
  chatBtn.onclick = () => {
    invalidateSize();
    viewport.panelOpen = !viewport.panelOpen;
    if (viewport.panelOpen && viewSize().width < 760) viewport.activeTab = "chat";
    else if (!viewport.panelOpen && viewport.activeTab === "chat") viewport.activeTab = "overview";
    syncChrome();
  };
  tabOverview.onclick = () => {
    viewport.panelOpen = false;
    viewport.activeTab = "overview";
    syncChrome();
    enterOverview(false);
  };
  tabFocus.onclick = () => {
    viewport.panelOpen = false;
    viewport.activeTab = "focus";
    syncChrome();
    const targetId = viewport.focusedCardId ?? cards[0]?.id;
    if (targetId) focusCard(targetId, false);
  };
  tabChat.onclick = () => {
    viewport.panelOpen = true;
    viewport.activeTab = "chat";
    syncChrome();
  };
  compareBtn.onclick = () => {
    if (viewport.mode === "compare") return reset();
    const pair = resolveComparePair();
    if (pair.length < 2) return;
    viewport.compareIds = pair.map(card => card.id);
    viewport.mode = "compare";
    layout();
  };

  function toggleCompareSelection(card) {
    const idx = viewport.compareIds.indexOf(card.id);
    if (idx !== -1) {
      viewport.compareIds.splice(idx, 1);
    } else {
      const existing = viewport.compareIds
        .map(id => cards.find(item => item.id === id))
        .filter(Boolean);
      if (existing.length && !isCompatible(existing[0], card)) {
        viewport.compareIds = [card.id];
      } else {
        viewport.compareIds = [...existing.slice(-1).map(c => c.id), card.id];
      }
    }
    syncChrome();
  }

  function applyPreset(cardId, presetKey) {
    const preset = VIEWPORT_PRESETS[presetKey];
    if (!preset) return;
    const latest = cards.find(item => item.id === cardId);
    const view = nodes.get(cardId);
    if (!latest || !view) return;
    const generation = boardWriterGeneration;
    const nextW = preset.w;
    const nextH = preset.h;
    if (readOnly) {
      localDimensions.set(cardId, { w: nextW, h: nextH });
      sizeCard(view, { w: nextW, h: nextH });
      if (viewport.mode === "focus" && viewport.focusedCardId === cardId) focusCard(cardId, false);
      else if (viewport.mode === "compare") layout();
      else syncPreviews();
      return;
    }
    if (generation !== null && boardWriterGeneration !== null && generation !== boardWriterGeneration) {
      wipeBoard(4412);
      return;
    }
    pendingDimensions.set(cardId, { w: nextW, h: nextH });
    sizeCard(view, effectiveCardDims(latest));
    if (viewport.mode === "focus" && viewport.focusedCardId === cardId) focusCard(cardId, false);
    else if (viewport.mode === "compare") layout();
    else syncPreviews();
    submit({
      id: latest.id,
      version: latest.version,
      x: latest.x,
      y: latest.y,
      w: nextW,
      h: nextH,
    }, { rebindDimensions: true });
  }

  function create(card, original) {
    const node = document.createElement("article");
    node.tabIndex = 0;
    node.dataset.id = card.id;
    if (card.placementId) node.dataset.placementId = card.placementId;
    if (card.designId) node.dataset.designId = card.designId;
    if (card.pageId) node.dataset.pageId = card.pageId;
    if (card.revisionId) node.dataset.revisionId = card.revisionId;
    if (card.page) node.dataset.page = card.page;
    if (card.route) node.dataset.route = card.route;
    node.innerHTML = `<div class="card-head">
        <em class="page-badge" hidden></em>
        <strong></strong>
        <span></span>
        <button type="button" data-action="select" aria-pressed="false" hidden>Select</button>
        <button type="button" data-action="focus" aria-pressed="false" hidden>Focus</button>
        <button type="button" data-action="remove">Remove card</button>
      </div>
      <div class="screen-bar">
        <span class="viewport-badge" data-viewport-badge></span>
        <div class="viewport-presets" role="group" aria-label="Viewport presets">
          <button type="button" data-action="preset" data-preset="mobile" aria-pressed="false" title="Mobile (390×844)">Mobile</button>
          <button type="button" data-action="preset" data-preset="tablet" aria-pressed="false" title="Tablet (768×900)">Tablet</button>
          <button type="button" data-action="preset" data-preset="desktop" aria-pressed="false" title="Desktop (1280×800)">Desktop</button>
        </div>
        <button type="button" data-action="interact" aria-pressed="false" title="Scroll inside screen">Scroll</button>
      </div>
      <div class="preview-slot"></div>
      <p class="card-foot"><small></small><s></s></p>
      <div class="resize-handle resize-handle-e" data-resize="e" title="Resize width" aria-label="Resize width"></div>
      <div class="resize-handle resize-handle-se" data-resize="se" title="Resize screen" aria-label="Resize screen"></div>`;
    const badge = node.querySelector(".page-badge");
    if (card.page || card.route) {
      badge.textContent = card.page ?? card.route;
      badge.hidden = false;
    }
    node.querySelector(".card-head strong").textContent = card.label;
    node.querySelector(".card-head > span").textContent = card.by;
    const cardOriginal = card.original ?? original;
    const footerSmall = node.querySelector("p small");
    const footerStrike = node.querySelector("p s");
    if (cardOriginal) {
      footerSmall.textContent = "Original headline";
      footerStrike.textContent = cardOriginal;
    } else {
      footerSmall.textContent = [card.route ?? card.page ?? card.kind ?? "Design", card.designId].filter(Boolean).join(" · ");
      footerStrike.hidden = true;
    }
    const selectBtn = node.querySelector('[data-action="select"]');
    selectBtn.setAttribute("aria-label", "Select " + card.label + " for comparison");
    selectBtn.onclick = () => toggleCompareSelection(card);
    const focusBtn = node.querySelector('[data-action="focus"]');
    focusBtn.setAttribute("aria-label", "Focus " + card.label);
    focusBtn.onclick = () => focusCard(card.id, true);
    const remove = node.querySelector('[data-action="remove"]');
    if (options.allowRemove === false) {
      remove.hidden = true;
    } else {
      remove.onclick = () => {
        remove.disabled = true;
        const latest = cards.find(item => item.id === card.id);
        if (latest) submit({ id: card.id, version: latest.version, remove: true });
      };
    }
    const viewportBadge = node.querySelector("[data-viewport-badge]");
    const presetBtns = {
      mobile: node.querySelector('[data-preset="mobile"]'),
      tablet: node.querySelector('[data-preset="tablet"]'),
      desktop: node.querySelector('[data-preset="desktop"]'),
    };
    for (const [key, btn] of Object.entries(presetBtns)) {
      btn.setAttribute("aria-label", `${VIEWPORT_PRESETS[key].label} viewport for ${card.label}`);
      btn.onclick = () => applyPreset(card.id, key);
    }
    const interactBtn = node.querySelector('[data-action="interact"]');
    interactBtn.setAttribute("aria-label", "Scroll inside " + card.label);
    interactBtn.onclick = () => {
      if (viewport.interactingCardId === card.id) exitInteract(false);
      else enterInteract(card.id);
    };
    const slot = node.querySelector(".preview-slot");
    slot.ondblclick = event => {
      event.stopPropagation();
      if (viewport.interactingCardId !== card.id) enterInteract(card.id);
    };
    slot.addEventListener("touchmove", event => {
      if (viewport.interactingCardId === card.id) {
        event.stopPropagation();
      }
    }, { passive: true });
    node.ondblclick = event => {
      if (event.target.closest("button, [data-resize], .screen-bar, .preview-slot")) return;
      focusCard(card.id, true);
    };
    node.onkeydown = event => {
      if (event.target !== node) return;
      if (event.key === "Enter") {
        event.preventDefault();
        focusCard(card.id, true);
      }
    };
    if (onPreview) {
      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "preview-option";
      preview.textContent = "Preview";
      preview.setAttribute("aria-label", "Preview " + card.label);
      preview.onclick = async () => {
        preview.disabled = true;
        try {
          if (await onPreview(card.optionId ?? card.id) === false) preview.textContent = "Retry preview";
        } catch {
          preview.textContent = "Retry preview";
        } finally {
          preview.disabled = false;
        }
      };
      node.querySelector(".card-head").append(preview);
    }
    const view = {
      node,
      slot,
      selectBtn,
      focusBtn,
      removeBtn: remove,
      interactBtn,
      viewportBadge,
      presetBtns,
      hidden: false,
    };
    sizeCard(view, effectiveCardDims(card));
    nodes.set(card.id, view);
    plane.append(node);
  }

  function submit(change, { rebindDimensions = false } = {}) {
    if (readOnly) {
      layout();
      status.textContent = "View-only access";
      return;
    }
    if (saved) status.textContent = "Saving…";
    const entry = { change, rebindDimensions };
    if (busy) {
      if (rebindDimensions) {
        const idx = waiting.findIndex(item => item.rebindDimensions && item.change.id === change.id);
        if (idx !== -1) {
          waiting[idx] = entry;
          return;
        }
      }
      waiting.push(entry);
    } else {
      refresh(entry);
    }
  }

  function scheduleRemoteDragSweep() {
    if (remoteDragTimer !== null) {
      clearTimeout(remoteDragTimer);
      remoteDragTimer = null;
    }
    if (stopped || !remoteDrags.size) return;
    let soonest = Infinity;
    for (const entry of remoteDrags.values()) {
      if (entry.expiresAt < soonest) soonest = entry.expiresAt;
    }
    const delay = Math.max(0, soonest - Date.now());
    remoteDragTimer = setTimeout(() => {
      remoteDragTimer = null;
      clearRemoteDrags({ expiredOnly: true });
    }, delay);
  }

  function clearRemoteDrags({ actorIds = null, activeActorIds = null, all = false, expiredOnly = false } = {}) {
    if (!remoteDrags.size) return;
    const now = Date.now();
    const removedActorSet = Array.isArray(actorIds) && actorIds.length ? new Set(actorIds) : null;
    const activeActorSet = Array.isArray(activeActorIds) ? new Set(activeActorIds) : null;
    for (const [cardId, entry] of [...remoteDrags]) {
      const shouldClear = all
        || (expiredOnly && entry.expiresAt <= now)
        || (removedActorSet && entry.actorId && removedActorSet.has(entry.actorId))
        || (activeActorSet && entry.actorId && !activeActorSet.has(entry.actorId));
      if (!shouldClear) continue;
      remoteDrags.delete(cardId);
      const view = nodes.get(cardId);
      const committed = cards.find(c => c.id === cardId);
      if (view && committed && drag?.card?.id !== cardId && viewport.mode !== "compare") {
        place(view, committed);
        sizeCard(view, effectiveCardDims(committed));
      }
    }
    scheduleRemoteDragSweep();
  }

  function applyState(state, change) {
    if (stopped) return;
    if (Number.isInteger(state?.writerGeneration) && state.writerGeneration >= 1) {
      if (boardWriterGeneration !== null && state.writerGeneration !== boardWriterGeneration) {
        wipeBoard(4412);
        return;
      }
      boardWriterGeneration = state.writerGeneration;
    }
    conflict ||= Boolean(state.conflict);
    if (state.role) readOnly = state.role === "viewer";
    if (drag || waiting.length) return;
    const prevVersions = new Map(cards.map(card => [card.id, card.version]));
    const changed = !initialized || cards.length !== state.cards.length || !nodes.size;
    cards = state.cards;
    saved = state.saved;
    if (state.title && !options.title) titleEl.textContent = state.title;
    for (const [id, view] of nodes) {
      if (cards.some(card => card.id === id)) {
        if (options.allowRemove !== false) view.removeBtn.disabled = readOnly;
      } else {
        view.node.remove();
        nodes.delete(id);
        remoteDrags.delete(id);
        localDimensions.delete(id);
        pendingDimensions.delete(id);
      }
    }
    if (viewport.focusedCardId && !cards.some(card => card.id === viewport.focusedCardId)) {
      viewport.focusedCardId = null;
      if (viewport.mode === "focus") viewport.mode = "overview";
    }
    if (viewport.selectedCardId && !cards.some(card => card.id === viewport.selectedCardId)) {
      viewport.selectedCardId = null;
    }
    if (viewport.interactingCardId && !cards.some(card => card.id === viewport.interactingCardId)) {
      viewport.interactingCardId = null;
    }
    viewport.compareIds = viewport.compareIds.filter(id => cards.some(card => card.id === id));
    for (const card of cards) {
      if (prevVersions.has(card.id) && prevVersions.get(card.id) !== card.version) {
        remoteDrags.delete(card.id);
      }
      if (!nodes.has(card.id)) create(card, state.original);
      else {
        const view = nodes.get(card.id);
        if (card.revisionId) view.node.dataset.revisionId = card.revisionId;
        else delete view.node.dataset.revisionId;
        const heading = view.node.querySelector(".card-head strong");
        if (heading) heading.textContent = card.label;
        const author = view.node.querySelector(".card-head > span");
        if (author) author.textContent = card.by;
        const badge = view.node.querySelector(".page-badge");
        if (badge) {
          if (card.page || card.route) {
            badge.textContent = card.page ?? card.route;
            badge.hidden = false;
          } else {
            badge.hidden = true;
          }
        }
        const cardOriginal = card.original ?? state.original;
        const footerStrike = view.node.querySelector("p s");
        if (cardOriginal && footerStrike) {
          footerStrike.hidden = false;
          footerStrike.textContent = cardOriginal;
        }
        view.outerHeight = null;
        sizeCard(view, effectiveCardDims(card));
      }
      if (onPreview) {
        const previewBtn = nodes.get(card.id).node.querySelector(".preview-option");
        if (previewBtn) previewBtn.hidden = state.current === false;
      }
    }
    if (Array.isArray(state.activeActorIds)) {
      clearRemoteDrags({ activeActorIds: state.activeActorIds });
    }
    presenceEl.textContent = (state.people ?? [])
      .map(p => (typeof p === "string" ? p : p?.label))
      .filter(Boolean)
      .join(" · ");
    if (state.revision) {
      summaryEl.textContent = `Base ${state.revision.slice(-7)} · ${state.current ? "Unpublished options" : "Earlier options"}`;
    } else {
      summaryEl.textContent = `${cards.length} design${cards.length === 1 ? "" : "s"} · Draft board`;
    }
    if (!jumpMenu.hidden) renderJumpOptions();
    if (!initialized) reset();
    else if (changed || change || viewport.mode !== "compare") layout();
    else syncPreviews();
    const now = Date.now();
    for (const [cardId, point] of [...remoteDrags]) {
      if (point.expiresAt <= now) {
        remoteDrags.delete(cardId);
        continue;
      }
      const view = nodes.get(cardId);
      if (view && drag?.card?.id !== cardId && viewport.mode !== "compare") {
        place(view, point);
        if (point.w !== undefined || point.h !== undefined) sizeCard(view, point);
      }
    }
    scheduleRemoteDragSweep();
    initialized = true;
    if (!cards.length) status.textContent = "No cards · originals kept";
    else if (conflict) status.textContent = "Moved elsewhere · synced";
    else if (readOnly) status.textContent = "View-only access";
    else if (change || !status.textContent.includes("elsewhere")) {
      status.textContent = saved ? "Saved to project" : "Connected";
    }
    conflict = false;
  }

  function wipeBoard(terminalStatus = null) {
    cancelGesture();
    clearTimeout(focusRestoreTimer);
    focusRestoreTimer = null;
    viewport.selectedCardId = null;
    viewport.interactingCardId = null;
    interactPill.hidden = true;
    conflict = false;
    waiting.length = 0;
    remoteDrags.clear();
    localDimensions.clear();
    pendingDimensions.clear();
    if (remoteDragTimer !== null) {
      clearTimeout(remoteDragTimer);
      remoteDragTimer = null;
    }
    cards = [];
    plane.replaceChildren();
    nodes.clear();
    presenceEl.textContent = "";
    summaryEl.textContent = "";
    emptyState.hidden = true;
    closeJump(false);
    if (terminalStatus !== null) {
      stopped = true;
      clearTimeout(settle);
      if (timer !== null) clearInterval(timer);
      live?.stop();
      const restored = terminalStatus === 4412;
      const mismatched = terminalStatus === 409 || terminalStatus === 4409;
      status.textContent = restored
        ? "Board restored · reopen from EmDash to resync"
        : (mismatched
          ? "Board changed in another tab · reopen from EmDash"
          : "Access removed · check project permissions");
      options.onAccessEnded?.(terminalStatus);
    } else {
      status.textContent = "Disconnected · retrying";
    }
  }

  async function refresh(entry) {
    if (stopped || busy) return;
    busy = true;
    const change = entry?.change;
    try {
      const state = await sync(change);
      if (stopped) return;
      if (change) {
        remoteDrags.delete(change.id);
        const acked = !state?.conflict ? state?.cards?.find(card => card.id === change.id) : null;
        for (let i = waiting.length - 1; i >= 0; i--) {
          const queued = waiting[i];
          if (!queued.rebindDimensions || queued.change.id !== change.id) continue;
          if (!acked || (acked.w === queued.change.w && acked.h === queued.change.h)) {
            waiting.splice(i, 1);
          } else {
            queued.change = { ...queued.change, version: acked.version, x: acked.x, y: acked.y };
          }
        }
        // applyState defers layout during gestures and queued saves. Advance the
        // placement baseline without overwriting the user's in-progress edits.
        if (acked && (drag || waiting.length)) {
          const idx = cards.findIndex(card => card.id === acked.id);
          if (idx !== -1) cards[idx] = acked;
          if (drag?.card?.id === acked.id) {
            const base = drag.resize
              ? { version: acked.version, x: acked.x, y: acked.y }
              : { version: acked.version, w: acked.w, h: acked.h };
            drag.card = drag.resize ? acked : { ...drag.card, ...base };
            if (drag.change) drag.change = { ...drag.change, ...base };
          }
        }
        if (!waiting.some(item => item.change.id === change.id)) {
          pendingDimensions.delete(change.id);
        }
      }
      applyState(state, change);
    } catch (error) {
      if (stopped) return;
      if (error?.code === "FORBIDDEN_READ_ONLY") {
        waiting.length = 0;
        pendingDimensions.clear();
        readOnly = true;
        layout();
        status.textContent = "View-only access";
        return;
      }
      const denied = error?.status === 401 || error?.status === 403 || error?.status === 4401 || error?.status === 4403;
      const mismatched = error?.status === 409 || error?.status === 4409 || error?.status === 4412;
      const terminal = error?.code === "GENERATION_MISMATCH" ? 4412 : error?.status;
      wipeBoard(denied || mismatched ? terminal : null);
    } finally {
      busy = false;
      if (waiting.length) refresh(waiting.shift());
    }
  }

  const onDocumentKeyDown = event => {
    if (stopped) return;
    const tag = event.target?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || event.target?.isContentEditable;
    if ((event.key === "k" || event.key === "K") && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      openJump();
      return;
    }
    if (!typing && event.key === "/") {
      event.preventDefault();
      openJump();
      return;
    }
    if (event.key === "Escape") {
      if (!jumpMenu.hidden) {
        event.preventDefault();
        closeJump(true);
      } else if (viewport.interactingCardId) {
        event.preventDefault();
        exitInteract(true);
      } else if (viewport.mode === "focus" || viewport.mode === "compare") {
        event.preventDefault();
        enterOverview(false);
      }
      return;
    }
    if (!typing && event.code === "Space" && !event.repeat && tag !== "BUTTON") {
      event.preventDefault();
      viewport.spacePan = true;
      syncChrome();
    }
  };
  const onDocumentKeyUp = event => {
    if (event.code === "Space" && viewport.spacePan) {
      viewport.spacePan = false;
      syncChrome();
    }
  };
  const onDocumentPointerDown = event => {
    if (!jumpMenu.hidden && !event.target.closest(".jump-wrap")) {
      closeJump(false);
    }
    if (viewport.interactingCardId && !event.target.closest("article.interacting, [data-interact-pill]")) {
      exitInteract(false);
    }
  };
  const onWindowBlur = () => {
    if (viewport.spacePan) {
      viewport.spacePan = false;
      syncChrome();
    }
    if (stopped || !viewport.interactingCardId) return;
    // Key events cannot bubble out of a sandboxed preview. Wait for the
    // focus change to settle before returning Escape to the board.
    clearTimeout(focusRestoreTimer);
    focusRestoreTimer = setTimeout(() => {
      focusRestoreTimer = null;
      if (stopped || !viewport.interactingCardId) return;
      const frame = nodes.get(viewport.interactingCardId)?.slot.firstElementChild;
      if (frame && document.activeElement === frame) {
        exitInteractBtn.focus({ preventScroll: true });
      }
    }, 0);
  };
  document.addEventListener("keydown", onDocumentKeyDown);
  document.addEventListener("keyup", onDocumentKeyUp);
  document.addEventListener("pointerdown", onDocumentPointerDown);
  window.addEventListener("blur", onWindowBlur);

  const pointers = new Map();
  function clearResizingState() {
    root.classList.remove("resizing");
    drag?.view?.node.classList.remove("resizing-card");
  }
  function cancelGesture() {
    clearResizingState();
    if (drag?.card && drag.change) live?.sendDragEnd(drag.card.id);
    pointers.clear();
    drag = null;
    layout();
  }
  function span() {
    const [a, b] = pointers.values();
    const rect = main.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX) / 2 - rect.left,
      y: (a.clientY + b.clientY) / 2 - rect.top,
      distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  }
  main.oncontextmenu = event => {
    if (!event.target.closest("article.interacting .preview-slot")) {
      event.preventDefault();
    }
  };
  main.onwheel = event => {
    if (viewport.interactingCardId && event.target.closest("article.interacting, [data-interact-pill]")) {
      return;
    }
    event.preventDefault();
    if (drag) return;
    const rect = main.getBoundingClientRect();
    const units = event.deltaMode === 0 ? 1 : 16;
    zoom(Math.exp(-event.deltaY * units * .002), event.clientX - rect.left, event.clientY - rect.top);
  };
  main.onpointerdown = event => {
    if (waiting.length || pointers.size >= 2 || event.target.closest("button, [data-interact-pill]") || event.button !== 0) return;
    if (viewport.interactingCardId && !event.target.closest("article.interacting")) {
      exitInteract(false);
    }
    const resizeHandle = event.target.closest("[data-resize]");
    if (pointers.size === 0 && viewport.interactingCardId && !resizeHandle && event.target.closest("article.interacting .preview-slot")) {
      return;
    }
    pointers.set(event.pointerId, event);
    main.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      // A second finger takes over the camera. Never commit the tentative drag or resize.
      clearResizingState();
      if (drag?.card) {
        if (drag.change) live?.sendDragEnd(drag.card.id);
        place(drag.view, drag.card);
        sizeCard(drag.view, effectiveCardDims(drag.card));
      }
      drag = { pinch: span() };
      return;
    }
    if (resizeHandle) {
      const node = resizeHandle.closest("article");
      const card = viewport.mode !== "compare" && cards.find(item => nodes.get(item.id)?.node === node);
      if (!card) {
        pointers.delete(event.pointerId);
        if (main.hasPointerCapture?.(event.pointerId)) main.releasePointerCapture(event.pointerId);
        return;
      }
      const view = nodes.get(card.id);
      viewport.selectedCardId = card.id;
      syncChrome();
      root.classList.add("resizing");
      view.node.classList.add("resizing-card");
      drag = {
        resize: resizeHandle.dataset.resize,
        view,
        card,
        generation: boardWriterGeneration,
        x: event.clientX,
        y: event.clientY,
        startW: view.w ?? effectiveCardWidth(card),
        startH: view.h ?? cardHeight(effectiveCardDims(card)),
        left: viewport.left,
        top: viewport.top,
      };
      return;
    }
    const node = event.target.closest("article");
    const slotTarget = event.target.closest(".preview-slot");
    const clickedCard = cards.find(item => nodes.get(item.id)?.node === node) ?? null;
    const isTouch = event.pointerType === "touch";
    const panning = readOnly || viewport.panMode || viewport.spacePan || viewport.mode === "compare";
    // On touch, dragging an unselected screen's preview body pans the canvas instead
    // of accidentally flinging screens; dragging .card-head, .screen-bar, or a selected
    // screen moves the screen smoothly.
    const touchPanOnUnselectedBody = isTouch && Boolean(slotTarget) &&
      Boolean(clickedCard) && viewport.selectedCardId !== clickedCard.id;
    const card = (!panning && !touchPanOnUnselectedBody) ? clickedCard : null;
    drag = {
      view: card && nodes.get(card.id),
      card,
      clickedCardId: clickedCard?.id ?? null,
      tapCardId: slotTarget ? clickedCard?.id ?? null : null,
      generation: boardWriterGeneration,
      x: event.clientX,
      y: event.clientY,
      left: viewport.left,
      top: viewport.top,
    };
  };
  main.onpointermove = event => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, event);
    if (drag.pinch) {
      const prev = drag.pinch;
      const next = drag.pinch = span();
      zoom(next.distance / prev.distance, prev.x, prev.y, next.x - prev.x, next.y - prev.y);
      return;
    }
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (drag.resize) {
      const nextW = clampViewportWidth(drag.startW + dx / viewport.scale);
      const nextH = drag.resize === "se"
        ? clampViewportHeight(drag.startH + dy / viewport.scale)
        : drag.startH;
      drag.change = {
        id: drag.card.id,
        version: drag.card.version,
        x: drag.card.x,
        y: drag.card.y,
        w: nextW,
        h: nextH,
      };
      sizeCard(drag.view, drag.change);
      if (live && !readOnly) {
        const now = performance.now();
        if (now - lastDragSentAt >= DRAG_BROADCAST_INTERVAL_MS) {
          lastDragSentAt = now;
          live.sendDrag(drag.card.id, drag.card.x, drag.card.y, nextW, nextH);
        }
      }
      return;
    }
    if (Math.hypot(dx, dy) < 5 && !drag.change && drag.card) return;
    if (!drag.card) {
      viewport.left = drag.left + dx;
      viewport.top = drag.top + dy;
      camera();
    } else {
      const { id, version, x, y, w, h } = drag.card;
      drag.change = {
        id,
        version,
        x: x + dx / viewport.scale,
        y: y + dy / viewport.scale,
        ...(w !== undefined && { w }),
        ...(h !== undefined && { h }),
      };
      place(drag.view, drag.change);
      if (live && !readOnly) {
        const now = performance.now();
        if (now - lastDragSentAt >= DRAG_BROADCAST_INTERVAL_MS) {
          lastDragSentAt = now;
          live.sendDrag(id, drag.change.x, drag.change.y, w, h);
        }
      }
    }
  };
  main.onpointercancel = main.onlostpointercapture = event => {
    if (pointers.has(event.pointerId)) cancelGesture();
  };
  main.onpointerup = event => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) {
      clearResizingState();
      const [remaining] = pointers.values();
      drag = { x: remaining.clientX, y: remaining.clientY, left: viewport.left, top: viewport.top };
      return;
    }
    clearResizingState();
    const { change, generation, resize: wasResize, clickedCardId, tapCardId, x: startX, y: startY } = drag;
    drag = null;
    if (wasResize) {
      if (change) {
        if (readOnly) {
          localDimensions.set(change.id, { w: change.w, h: change.h });
          syncPreviews();
          return;
        }
        if (generation !== null && boardWriterGeneration !== null && generation !== boardWriterGeneration) {
          wipeBoard(4412);
          return;
        }
        pendingDimensions.set(change.id, { w: change.w, h: change.h });
        live?.sendDragEnd(change.id, change.x, change.y, change.w, change.h);
        submit(change, { rebindDimensions: true });
      }
      return;
    }
    const movedDist = Math.hypot(event.clientX - startX, event.clientY - startY);
    if (!change && movedDist < 8) {
      if (clickedCardId) {
        if (viewport.selectedCardId !== clickedCardId) {
          viewport.selectedCardId = clickedCardId;
          syncChrome();
        }
        if (tapCardId) {
          const now = Date.now();
          if (lastSlotTap &&
              lastSlotTap.cardId === tapCardId &&
              now - lastSlotTap.at <= DOUBLE_TAP_WINDOW_MS &&
              Math.hypot(event.clientX - lastSlotTap.x, event.clientY - lastSlotTap.y) <= DOUBLE_TAP_MAX_DIST) {
            lastSlotTap = null;
            enterInteract(tapCardId);
            return;
          }
          lastSlotTap = { cardId: tapCardId, x: event.clientX, y: event.clientY, at: now };
        }
        return;
      }
      if (viewport.selectedCardId || viewport.interactingCardId) {
        viewport.selectedCardId = null;
        if (viewport.interactingCardId) exitInteract(false);
        else syncChrome();
      }
      return;
    }
    if (change) {
      if (generation !== null && boardWriterGeneration !== null && generation !== boardWriterGeneration) {
        wipeBoard(4412);
        return;
      }
      live?.sendDragEnd(change.id, change.x, change.y, change.w, change.h);
      submit(change);
    }
  };
  window.addEventListener("resize", invalidateSize);
  const resize = new ResizeObserver(() => {
    invalidateSize();
    if (initialized && !drag && viewport.mode === "compare") layout();
  });
  resize.observe(main);
  if (typeof sync?.connect === "function") {
    live = sync.connect({
      onState(state) {
        applyState(state, null);
      },
      onDrag(frame) {
        if (stopped || viewport.mode === "compare") return;
        const view = nodes.get(frame.cardId);
        if (!view || drag?.card?.id === frame.cardId) return;
        if (frame.type === "drag") {
          remoteDrags.set(frame.cardId, {
            x: frame.x,
            y: frame.y,
            ...(frame.w !== undefined && { w: frame.w }),
            ...(frame.h !== undefined && { h: frame.h }),
            actorId: frame.actorId ?? null,
            expiresAt: Date.now() + REMOTE_DRAG_TTL_MS,
          });
          place(view, { x: frame.x, y: frame.y });
          if (frame.w !== undefined || frame.h !== undefined) sizeCard(view, frame);
          scheduleRemoteDragSweep();
        } else {
          remoteDrags.delete(frame.cardId);
          scheduleRemoteDragSweep();
          const committed = cards.find(c => c.id === frame.cardId);
          if (committed) {
            place(view, committed);
            sizeCard(view, effectiveCardDims(committed));
          }
        }
      },
      onPresence(frame) {
        if (stopped) return;
        clearRemoteDrags({
          actorIds: frame?.disconnectedActorIds,
          activeActorIds: frame?.activeActorIds,
        });
      },
      onAccessEnded(code) {
        if (!stopped) wipeBoard(code);
      },
      onDisconnected() {
        if (stopped) return;
        clearRemoteDrags({ all: true });
        if (initialized) status.textContent = "Disconnected · retrying";
      },
    });
  } else {
    timer = setInterval(() => refresh(), options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    refresh();
  }
  return () => {
    stopped = true;
    waiting.length = 0;
    remoteDrags.clear();
    pendingDimensions.clear();
    if (remoteDragTimer !== null) {
      clearTimeout(remoteDragTimer);
      remoteDragTimer = null;
    }
    clearTimeout(settle);
    clearTimeout(focusRestoreTimer);
    focusRestoreTimer = null;
    resize.disconnect();
    if (timer !== null) clearInterval(timer);
    live?.stop();
    document.removeEventListener("keydown", onDocumentKeyDown);
    document.removeEventListener("keyup", onDocumentKeyUp);
    document.removeEventListener("pointerdown", onDocumentPointerDown);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("resize", invalidateSize);
    root.replaceChildren();
  };
}

/**
 * Opt-in board WebSocket transport client with 650ms HTTP polling default/fallback,
 * no duplicate sync on initial open, exact sinceSeq=0 reconnect replay, backoff + jitter,
 * and terminal stop on access revocation.
 */
export function createBoardTransportClient({
  mode = "polling",
  wsUrl = null,
  poll = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  keepaliveIntervalMs = DEFAULT_KEEPALIVE_INTERVAL_MS,
  reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  maxWsFailuresBeforeFallback = 2,
  pingMessage = "ping",
  pongMessage = "pong",
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES,
  WebSocketCtor = globalThis.WebSocket,
  setTimer = globalThis.setTimeout,
  clearTimer = globalThis.clearTimeout,
  random = Math.random,
  onSnapshot = () => {},
  onReplay = () => {},
  onEvent = () => {},
  onDrag = () => {},
  onPresence = () => {},
  onAck = () => {},
  onError = () => {},
  onPollState = () => {},
  onStatus = () => {},
  onRevoked = () => {},
} = {}) {
  if (!["polling", "websocket", "auto"].includes(mode)) throw new Error("INVALID_TRANSPORT_MODE");
  if ((mode === "polling" || mode === "auto") && typeof poll !== "function") throw new Error("MISSING_POLL_HANDLER");
  if ((mode === "websocket" || mode === "auto") && typeof wsUrl !== "string") throw new Error("MISSING_WS_URL");

  let state = "idle";
  let activeTransport = mode === "polling" ? "polling" : "websocket";
  let socket = null;
  let hasSyncedOnce = false;
  let syncedThisSocket = false;
  let lastSeq = null;
  let reconnectAttempt = 0;
  let consecutiveSyncFailures = 0;
  let reconnectTimer = null;
  let keepaliveTimer = null;
  let pollTimer = null;
  let syncRetryTimer = null;
  let syncRetryAttempt = 0;
  let resyncInFlight = false;
  let pollInFlight = false;
  let paused = false;
  let syncFramesSent = 0;
  let pingsSent = 0;
  let pongsReceived = 0;

  function clearAllTimers() {
    if (reconnectTimer !== null) { clearTimer(reconnectTimer); reconnectTimer = null; }
    if (keepaliveTimer !== null) { clearTimer(keepaliveTimer); keepaliveTimer = null; }
    if (pollTimer !== null) { clearTimer(pollTimer); pollTimer = null; }
    if (syncRetryTimer !== null) { clearTimer(syncRetryTimer); syncRetryTimer = null; }
  }

  function requestResync({ delayed = false } = {}) {
    if (state !== "open" || paused || !socket) return;
    const sinceSeq = Number.isInteger(lastSeq) && lastSeq >= 0 ? lastSeq : 0;
    if (!delayed) {
      if (resyncInFlight) return;
      if (syncRetryTimer !== null) { clearTimer(syncRetryTimer); syncRetryTimer = null; }
      resyncInFlight = true;
      const sent = sendFrame({ type: "sync", sinceSeq });
      if (!sent.ok) resyncInFlight = false;
      return;
    }
    if (syncRetryTimer !== null) return;
    const delayMs = computeBackoffDelay(syncRetryAttempt++, reconnectBaseMs, reconnectMaxMs, random);
    syncRetryTimer = setTimer(() => {
      syncRetryTimer = null;
      if (state !== "open" || paused || !socket) return;
      resyncInFlight = true;
      const targetSeq = Number.isInteger(lastSeq) && lastSeq >= 0 ? lastSeq : 0;
      const sent = sendFrame({ type: "sync", sinceSeq: targetSeq });
      if (!sent.ok) resyncInFlight = false;
    }, delayMs);
  }

  function setStatus(nextState, detail = {}) {
    state = nextState;
    onStatus({ state, transport: activeTransport, lastSeq, ...detail });
  }

  function revoke(detail) {
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try { prev.close(1000, "Revoked"); } catch { /* ignore */ }
    }
    setStatus("revoked", detail);
    onRevoked(detail);
  }

  function scheduleKeepalive() {
    if (keepaliveTimer !== null) { clearTimer(keepaliveTimer); keepaliveTimer = null; }
    if (paused || state !== "open" || keepaliveIntervalMs <= 0) return;
    keepaliveTimer = setTimer(() => {
      keepaliveTimer = null;
      if (paused || state !== "open" || !socket) return;
      try { socket.send(pingMessage); pingsSent++; } catch { /* close handles reconnect */ }
      scheduleKeepalive();
    }, keepaliveIntervalMs);
  }

  function sendFrame(payload) {
    if (!socket || state !== "open") return { ok: false, code: "NOT_CONNECTED" };
    if (hasPreviewKey(payload)) throw new Error("PERSISTED_PREVIEW_FORBIDDEN");
    const encoded = JSON.stringify(payload);
    const bytes = textEncoder.encode(encoded).byteLength;
    if (bytes > maxPayloadBytes) return { ok: false, code: "PAYLOAD_TOO_LARGE", bytes, maxBytes: maxPayloadBytes };
    socket.send(encoded);
    if (payload.type === "sync") syncFramesSent++;
    return { ok: true, bytes };
  }

  function validCards(cards) {
    return Array.isArray(cards) && cards.every(card => typeof card?.id === "string" && card.id.length > 0);
  }

  // An upgrade alone does not establish usable board state on this socket.
  function markSynced() {
    syncedThisSocket = true;
    hasSyncedOnce = true;
    consecutiveSyncFailures = 0;
    reconnectAttempt = 0;
    resyncInFlight = false;
    syncRetryAttempt = 0;
    if (syncRetryTimer !== null) { clearTimer(syncRetryTimer); syncRetryTimer = null; }
  }

  function handleIncoming(raw) {
    if (state === "stopped" || state === "revoked") return;
    if (raw === pongMessage) { pongsReceived++; return; }
    let msg;
    try { msg = typeof raw === "string" ? JSON.parse(raw) : JSON.parse(String(raw)); } catch {
      onError({ code: "INVALID_SERVER_JSON" });
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "pong") { pongsReceived++; return; }
    if (msg.type === "snapshot") {
      if (!Number.isSafeInteger(msg.seq) || msg.seq < 0 || !validCards(msg.cards)) return;
      lastSeq = msg.seq;
      markSynced();
      onSnapshot(msg);
      return;
    }
    if (msg.type === "replay") {
      // A replay needs a baseline. Validate the entire range before advancing the cursor.
      const { fromSeq, latestSeq, events } = msg;
      if (!hasSyncedOnce || !Number.isSafeInteger(fromSeq) || fromSeq < 0 || fromSeq > lastSeq ||
          !Number.isSafeInteger(latestSeq) || latestSeq < lastSeq ||
          (msg.cards !== undefined && !validCards(msg.cards)) ||
          !Array.isArray(events) || events.length !== latestSeq - fromSeq ||
          !events.every((ev, i) => ev?.seq === fromSeq + i + 1)) return;
      for (const ev of events) {
        if (ev.seq <= lastSeq) continue;
        lastSeq = ev.seq;
        onEvent(ev, { replayed: true });
      }
      markSynced();
      onReplay(msg);
      return;
    }
    if (msg.type === "event") {
      const seq = Number.isInteger(msg.seq)
        ? msg.seq
        : (Number.isInteger(msg.event?.seq) ? msg.event.seq : null);
      if (seq !== null) {
        if (lastSeq !== null && seq <= lastSeq) return;
        if (lastSeq !== null && seq > lastSeq + 1) {
          requestResync({ delayed: false });
          return;
        }
        lastSeq = seq;
      }
      onEvent(msg.event ?? msg, { replayed: false });
      return;
    }
    if (msg.type === "ack") {
      const seq = Number.isInteger(msg.seq) ? msg.seq : null;
      const hasGap = seq !== null && lastSeq !== null && (msg.conflict ? seq > lastSeq : seq > lastSeq + 1);
      if (!hasGap && seq !== null) lastSeq = Math.max(lastSeq ?? 0, seq);
      onAck(msg);
      if (hasGap) requestResync({ delayed: false });
      return;
    }
    if (msg.type === "drag" || msg.type === "drag_end") { onDrag(msg); return; }
    if (msg.type === "presence") { onPresence(msg); return; }
    if (msg.type === "error") {
      if (msg.code === "ACCESS_REVOKED" || msg.code === "BOARD_SCOPE_MISMATCH" || msg.code === "GENERATION_MISMATCH") {
        const status = msg.code === "GENERATION_MISMATCH"
          ? 4412
          : (msg.code === "BOARD_SCOPE_MISMATCH" ? 409 : 403);
        revoke({
          code: msg.code,
          status,
          ...(msg.reauthRequired && { reauthRequired: true }),
          ...(msg.writerGeneration !== undefined && { writerGeneration: msg.writerGeneration }),
        });
        return;
      }
      if (msg.code === "UPSTREAM_UNAVAILABLE" && msg.retryable && !msg.clientOpId) {
        resyncInFlight = false;
        requestResync({ delayed: true });
      }
      onError(msg);
    }
  }

  function startPolling(reason = "polling") {
    if (state === "stopped" || state === "revoked") return;
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try { prev.close(1000, "Fallback to polling"); } catch { /* ignore */ }
    }
    activeTransport = "polling";
    setStatus("polling", { reason });
    void runPollCycle();
  }

  async function runPollCycle(change) {
    if (state === "stopped" || state === "revoked" || paused || activeTransport !== "polling") return;
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const data = await poll(change);
      if (state === "stopped" || state === "revoked") return;
      onPollState(data);
    } catch (err) {
      if (state === "stopped" || state === "revoked") return;
      if (err?.status === 401 || err?.status === 403 || err?.status === 409 || err?.status === 4412) {
        const isGen = err?.code === "GENERATION_MISMATCH" || err?.status === 4412;
        const code = isGen
          ? "GENERATION_MISMATCH"
          : (err.status === 409 ? "BOARD_SCOPE_MISMATCH" : "ACCESS_REVOKED");
        revoke({
          code,
          status: isGen ? 4412 : err.status,
          ...(isGen && { reauthRequired: true }),
          ...(err?.writerGeneration !== undefined && { writerGeneration: err.writerGeneration }),
        });
        return;
      }
      onError({ code: "POLL_ERROR", error: err });
    } finally {
      pollInFlight = false;
      if (state === "polling" && !paused && activeTransport === "polling") {
        pollTimer = setTimer(() => { pollTimer = null; void runPollCycle(); }, pollIntervalMs);
      }
    }
  }

  function scheduleReconnect(closeCode = null) {
    if (state === "stopped" || state === "revoked" || paused || reconnectTimer !== null) return;
    const delayMs = computeBackoffDelay(reconnectAttempt, reconnectBaseMs, reconnectMaxMs, random);
    reconnectAttempt++;
    setStatus("connecting", { reconnect: hasSyncedOnce, delayMs, closeCode });
    reconnectTimer = setTimer(() => { reconnectTimer = null; openWebSocket(); }, delayMs);
  }

  function recordSyncFailure(reason) {
    consecutiveSyncFailures++;
    if (mode === "auto" && consecutiveSyncFailures >= maxWsFailuresBeforeFallback) {
      startPolling(reason);
      return true;
    }
    return false;
  }

  function openWebSocket() {
    if (state === "stopped" || state === "revoked" || paused) return;
    if (typeof WebSocketCtor !== "function") {
      if (mode === "auto") { startPolling("websocket_unsupported"); return; }
      onError({ code: "WEBSOCKET_UNSUPPORTED" });
      return;
    }
    activeTransport = "websocket";
    const isReconnect = hasSyncedOnce;
    const url = buildWebSocketUrl(wsUrl, isReconnect);
    setStatus("connecting", { reconnect: isReconnect, attempt: reconnectAttempt });

    let ws;
    try { ws = new WebSocketCtor(url); } catch {
      if (!recordSyncFailure("websocket_construct_failed")) scheduleReconnect();
      return;
    }
    socket = ws;
    syncedThisSocket = false;
    let opened = false;

    ws.addEventListener("open", () => {
      if (socket !== ws || state === "stopped" || state === "revoked") return;
      opened = true;
      resyncInFlight = false;
      syncRetryAttempt = 0;
      if (syncRetryTimer !== null) { clearTimer(syncRetryTimer); syncRetryTimer = null; }
      setStatus("open", { reconnect: isReconnect });
      // Initial open sends no duplicate sync; explicit reconnect sends exact lastSeq (including 0).
      if (isReconnect && Number.isInteger(lastSeq) && lastSeq >= 0) {
        resyncInFlight = true;
        const sent = sendFrame({ type: "sync", sinceSeq: lastSeq });
        if (!sent.ok) resyncInFlight = false;
      }
      scheduleKeepalive();
    });

    ws.addEventListener("message", event => {
      if (socket === ws) handleIncoming(event.data);
    });

    ws.addEventListener("close", event => {
      if (socket !== ws) return;
      socket = null;
      resyncInFlight = false;
      if (keepaliveTimer !== null) { clearTimer(keepaliveTimer); keepaliveTimer = null; }
      if (syncRetryTimer !== null) { clearTimer(syncRetryTimer); syncRetryTimer = null; }
      if (state === "stopped" || state === "revoked") return;
      const code = event?.code ?? 1006;
      const reason = event?.reason ?? "";
      if (REVOCATION_CLOSE_CODES.has(code)) {
        const status = code === 4412 ? 4412 : (code === 4409 ? 409 : 403);
        revoke({ code, reason, status });
        return;
      }
      if (!syncedThisSocket && recordSyncFailure(opened ? "websocket_sync_failed" : "websocket_upgrade_failed")) return;
      if (paused) { setStatus("paused", { closeCode: code }); return; }
      scheduleReconnect(code);
    });

    ws.addEventListener("error", () => {});
  }

  function start() {
    if (state !== "idle") return;
    paused = false;
    if (mode === "polling") startPolling("configured_polling");
    else openWebSocket();
  }

  function pause({ closeSocket = false } = {}) {
    if (state === "stopped" || state === "revoked") return;
    paused = true;
    clearAllTimers();
    if (closeSocket && socket) {
      const prev = socket;
      socket = null;
      try { prev.close(1001, "Backgrounded"); } catch { /* ignore */ }
    }
    setStatus("paused");
  }

  function resume() {
    if (state === "stopped" || state === "revoked" || !paused) return;
    paused = false;
    if (activeTransport === "polling") {
      setStatus("polling", { reason: "resumed" });
      void runPollCycle();
      return;
    }
    if (socket && socket.readyState === 1) {
      setStatus("open", { resumed: true });
      try { socket.send(pingMessage); pingsSent++; } catch { /* reconnect on close */ }
      scheduleKeepalive();
      return;
    }
    openWebSocket();
  }

  function stop() {
    if (state === "stopped") return;
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try { prev.close(1000, "Client stopped"); } catch { /* ignore */ }
    }
    setStatus("stopped");
  }

  return {
    start, pause, resume, stop,
    send: sendFrame,
    pollNow: change => runPollCycle(change),
    get state() { return state; },
    get activeTransport() { return activeTransport; },
    get lastSeq() { return lastSeq; },
    get stats() {
      return {
        state, activeTransport, hasSyncedOnce, lastSeq,
        syncFramesSent, pingsSent, pongsReceived, reconnectAttempt,
      };
    },
  };
}

// Fetch board state and hydrate preview documents for initial and newly added cards.
export function connectBoard(endpoint, options = {}) {
  const documents = new Map();
  let currentWriterGeneration = Number.isInteger(options.writerGeneration) && options.writerGeneration >= 1
    ? options.writerGeneration
    : null;
  const docKey = card => (card.revisionId ? `${card.id}@${card.revisionId}` : card.id);

  function generationMismatchError(nextGen) {
    return Object.assign(new Error("Board unavailable"), {
      status: 409,
      code: "GENERATION_MISMATCH",
      reauthRequired: true,
      writerGeneration: nextGen,
      receivedGeneration: currentWriterGeneration,
    });
  }

  function noteGeneration(state) {
    if (Number.isInteger(state?.writerGeneration) && state.writerGeneration >= 1) {
      if (currentWriterGeneration !== null && state.writerGeneration !== currentWriterGeneration) {
        throw generationMismatchError(state.writerGeneration);
      }
      currentWriterGeneration = state.writerGeneration;
    }
  }

  async function requestState(change, includePreviews) {
    const payload = { change, includePreviews };
    if (options.target !== undefined) payload.target = options.target;
    if (change !== undefined && currentWriterGeneration !== null) {
      payload.writerGeneration = currentWriterGeneration;
    }
    const response = await fetch(endpoint, {
      method: "POST", mode: "same-origin", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw Object.assign(new Error("Board unavailable"), {
        status: response.status,
        code: data?.error,
        ...(data?.reauthRequired && { reauthRequired: true }),
        ...(data?.writerGeneration !== undefined && { writerGeneration: data.writerGeneration }),
      });
    }
    const data = await response.json();
    noteGeneration(data);
    return data;
  }

  function hydrateCachedPreviews(cards) {
    const liveKeys = new Set();
    for (const card of cards) {
      const key = docKey(card);
      liveKeys.add(key);
      if (card.preview) documents.set(key, card.preview);
      card.preview = documents.get(key);
      if (!card.preview) return false;
    }
    for (const key of documents.keys()) {
      if (!liveKeys.has(key)) documents.delete(key);
    }
    return true;
  }

  async function httpSync(change) {
    try {
      const initialInclude = documents.size === 0;
      let state = await requestState(change, initialInclude);
      const missing = state.cards.some(card => !card.preview && !documents.has(docKey(card)));
      if (missing && !initialInclude) {
        state = await requestState(undefined, true);
      }
      if (!hydrateCachedPreviews(state.cards)) throw new Error("Missing preview");
      options.onState?.(state);
      return state;
    } catch (error) {
      if (error?.code !== "FORBIDDEN_READ_ONLY") documents.clear();
      throw error;
    }
  }

  const mode = options.transport ?? "polling";
  if (mode === "polling" || !options.wsUrl) {
    return httpSync;
  }

  let client = null;
  let latestState = null;
  let opSeq = 0;
  let activeEmit = null;
  const pendingAcks = new Map();
  const metadataRefreshIntervalMs = options.metadataRefreshIntervalMs ?? DEFAULT_METADATA_REFRESH_INTERVAL_MS;
  const hydrationRetryBaseMs = options.hydrationRetryBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const hydrationRetryMaxMs = options.hydrationRetryMaxMs ?? DEFAULT_RECONNECT_MAX_MS;

  function rejectPending(error) {
    for (const entry of pendingAcks.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pendingAcks.clear();
  }

  function isNewerVersion(candidateVersion, currentVersion) {
    if (!Number.isInteger(candidateVersion)) return false;
    if (!Number.isInteger(currentVersion)) return true;
    return candidateVersion > currentVersion;
  }

  function mergeCardPositions(targetCards, referenceCards) {
    if (!Array.isArray(referenceCards) || !referenceCards.length) return targetCards;
    const byId = new Map(referenceCards.map(c => [c.id, c]));
    return targetCards.map(card => {
      const ref = byId.get(card.id);
      if (ref && isNewerVersion(ref.version, card.version)) {
        const { w: _w, h: _h, ...base } = card;
        return {
          ...base,
          x: ref.x,
          y: ref.y,
          ...(ref.w !== undefined && { w: ref.w }),
          ...(ref.h !== undefined && { h: ref.h }),
          version: ref.version,
        };
      }
      return card;
    });
  }

  function applyCardToList(cardsList, updatedCard, { force = false } = {}) {
    if (!Array.isArray(cardsList) || !updatedCard) return cardsList;
    return cardsList.map(card => {
      if (card.id !== updatedCard.id) return card;
      if (!force && !isNewerVersion(updatedCard.version, card.version) && card.version !== updatedCard.version) {
        return card;
      }
      const { w: _w, h: _h, ...base } = card;
      return {
        ...base,
        x: updatedCard.x,
        y: updatedCard.y,
        ...(updatedCard.w !== undefined && { w: updatedCard.w }),
        ...(updatedCard.h !== undefined && { h: updatedCard.h }),
        version: updatedCard.version,
      };
    });
  }

  function applyCardUpdate(updatedCard, conflict = false, { force = false } = {}) {
    if (!latestState || !updatedCard) return latestState;
    const cards = applyCardToList(latestState.cards, updatedCard, { force });
    latestState = { ...latestState, cards, conflict };
    options.onState?.(latestState);
    return latestState;
  }

  const sync = async change => {
    if (change && client?.activeTransport === "websocket" && client?.state === "open") {
      const clientOpId = `op-${++opSeq}`;
      const sent = client.send({
        type: "move",
        cardId: change.id,
        x: change.x,
        y: change.y,
        ...(change.w !== undefined && { w: change.w }),
        ...(change.h !== undefined && { h: change.h }),
        version: change.version,
        clientOpId,
        ...(currentWriterGeneration !== null && { writerGeneration: currentWriterGeneration }),
      });
      if (!sent.ok) {
        return httpSync(change);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingAcks.delete(clientOpId);
          reject(new Error("Move timed out"));
        }, 10_000);
        pendingAcks.set(clientOpId, { resolve, reject, timer });
      });
    }
    const state = await httpSync(change);
    if (!change && latestState) {
      const merged = {
        ...state,
        cards: mergeCardPositions(state.cards, latestState.cards),
      };
      latestState = merged;
      activeEmit?.(merged);
      return merged;
    }
    return state;
  };

  sync.connect = handlers => {
    let stopped = false;
    let hydrationGen = 0;
    let hydrating = false;
    let bufferedEvents = [];
    let bufferedPeople = null;
    let bufferedActiveActorIds = null;
    let bufferedRole = null;
    let hydrationRetryTimer = null;
    let hydrationRetryAttempt = 0;
    let metadataTimer = null;
    let metadataInFlight = false;

    const emit = state => { if (!stopped) handlers.onState(state); };
    activeEmit = emit;

    function clearConnectTimers() {
      if (hydrationRetryTimer !== null) {
        clearTimeout(hydrationRetryTimer);
        hydrationRetryTimer = null;
      }
      if (metadataTimer !== null) {
        clearTimeout(metadataTimer);
        metadataTimer = null;
      }
    }

    function terminateAccess(status) {
      if (stopped) return;
      stopped = true;
      clearConnectTimers();
      client?.stop();
      documents.clear();
      latestState = null;
      rejectPending(Object.assign(new Error("Access removed"), { status }));
      handlers.onAccessEnded(status);
    }

    async function hydrateStateWithPreviews(state, gen, { preserveBuffers = false } = {}) {
      const missing = state.cards.some(card => !card.preview && !documents.has(docKey(card)));
      let merged = state;
      if (missing) {
        const hydrated = await requestState(undefined, true);
        if (stopped || gen !== hydrationGen) return null;
        for (const card of hydrated.cards) {
          if (card.preview) documents.set(docKey(card), card.preview);
        }
        merged = {
          ...state,
          ...hydrated,
          cards: mergeCardPositions(hydrated.cards, state.cards),
        };
      } else {
        merged = {
          ...state,
          cards: state.cards.map(card => ({ ...card, preview: documents.get(docKey(card)) })),
        };
      }
      if (!hydrateCachedPreviews(merged.cards)) throw new Error("Missing preview");
      if (stopped || gen !== hydrationGen) return null;

      if (preserveBuffers) {
        let finalCards = merged.cards;
        for (const ev of bufferedEvents) {
          const evCard = ev?.payload?.card;
          if (evCard) finalCards = applyCardToList(finalCards, evCard);
        }
        merged = {
          ...merged,
          cards: finalCards,
          ...(bufferedPeople !== null && { people: bufferedPeople }),
          ...(bufferedActiveActorIds !== null && { activeActorIds: bufferedActiveActorIds }),
          ...(bufferedRole !== null && { role: bufferedRole }),
        };
        hydrating = false;
        bufferedEvents = [];
        bufferedPeople = null;
        bufferedActiveActorIds = null;
        bufferedRole = null;
        hydrationRetryAttempt = 0;
      }

      latestState = merged;
      options.onState?.(merged);
      emit(merged);
      return merged;
    }

    function runSnapshotHydration(baseState, gen) {
      void hydrateStateWithPreviews(baseState, gen, { preserveBuffers: true }).catch(err => {
        if (stopped || gen !== hydrationGen) return;
        if (err?.status === 401 || err?.status === 403 || err?.status === 409 || err?.status === 4412) {
          terminateAccess(err?.code === "GENERATION_MISMATCH" ? 4412 : err.status);
          return;
        }
        handlers.onDisconnected?.();
        if (hydrationRetryTimer !== null) return;
        const delayMs = computeBackoffDelay(
          hydrationRetryAttempt++,
          hydrationRetryBaseMs,
          hydrationRetryMaxMs,
          Math.random,
        );
        hydrationRetryTimer = setTimeout(() => {
          hydrationRetryTimer = null;
          if (stopped || gen !== hydrationGen) return;
          runSnapshotHydration(baseState, gen);
        }, delayMs);
      });
    }

    async function refreshAuthoritativeMetadata() {
      if (stopped || hydrating || metadataInFlight) return;
      if (!client || client.activeTransport !== "websocket" || client.state !== "open") return;
      metadataInFlight = true;
      try {
        const initialInclude = documents.size === 0;
        let state = await requestState(undefined, initialInclude);
        if (stopped || hydrating) return;
        const missing = state.cards.some(card => !card.preview && !documents.has(docKey(card)));
        if (missing && !initialInclude) {
          state = await requestState(undefined, true);
          if (stopped || hydrating) return;
        }
        if (!hydrateCachedPreviews(state.cards)) return;
        const merged = {
          ...state,
          cards: mergeCardPositions(state.cards, latestState?.cards),
          ...(latestState?.activeActorIds && { activeActorIds: latestState.activeActorIds }),
        };
        latestState = merged;
        options.onState?.(merged);
        emit(merged);
      } catch (err) {
        if (stopped) return;
        if (err?.status === 401 || err?.status === 403 || err?.status === 409 || err?.status === 4412) {
          terminateAccess(err?.code === "GENERATION_MISMATCH" ? 4412 : err.status);
        }
      } finally {
        metadataInFlight = false;
      }
    }

    function scheduleMetadataRefresh() {
      if (metadataTimer !== null) {
        clearTimeout(metadataTimer);
        metadataTimer = null;
      }
      if (stopped || metadataRefreshIntervalMs <= 0) return;
      metadataTimer = setTimeout(() => {
        metadataTimer = null;
        if (stopped) return;
        void refreshAuthoritativeMetadata().finally(() => {
          if (!stopped && client?.activeTransport === "websocket") {
            scheduleMetadataRefresh();
          }
        });
      }, metadataRefreshIntervalMs);
    }

    client = createBoardTransportClient({
      mode,
      wsUrl: options.wsUrl,
      poll: httpSync,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      onSnapshot(frame) {
        try {
          noteGeneration(frame);
        } catch {
          terminateAccess(4412);
          return;
        }
        if (hydrationRetryTimer !== null) {
          clearTimeout(hydrationRetryTimer);
          hydrationRetryTimer = null;
        }
        const gen = ++hydrationGen;
        hydrating = true;
        bufferedEvents = [];
        bufferedPeople = null;
        bufferedActiveActorIds = null;
        bufferedRole = null;
        hydrationRetryAttempt = 0;
        const next = {
          boardId: frame.boardId,
          cards: frame.cards ?? [],
          proposals: frame.proposals ?? latestState?.proposals ?? [],
          people: frame.people ?? [],
          ...(Array.isArray(frame.activeActorIds) && { activeActorIds: frame.activeActorIds }),
          role: frame.role,
          saved: true,
          current: true,
          conflict: false,
        };
        runSnapshotHydration(next, gen);
        scheduleMetadataRefresh();
      },
      onEvent(ev) {
        if (hydrating || !latestState) {
          bufferedEvents.push(ev);
          return;
        }
        const card = ev?.payload?.card;
        if (card) {
          emit(applyCardUpdate(card, false));
        }
      },
      onReplay(frame) {
        try {
          noteGeneration(frame);
        } catch {
          terminateAccess(4412);
          return;
        }
        if (hydrating || !latestState) {
          if (frame.people) bufferedPeople = frame.people;
          if (Array.isArray(frame.activeActorIds)) bufferedActiveActorIds = frame.activeActorIds;
          if (frame.role) bufferedRole = frame.role;
          return;
        }
        const nextCards = Array.isArray(frame.cards)
          ? mergeCardPositions(frame.cards, latestState.cards)
          : latestState.cards;
        const nextState = {
          ...latestState,
          cards: nextCards,
          proposals: frame.proposals ?? latestState.proposals,
          people: frame.people ?? latestState.people,
          ...(Array.isArray(frame.activeActorIds) && { activeActorIds: frame.activeActorIds }),
          ...(frame.role && { role: frame.role }),
        };
        const missingPreview = nextState.cards.some(card => !card.preview && !documents.has(docKey(card)));
        if (missingPreview) {
          const gen = ++hydrationGen;
          hydrating = true;
          bufferedEvents = [];
          bufferedPeople = null;
          bufferedActiveActorIds = null;
          bufferedRole = null;
          hydrationRetryAttempt = 0;
          runSnapshotHydration(nextState, gen);
        } else {
          const hydratedCards = nextState.cards.map(card => ({
            ...card,
            preview: card.preview ?? documents.get(docKey(card)),
          }));
          latestState = { ...nextState, cards: hydratedCards };
          options.onState?.(latestState);
          emit(latestState);
        }
        scheduleMetadataRefresh();
      },
      onPresence(frame) {
        if (!stopped) handlers.onPresence?.(frame);
        if (hydrating || !latestState) {
          bufferedPeople = frame.people ?? [];
          if (Array.isArray(frame.activeActorIds)) bufferedActiveActorIds = frame.activeActorIds;
          return;
        }
        latestState = {
          ...latestState,
          people: frame.people ?? [],
          ...(Array.isArray(frame.activeActorIds) && { activeActorIds: frame.activeActorIds }),
        };
        options.onState?.(latestState);
        emit(latestState);
      },
      onAck(frame) {
        const pending = frame.clientOpId ? pendingAcks.get(frame.clientOpId) : null;
        if (pending) {
          clearTimeout(pending.timer);
          pendingAcks.delete(frame.clientOpId);
        }
        const updatedCard = frame.conflict ? frame.card : frame.event?.payload?.card;
        if ((hydrating || !latestState) && updatedCard && !frame.conflict) {
          bufferedEvents.push({ payload: { card: updatedCard } });
        }
        const next = updatedCard
          ? applyCardUpdate(updatedCard, Boolean(frame.conflict), { force: Boolean(frame.conflict) })
          : latestState;
        if (pending) {
          if (next) pending.resolve(next);
          else httpSync().then(pending.resolve, pending.reject);
        } else if (next) {
          emit(next);
        }
      },
      onDrag(frame) {
        if (!stopped) handlers.onDrag?.(frame);
      },
      onPollState(state) {
        if (metadataTimer !== null) {
          clearTimeout(metadataTimer);
          metadataTimer = null;
        }
        latestState = state;
        emit(state);
      },
      onError(err) {
        if (err?.clientOpId && pendingAcks.has(err.clientOpId)) {
          const pending = pendingAcks.get(err.clientOpId);
          clearTimeout(pending.timer);
          pendingAcks.delete(err.clientOpId);
          pending.reject(Object.assign(new Error(err.code || "Board error"), { code: err.code }));
          return;
        }
        if (err?.code === "POLL_ERROR") handlers.onDisconnected?.();
      },
      onRevoked(detail) {
        const status = detail?.status ?? (
          detail?.code === 4412 || detail?.code === "GENERATION_MISMATCH"
            ? 4412
            : (detail?.code === 4409 || detail?.code === "BOARD_SCOPE_MISMATCH" ? 409 : 403)
        );
        terminateAccess(status);
      },
    });

    const onVisibilityChange = () => {
      if (stopped || !client || client.state === "revoked" || client.state === "stopped") return;
      if (typeof document !== "undefined" && document.visibilityState === "visible" &&
          client.activeTransport === "websocket") {
        if (client.state !== "open") client.resume();
        else void refreshAuthoritativeMetadata();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    client.start();

    return {
      sendDrag(cardId, x, y, w, h) {
        if (client?.activeTransport === "websocket" && client?.state === "open") {
          client.send({
            type: "drag",
            cardId,
            x,
            y,
            ...(w !== undefined && { w }),
            ...(h !== undefined && { h }),
          });
        }
      },
      sendDragEnd(cardId, x, y, w, h) {
        if (client?.activeTransport === "websocket" && client?.state === "open") {
          client.send({
            type: "drag_end",
            cardId,
            ...(x !== undefined && y !== undefined && { x, y }),
            ...(w !== undefined && { w }),
            ...(h !== undefined && { h }),
          });
        }
      },
      stop() {
        stopped = true;
        activeEmit = null;
        clearConnectTimers();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange);
        }
        rejectPending(new Error("Board stopped"));
        client?.stop();
        documents.clear();
        latestState = null;
      },
    };
  };

  return sync;
}
