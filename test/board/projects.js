import { PluginStorageRepository } from "emdash";
import { workspace } from "../../runs/workspace/src/index.js";

// One store and a synthetic editor group. Use the real Workspace operations
// and shared EmDash storage in SQLite, workerd D1 and the browser fixture.
export function projects(db, authorize, resolve) {
  return workspace({
    storeId: "demo", authorize, resolve,
    storage: new PluginStorageRepository(db, "dinkus-workspace", "projects", []),
  });
}
