const FIELD_META = {
  headline: { label: "Headline", max: 160, multiline: false },
  eyebrow: { label: "Eyebrow", max: 80, multiline: false },
  deck: { label: "Deck", max: 320, multiline: true },
  heading: { label: "Heading", max: 160, multiline: false },
};

// The host can reject with private transport details. Only show known remedies.
function guidance(error, field = "headline") {
  const message = error?.message;
  if (typeof message === "string" &&
      /^Enter a new (?:headline|eyebrow|deck|heading) of up to (?:80|160|320) characters\.$/.test(message)) {
    return message;
  }
  switch (message) {
    case "Use the native editor while co-editing is available.":
    case "Page changed. Reopen the design.":
    case "Page changed, access revoked or review changed. Reopen the design.":
    case "Option changed. Reopen the board.":
    case "Review changed. Try again.":
      return message;
    case "Review expired or changed": return `Review expired or changed. Preview the ${field} again.`;
    case "Access denied": return "Check your permission to edit drafts.";
    case "Design unavailable": return "Design unavailable. Reopen the design.";
  }
}

// Attach to a dedicated, server-rendered preview of the merchant's Home page.
// The supplied port calls only the authenticated Canvas operations.
export async function mountEditor(root, port, ref, onSaved) {
  let view = await port.open(ref);
  const field = view.field ?? "headline";
  const meta = Object.hasOwn(FIELD_META, field) ? FIELD_META[field] : null;
  if (!meta) throw new Error("Unsupported field");
  const currentValue = () => view.value ?? view.headline;
  // Compare raw keys instead of interpolating CMS values into selectors.
  const targets = [...root.querySelectorAll("[data-canvas-block]")]
    .filter(node => node.dataset.canvasBlock === view.blockKey);
  if (targets.length !== 1) throw new Error("Expected one keyed hero");
  const [target] = targets;
  let elements = [...target.querySelectorAll("[data-canvas-field]")]
    .filter(node => node.dataset.canvasField === field && node.closest("[data-canvas-block]") === target);
  if (!elements.length && field === "headline" && view.blockType === "home_opener" &&
      view.blockVersion === 1 && view.blockKey === "store-home-opener" && !target.querySelector("[data-canvas-field]")) {
    elements = target.querySelectorAll(":scope > [data-home-opener]:not([data-canvas-block]) > :is(h1,h2)");
  }
  if (elements.length !== 1 || (field === "headline" && !elements[0].matches("h1,h2"))) {
    throw new Error(field === "headline" ? "Expected one hero headline" : `Expected one ${field}`);
  }
  const [element] = elements;
  const control = meta.multiline
    ? `<textarea maxlength="${meta.max}" rows="3" required></textarea>`
    : `<input maxlength="${meta.max}" required autocomplete="off">`;
  const panel = document.createElement("section");
  panel.className = "canvas-panel";
  panel.setAttribute("aria-label", `${meta.label} editor`);
  panel.innerHTML = `
    <p class="canvas-status" role="status"></p>
    <form hidden>
      <label>${meta.label}${control}</label>
      <div class="canvas-actions"><button type="button">Cancel</button><button>Preview</button></div>
    </form>
    <div class="canvas-review" hidden>
      <div>From <s></s></div><div>To <strong></strong></div>
      <div class="canvas-actions"><button>Edit</button><button>Save draft</button></div>
    </div>`;
  root.append(panel);
  const status = panel.querySelector("[role=status]");
  const form = panel.querySelector("form");
  const input = form.querySelector("input,textarea");
  const review = panel.querySelector(".canvas-review");
  const [cancel, preview, edit, save] = panel.querySelectorAll("button");
  const select = document.createElement("button");
  select.type = "button";
  select.className = "canvas-headline";
  element.replaceChildren(select);
  let pending;
  let busy = false;

  function show(message) {
    select.textContent = currentValue();
    select.disabled = view.historical;
    form.hidden = review.hidden = true;
    pending = undefined;
    status.textContent = message;
  }

  function start() {
    if (busy || view.historical) return;
    input.value = pending?.option ? currentValue() : (pending?.value ?? pending?.headline ?? currentValue());
    pending = undefined;
    review.hidden = true;
    form.hidden = false;
    status.textContent = `Home / ${meta.label}`;
    input.focus();
  }

  select.onclick = start;
  cancel.onclick = () => show(`Changes canceled. Select the ${field} to edit.`);
  form.onsubmit = event => {
    event.preventDefault();
    return previewChange(() => port.review(view.base, input.value));
  };

  async function previewChange(request) {
    if (busy || view.historical || select.disabled) return false;
    busy = true;
    preview.disabled = cancel.disabled = input.disabled = true;
    review.hidden = true;
    try {
      pending = await request();
      const next = pending.value ?? pending.headline;
      select.textContent = next;
      review.querySelector("s").textContent = pending.before;
      review.querySelector("strong").textContent = next;
      const source = pending.option ? pending.option.label + " · " + pending.option.by : "Preview";
      status.textContent = source + (pending.proposalOnly
        ? " · Proposal only. Continue in the native editor." : " · Your live page stays unchanged");
      save.hidden = !!pending.proposalOnly;
      edit.textContent = pending.option ? "Dismiss" : "Edit";
      edit.onclick = pending.option ? cancel.onclick : start;
      form.hidden = true;
      review.hidden = false;
      (save.hidden ? edit : save).focus();
      return true;
    } catch (error) {
      pending = undefined;
      select.textContent = currentValue();
      status.textContent = guidance(error, field) ?? "Could not preview. Check the text or reopen the design.";
      return false;
    } finally {
      busy = preview.disabled = cancel.disabled = input.disabled = false;
    }
  }

  save.onclick = async () => {
    if (busy || !pending || pending.proposalOnly) return;
    const reviewId = pending.id;
    busy = true;
    save.disabled = edit.disabled = true;
    try {
      let resource, rejection;
      try {
        resource = await port.save(pending);
      } catch (error) {
        rejection = guidance(error, field);
        // Even a rejected retry can have a receipt from an earlier attempt.
        try {
          resource = await port.outcome(reviewId);
        } catch {
          // A failed lookup cannot confirm a write.
        }
      }
      if (!resource) {
        show(rejection ?? "Save unconfirmed. Reopen the design before trying again.");
        select.disabled = !rejection;
        return;
      }
      // A confirmed revision belongs to the host even if the next read fails.
      root.dispatchEvent(new CustomEvent("design-saved", { detail: { ...resource } }));
      let pickerFailed = false;
      try {
        await onSaved?.({ ...resource }, reviewId);
      } catch {
        pickerFailed = true;
      }
      const reopened = await port.open(resource);
      if (reopened.blockKey !== view.blockKey || reopened.blockType !== view.blockType ||
          reopened.blockVersion !== view.blockVersion || (reopened.field ?? "headline") !== field) {
        throw new Error("Hero changed");
      }
      view = reopened;
      show(view.historical ? "Saved revision · A newer version exists" : "Draft saved · Your live page is unchanged");
      if (pickerFailed) status.textContent = "Draft saved. Reopen the project picker to link it.";
    } catch {
      show("Draft saved. Check your access and reopen the design.");
      select.disabled = true;
    } finally {
      busy = save.disabled = edit.disabled = false;
    }
  };

  show(view.historical ? "Earlier revision · Read only" :
    view.draft ? `Saved draft · Select the ${field} to edit` : `Select the ${field} to edit`);
  return {
    previewOption(id) {
      return previewChange(() => port.reviewOption(view.base, id));
    },
  };
}
