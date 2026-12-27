// Attach to a dedicated, server-rendered preview of the merchant's Home page.
// The supplied port calls only the authenticated Canvas operations.
export async function mountEditor(root, port, ref) {
  // The host binds each rendered block to its stored _key. Static fallbacks
  // and visually identical siblings must never become the editing target.
  const targets = root.querySelectorAll('[data-canvas-block="store-home-opener"]');
  if (targets.length !== 1) throw new Error("Expected one keyed Home opener");
  const headings = targets[0].querySelectorAll(":scope > [data-home-opener] > :is(h1,h2)");
  if (headings.length !== 1) throw new Error("Expected one Home opener headline");
  const [heading] = headings;
  let view = await port.open(ref);
  const panel = document.createElement("section");
  panel.className = "canvas-panel";
  panel.setAttribute("aria-label", "Headline editor");
  panel.innerHTML = `
    <p class="canvas-status" role="status"></p>
    <form hidden>
      <label>Headline<input maxlength="160" required autocomplete="off"></label>
      <div class="canvas-actions"><button type="button">Cancel</button><button>Preview</button></div>
    </form>
    <div class="canvas-review" hidden>
      <div>From <s></s></div><div>To <strong></strong></div>
      <div class="canvas-actions"><button>Edit</button><button>Save draft</button></div>
    </div>`;
  root.append(panel);
  const status = panel.querySelector("[role=status]");
  const form = panel.querySelector("form");
  const input = form.querySelector("input");
  const review = panel.querySelector(".canvas-review");
  const [cancel, preview, edit, save] = panel.querySelectorAll("button");
  const select = document.createElement("button");
  select.type = "button";
  select.className = "canvas-headline";
  heading.replaceChildren(select);
  let pending;
  let busy = false;

  function show(message) {
    select.textContent = view.headline;
    select.disabled = view.historical;
    form.hidden = review.hidden = true;
    pending = undefined;
    status.textContent = message;
  }

  function start() {
    if (busy || view.historical) return;
    input.value = pending?.headline ?? view.headline;
    pending = undefined;
    review.hidden = true;
    form.hidden = false;
    status.textContent = "Home / Headline";
    input.focus();
  }

  select.onclick = edit.onclick = start;
  cancel.onclick = () => show("Changes canceled. Select the headline to edit.");
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    preview.disabled = cancel.disabled = input.disabled = true;
    try {
      pending = await port.review(view.base, input.value);
      select.textContent = pending.headline;
      review.querySelector("s").textContent = pending.before;
      review.querySelector("strong").textContent = pending.headline;
      form.hidden = true;
      review.hidden = false;
      status.textContent = "Preview · Your live page stays unchanged";
      save.focus();
    } catch {
      status.textContent = "Could not preview. Check the text or reopen the design.";
    } finally {
      busy = preview.disabled = cancel.disabled = input.disabled = false;
    }
  };
  save.onclick = async () => {
    if (busy || !pending) return;
    busy = true;
    save.disabled = edit.disabled = true;
    try {
      const resource = await port.save(pending).catch(() => port.outcome(pending.id));
      if (!resource) throw new Error("Unconfirmed");
      view = await port.open(resource);
      show(view.historical ? "Saved revision · A newer version exists" : "Draft saved · Your live page is unchanged");
      root.dispatchEvent(new CustomEvent("design-saved", { detail: resource }));
    } catch {
      show("Save unconfirmed. Reopen the design before trying again.");
      select.disabled = true;
    } finally {
      busy = save.disabled = edit.disabled = false;
    }
  };

  show(view.historical ? "Earlier revision · Read only" :
    view.draft ? "Saved draft · Select the headline to edit" : "Select the headline to edit");
}
