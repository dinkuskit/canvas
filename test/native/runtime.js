import { registerHooks } from "node:module";
import { createDialect } from "emdash/db/sqlite";
import { createRoomHost } from "emdash/internal/co-editing/node";

// Node runs this fixture without Astro's virtual modules or Vite's DEV flag.
// Keep the installed runtime, toolbar and content PUT save implementation intact.
export async function nativeHost(t, coEditing = true) {
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (/^virtual:emdash\/(build|config|wait-until|seed|object-cache)$/.test(id)) {
        return { shortCircuit: true, url: "data:text/javascript,export default {};export const devServer=false" };
      }
      return next(id, context);
    },
    load(url, context, next) {
      const module = next(url, context);
      if (!url.includes("/emdash/dist/emdash-runtime-")) return module;
      return { ...module, source: "import.meta.env={DEV:false};" + module.source };
    },
  });
  t.after(() => hooks.deregister());
  const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
  // Internal chunk names and export aliases belong to the locked EmDash 1.8.0.
  const { r: renderToolbar } = await import("../../node_modules/emdash/dist/toolbar-CAoRky7-.mjs");
  const { r: saveContent } = await import("../../node_modules/emdash/dist/content-save-D5iQwAk6.mjs");
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: "sqlite", config: { url: ":memory:" } }, coEditing, mcp: false },
    plugins: [], sandboxedPluginEntries: [], createDialect, createRoomHost: coEditing ? createRoomHost : undefined,
    sandboxEnabled: true, createStorage: null, createSandboxRunner: null,
  });
  t.after(() => runtime.db.destroy());
  return { runtime, renderToolbar, saveContent };
}
