export const BLOCK_FIELDS = Object.freeze({
  home_opener: Object.freeze({ defaultField: "headline", fields: Object.freeze({ headline: 160, eyebrow: 80, deck: 320 }) }),
  store_hero: Object.freeze({ defaultField: "headline", fields: Object.freeze({ headline: 160, eyebrow: 80, deck: 320 }) }),
  query_card: Object.freeze({ defaultField: "heading", fields: Object.freeze({ heading: 160 }) }),
  collapsible_section: Object.freeze({ defaultField: "heading", fields: Object.freeze({ heading: 160 }) }),
  spec_table: Object.freeze({ defaultField: "heading", fields: Object.freeze({ heading: 160 }) }),
});

export function fieldLimit(blockType, field) {
  if (!Object.hasOwn(BLOCK_FIELDS, blockType)) return undefined;
  const spec = BLOCK_FIELDS[blockType];
  return Object.hasOwn(spec.fields, field) ? spec.fields[field] : undefined;
}

export function resolveField(blockType, field) {
  if (!Object.hasOwn(BLOCK_FIELDS, blockType)) return undefined;
  const chosen = field === undefined ? BLOCK_FIELDS[blockType].defaultField : field;
  return fieldLimit(blockType, chosen) !== undefined ? chosen : undefined;
}

export function optionText(choice) {
  if (!choice || typeof choice !== "object") return undefined;
  const present = ["value", "text", "headline"].filter(k => Object.hasOwn(choice, k) && choice[k] !== undefined);
  if (!present.length) return undefined;
  const first = choice[present[0]];
  return present.every(k => choice[k] === first) ? first : undefined;
}

export function bound(review, saved) {
  return review && saved && Object.keys(saved).every(k =>
    Object.hasOwn(review, k) && (k === "option" ? bound(review[k], saved[k]) : saved[k] === review[k])) &&
    Object.keys(saved).length === Object.keys(review).length;
}

// Older proposals only named this instance. Their missing type and version
// must never authorize another hero or field, even if it reused the key.
export function isLegacy(view) {
  return view.blockKey === "store-home-opener" && view.blockType === "home_opener" &&
    view.blockVersion === 1 && (view.field === undefined || view.field === "headline");
}

export function matchesTarget(target, view) {
  const expectedField = view.field ?? "headline";
  const expectedBefore = view.value ?? view.headline;
  return bound(target?.design, view.resource) &&
    target.base === view.base && target.blockKey === view.blockKey &&
    target.field === expectedField && target.before === expectedBefore &&
    ((target.blockType === view.blockType && target.blockVersion === view.blockVersion) ||
      (isLegacy(view) && !Object.hasOwn(target, "blockType") && !Object.hasOwn(target, "blockVersion")));
}
