export function bound(review, saved) {
  return review && saved && Object.keys(saved).every(k =>
    Object.hasOwn(review, k) && (k === "option" ? bound(review[k], saved[k]) : saved[k] === review[k])) &&
    Object.keys(saved).length === Object.keys(review).length;
}

// Older proposals only named this instance. Their missing type and version
// must never authorize another hero, even if it reused the key.
export function isLegacy(view) {
  return view.blockKey === "store-home-opener" && view.blockType === "home_opener" && view.blockVersion === 1;
}

export function matchesTarget(target, view) {
  return bound(target?.design, view.resource) &&
    target.base === view.base && target.blockKey === view.blockKey &&
    target.field === "headline" && target.before === view.headline &&
    ((target.blockType === view.blockType && target.blockVersion === view.blockVersion) ||
      (isLegacy(view) && !Object.hasOwn(target, "blockType") && !Object.hasOwn(target, "blockVersion")));
}
