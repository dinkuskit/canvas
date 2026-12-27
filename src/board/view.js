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
  let drag, busy, stopped, initialized, conflict;
  let cards = [];

  function place(node, card) {
    node.style.transform = `translate(${card.x}px,${card.y}px)`;
  }

  function camera() {
    plane.style.transform = `translate(${left}px,${top}px) scale(${scale})`;
    main.style.backgroundPosition = `${left}px ${top}px`;
    root.querySelector("output").textContent = Math.round(scale * 100) + "%";
  }

  function zoom(amount) {
    const next = Math.max(.25, Math.min(2, scale * amount));
    const x = main.clientWidth / 2, y = main.clientHeight / 2;
    left = x - (x - left) * next / scale;
    top = y - (y - top) * next / scale;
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
    if (busy) waiting.push(change);
    else refresh(change);
  }

  async function refresh(change) {
    if (stopped || busy) return;
    busy = true;
    try {
      const state = await sync(change);
      if (stopped || drag) return;
      conflict ||= state.conflict;
      if (waiting.length) return;
      const changed = !initialized || cards.length !== state.cards.length || !nodes.size;
      cards = state.cards;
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
      if (conflict) status.textContent = "Moved elsewhere · synced";
      else if (change || !status.textContent.includes("elsewhere")) status.textContent = "Connected";
      conflict = false;
    } catch {
      if (stopped) return;
      drag = null;
      conflict = false;
      waiting.length = 0;
      cards = [];
      plane.replaceChildren();
      nodes.clear();
      root.querySelector("aside").textContent = "";
      root.querySelector("b").textContent = "";
      status.textContent = "Disconnected · retrying";
    } finally {
      busy = false;
      if (waiting.length) refresh(waiting.shift());
    }
  }

  main.onpointerdown = event => {
    if (waiting.length || drag || event.target.closest("button") || !event.isPrimary) return;
    const node = event.target.closest("article");
    const card = !root.classList.contains("comparing") && cards.find(item => nodes.get(item.id) === node);
    drag = { pointer: event.pointerId, node, card, x: event.clientX, y: event.clientY, left, top };
    main.setPointerCapture(event.pointerId);
  };
  main.onpointermove = event => {
    if (drag?.pointer !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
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
  main.onlostpointercapture = () => {
    if (!drag) return;
    drag = null;
    layout();
  };
  main.onpointerup = event => {
    if (drag?.pointer !== event.pointerId) return;
    const { change } = drag;
    drag = null;
    if (change) submit(change);
  };
  const timer = setInterval(() => refresh(), 650);
  refresh();
  return () => {
    stopped = true;
    waiting.length = 0;
    clearInterval(timer);
    root.replaceChildren();
  };
}
