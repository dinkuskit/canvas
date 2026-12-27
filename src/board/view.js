// The host supplies trusted, sandboxed preview documents keyed by option ID.
// No content writes or proposal approvals are exposed on this surface.
export function mountBoard(root, sync, onPreview) {
  root.classList.add("board");
  root.innerHTML = `
    <header><strong>Canvas</strong><span>Home / Headline</span><aside></aside></header>
    <section><b></b><button aria-pressed="false">Compare</button></section>
    <main><div class="plane"></div></main>
    <footer>
      <button aria-label="Zoom out">−</button><output></output><button aria-label="Zoom in">+</button>
      <button>Center</button>
      <span role="status">Connecting…</span>
    </footer>`;
  const main = root.querySelector("main");
  const plane = root.querySelector(".plane");
  const status = root.querySelector("[role=status]");
  const [compare, minus, plus, center] = root.querySelectorAll("button");
  const nodes = new Map();
  let scale = 1, left = 0, top = 0;
  const waiting = [];
  let drag, busy, stopped, initialized, conflict, saved;
  let cards = [];

  function place(node, card) {
    node.style.transform = `translate(${card.x}px,${card.y}px)`;
    node.dataset.x = String(Math.round(card.x));
    node.dataset.y = String(Math.round(card.y));
  }

  function camera() {
    plane.style.transform = `translate(${left}px,${top}px) scale(${scale})`;
    main.style.backgroundPosition = `${left}px ${top}px`;
    root.querySelector("output").textContent = Math.round(scale * 100) + "%";
  }

  function zoom(amount, x = main.clientWidth / 2, y = main.clientHeight / 2, dx = 0, dy = 0) {
    const next = Math.max(.25, Math.min(2, scale * amount));
    left = x + dx - (x - left) * next / scale;
    top = y + dy - (y - top) * next / scale;
    scale = next;
    camera();
  }

  function layout() {
    const stacked = main.clientWidth < 760;
    const comparing = compare.ariaPressed === "true";
    for (const [i, card] of cards.entries()) {
      place(nodes.get(card.id), comparing ? { x: stacked ? 0 : i * 520, y: stacked ? i * 432 : 0 } : card);
    }
    if (!comparing) return;
    const width = stacked || cards.length < 2 ? 480 : 1000;
    const height = stacked && cards.length === 2 ? 840 : 408;
    scale = Math.min(1, (main.clientWidth - 24) / width, (main.clientHeight - 24) / height);
    left = (main.clientWidth - width * scale) / 2;
    top = (main.clientHeight - height * scale) / 2;
    camera();
  }

  function reset() {
    compare.ariaPressed = "false";
    compare.textContent = "Compare";
    root.classList.remove("comparing");
    const first = cards[0] ?? { x: 0, y: 0 };
    const width = main.clientWidth < 760 || cards.length === 1 ? 480 : 1000;
    scale = Math.min(1, (main.clientWidth - 36) / width);
    left = (main.clientWidth - width * scale) / 2 - first.x * scale;
    top = (main.clientHeight - 408 * scale) / 2 - first.y * scale;
    layout();
    camera();
  }
  center.onclick = reset;
  minus.onclick = () => zoom(.8);
  plus.onclick = () => zoom(1.25);
  compare.onclick = () => {
    if (compare.ariaPressed === "true") return reset();
    compare.ariaPressed = "true";
    compare.textContent = "Arrange";
    root.classList.add("comparing");
    layout();
  };

  function create(card, original) {
    const node = document.createElement("article");
    node.innerHTML = `<div><strong></strong><span></span><button>Remove card</button></div>
      <iframe sandbox inert></iframe><p><small>Original headline</small><s></s></p>`;
    node.querySelector("strong").textContent = card.label;
    node.querySelector("span").textContent = card.by;
    const frame = node.querySelector("iframe");
    frame.title = card.label;
    frame.srcdoc = card.preview;
    node.querySelector("s").textContent = original;
    const remove = node.querySelector("button");
    remove.onclick = () => {
      remove.disabled = true;
      const { version } = cards.find(item => item.id === card.id);
      submit({ id: card.id, version, remove: true });
    };
    if (onPreview) {
      const preview = document.createElement("button");
      preview.className = "preview-option";
      preview.textContent = "Preview";
      preview.setAttribute("aria-label", "Preview " + card.label);
      preview.onclick = async () => {
        preview.disabled = true;
        try {
          if (await onPreview(card.id) === false) preview.textContent = "Retry preview";
        } catch {
          preview.textContent = "Retry preview";
        } finally {
          preview.disabled = false;
        }
      };
      node.querySelector("div").append(preview);
    }
    nodes.set(card.id, node);
    plane.append(node);
  }

  function submit(change) {
    if (saved) status.textContent = "Saving…";
    if (busy) waiting.push(change);
    else refresh(change);
  }

  async function refresh(change) {
    if (stopped || busy) return;
    busy = true;
    try {
      const state = await sync(change);
      if (stopped) return;
      conflict ||= state.conflict;
      if (drag || waiting.length) return;
      const changed = !initialized || cards.length !== state.cards.length || !nodes.size;
      cards = state.cards;
      saved = state.saved;
      for (const [id, node] of nodes) {
        if (cards.some(card => card.id === id)) {
          node.querySelector("button").disabled = false;
        } else {
          node.remove();
          nodes.delete(id);
        }
      }
      for (const card of cards) {
        if (!nodes.has(card.id)) create(card, state.original);
        if (onPreview) nodes.get(card.id).querySelector(".preview-option").hidden = !state.current;
      }
      root.querySelector("aside").textContent = state.people.join(" · ");
      root.querySelector("b").textContent = `Base ${state.revision.slice(-7)} · ${state.current ? "Unpublished options" : "Earlier options"}`;
      if (!initialized) reset();
      else if (changed || change || !root.classList.contains("comparing")) layout();
      initialized = true;
      if (!cards.length) status.textContent = "No cards · originals kept";
      else if (conflict) status.textContent = "Moved elsewhere · synced";
      else if (change || !status.textContent.includes("elsewhere")) {
        status.textContent = saved ? "Saved to project" : "Connected";
      }
      conflict = false;
    } catch (error) {
      if (stopped) return;
      const denied = error?.status === 401 || error?.status === 403;
      cancelGesture();
      conflict = false;
      waiting.length = 0;
      cards = [];
      plane.replaceChildren();
      nodes.clear();
      root.querySelector("aside").textContent = "";
      root.querySelector("b").textContent = "";
      if (denied) {
        stopped = true;
        clearInterval(timer);
        status.textContent = "Access removed · check project permissions";
      } else {
        status.textContent = "Disconnected · retrying";
      }
    } finally {
      busy = false;
      if (waiting.length) refresh(waiting.shift());
    }
  }

  const pointers = new Map();
  function cancelGesture() {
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
  main.onwheel = event => {
    event.preventDefault();
    if (drag) return;
    const rect = main.getBoundingClientRect();
    const units = event.deltaMode === 0 ? 1 : 16;
    zoom(Math.exp(-event.deltaY * units * .002), event.clientX - rect.left, event.clientY - rect.top);
  };
  main.onpointerdown = event => {
    if (waiting.length || pointers.size >= 2 || event.target.closest("button") || event.button !== 0) return;
    pointers.set(event.pointerId, event);
    main.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      // A second finger takes over the camera. Never commit the tentative drag.
      if (drag.card) place(drag.node, drag.card);
      drag = { pinch: span() };
      return;
    }
    const node = event.target.closest("article");
    const card = !root.classList.contains("comparing") && cards.find(item => nodes.get(item.id) === node);
    drag = { node, card, x: event.clientX, y: event.clientY, left, top };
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
    if (Math.hypot(dx, dy) < 5 && !drag.change && drag.card) return;
    if (!drag.card) {
      left = drag.left + dx;
      top = drag.top + dy;
      camera();
    } else {
      const { id, version, x, y } = drag.card;
      drag.change = { id, version, x: x + dx / scale, y: y + dy / scale };
      place(drag.node, drag.change);
    }
  };
  main.onpointercancel = main.onlostpointercapture = event => {
    if (pointers.has(event.pointerId)) cancelGesture();
  };
  main.onpointerup = event => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) {
      const [remaining] = pointers.values();
      drag = { x: remaining.clientX, y: remaining.clientY, left, top };
      return;
    }
    const { change } = drag;
    drag = null;
    if (change) submit(change);
  };
  const resize = new ResizeObserver(() => {
    if (initialized && !drag && root.classList.contains("comparing")) layout();
  });
  resize.observe(main);
  const timer = setInterval(() => refresh(), 650);
  refresh();
  return () => {
    stopped = true;
    waiting.length = 0;
    resize.disconnect();
    clearInterval(timer);
    root.replaceChildren();
  };
}

// The endpoint and its option documents are immutable for this mount.
export function connectBoard(endpoint) {
  const documents = new Map();
  return async change => {
    try {
      const response = await fetch(endpoint, {
        method: "POST", mode: "same-origin", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ change, includePreviews: !documents.size }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Object.assign(new Error("Board unavailable"), { status: response.status });
      const state = await response.json();
      for (const card of state.cards) {
        if (card.preview) documents.set(card.id, card.preview);
        card.preview = documents.get(card.id);
        if (!card.preview) throw new Error("Missing preview");
      }
      return state;
    } catch (error) {
      documents.clear();
      throw error;
    }
  };
}
