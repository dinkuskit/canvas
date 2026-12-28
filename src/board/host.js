import { projectComparison } from "./project.js";
import { comparison } from "./session.js";

// One immutable comparison per URL. Mount inside the merchant's authenticated
// host. Only the host has access to the Design, renderer and proposal records.
export function boardHost({ origin, db, pair, member, previews }) {
  const sync = comparison({ db, pair });
  const documents = new Map(pair.options.map(({ id }) => [id, previews[id]]));
  if ([...documents.values()].some(doc => typeof doc !== "string" || !doc)) {
    throw new Error("Missing preview");
  }
  const board = { sync, member, preview: id => documents.get(id) };
  return transport(origin, () => board);
}

// Save and option are trusted server operations, never browser-supplied data.
export function projectBoard(options) {
  const { save, resolve, option } = projectComparison(options);
  return { save, option, handle: transport(options.origin, resolve) };
}

const deniedErrors = new Set([
  "Access denied",
  "Resource unavailable",
  "Project unavailable",
  "Comparison unavailable",
]);

function transport(origin, resolve) {
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  const deny = status => new Response(null, { status, headers });

  return async request => {
    if (request.method !== "POST" || new URL(request.url).origin !== origin ||
        request.headers.get("origin") !== origin ||
        request.headers.get("content-type") !== "application/json") return deny(403);
    let body;
    try {
      body = await request.json();
    } catch {
      return deny(400);
    }
    const { change, includePreviews } = body ?? {};
    if (typeof includePreviews !== "boolean" || (change !== undefined &&
        (!change || typeof change.id !== "string" || !Object.hasOwn(change, "version") ||
          Object.keys(change).some(key => !["id", "version", "x", "y", "remove"].includes(key))))) {
      return deny(400);
    }
    try {
      const { sync, member, preview } = await resolve(request);
      const state = await sync(db => member(request, db), change);
      // Never spread option records into the browser response.
      const cards = state.cards.map(({ id, by, label, version, x, y }) => ({
        id, by, label, version, x, y, preview: includePreviews ? preview(id) : undefined,
      }));
      return Response.json({ ...state, cards }, { headers });
    } catch (error) {
      if (deniedErrors.has(error?.message)) return deny(403);
      if (error?.message === "Invalid position" || error?.message === "Unknown placement") return deny(400);
      return deny(503);
    }
  };
}
