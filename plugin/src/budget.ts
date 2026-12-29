import type { PluginContext } from "emdash/plugin";

export const SANDBOX_BRIDGE_LIMIT = 30;
export const DEFAULT_BRIDGE_CEILING = 27;

const BRIDGE_NAMESPACES = new Set([
  "storage",
  "kv",
  "settings",
  "http",
  "email",
  "cron",
  "log",
  "users",
  "media",
  "content",
]);

const SYNC_CONTEXT_KEYS = new Set(["plugin", "site", "url"]);
const BRIDGE_BUDGET_EXHAUSTED = Symbol.for("dinkuskit.bridgeBudgetExhausted");

export class BridgeBudgetError extends Error {
  readonly [BRIDGE_BUDGET_EXHAUSTED] = true;
  readonly label: string;
  readonly call: string;
  readonly spent: number;
  readonly reserved: number;
  readonly limit: number;

  constructor(label: string, call: string, spent: number, reserved: number, limit: number) {
    super(`${label}: sandbox bridge budget exceeded at ${call} (spent=${spent}, reserved=${reserved}, limit=${limit})`);
    this.name = "BridgeBudgetError";
    this.label = label;
    this.call = call;
    this.spent = spent;
    this.reserved = reserved;
    this.limit = limit;
  }
}

export function isBridgeBudgetError(error: unknown): error is BridgeBudgetError {
  return Boolean(error && typeof error === "object" && BRIDGE_BUDGET_EXHAUSTED in error);
}

function assertValidCount(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > SANDBOX_BRIDGE_LIMIT) {
    throw new RangeError(`${name} must be an integer between 0 and ${SANDBOX_BRIDGE_LIMIT}, got ${String(value)}`);
  }
}

export interface BudgetScope {
  readonly ctx: PluginContext;
  readonly spent: number;
  readonly reserved: number;
  readonly limit: number;
  remaining(): number;
  canAfford(calls: number): boolean;
  reserve<T>(calls: number, fn: (scopedCtx: PluginContext, scope: BudgetScope) => Promise<T>): Promise<T>;
}

interface ScopeState {
  reservedRemaining: number;
  returnToParentCap: number;
  parent: ScopeState | null;
}

export class BudgetGate implements BudgetScope {
  readonly label: string;
  readonly limit: number;
  readonly ctx: PluginContext;
  private _spent = 0;
  private _activeReserved = 0;
  private _exhaustedError: BridgeBudgetError | null = null;
  private readonly rawCtx: PluginContext;

  constructor(rawCtx: PluginContext, label: string, limit = SANDBOX_BRIDGE_LIMIT) {
    assertValidCount(limit, "limit");
    this.rawCtx = rawCtx;
    this.label = label;
    this.limit = limit;
    this.ctx = this.wrapContext(null);
  }

  get spent(): number {
    return this._spent;
  }

  get reserved(): number {
    return this._activeReserved;
  }

  remaining(): number {
    return Math.max(0, this.limit - this._spent - this._activeReserved);
  }

  canAfford(calls: number): boolean {
    assertValidCount(calls, "calls");
    return this._spent + this._activeReserved + calls <= this.limit;
  }

  async reserve<T>(calls: number, fn: (scopedCtx: PluginContext, scope: BudgetScope) => Promise<T>): Promise<T> {
    return this.reserveInScope(null, calls, fn);
  }

  assertWithinBudget(): void {
    if (this._exhaustedError) throw this._exhaustedError;
    if (this._spent > this.limit) {
      throw new BridgeBudgetError(this.label, "assert", this._spent, this._activeReserved, this.limit);
    }
  }

  private debit(call: string, scope: ScopeState | null): void {
    if (scope && scope.reservedRemaining > 0) {
      scope.reservedRemaining -= 1;
      this._activeReserved -= 1;
      this._spent += 1;
      return;
    }
    if (this._spent + this._activeReserved + 1 > this.limit) {
      const error = new BridgeBudgetError(this.label, call, this._spent + 1, this._activeReserved, this.limit);
      if (!this._exhaustedError) this._exhaustedError = error;
      throw error;
    }
    this._spent += 1;
  }

  private async reserveInScope<T>(
    parent: ScopeState | null,
    calls: number,
    fn: (scopedCtx: PluginContext, scope: BudgetScope) => Promise<T>,
  ): Promise<T> {
    assertValidCount(calls, "reserve");
    const fromParent = parent ? Math.min(calls, parent.reservedRemaining) : 0;
    const fromPool = calls - fromParent;
    if (this._spent + this._activeReserved + fromPool > this.limit) {
      const error = new BridgeBudgetError(this.label, `reserve(${calls})`, this._spent, this._activeReserved + fromPool, this.limit);
      if (!this._exhaustedError) this._exhaustedError = error;
      throw error;
    }
    if (parent) parent.reservedRemaining -= fromParent;
    this._activeReserved += fromPool;

    const state: ScopeState = {
      reservedRemaining: calls,
      returnToParentCap: fromParent,
      parent,
    };
    const scopedCtx = this.wrapContext(state);
    const gate = this;
    const scopeHandle: BudgetScope = {
      ctx: scopedCtx,
      get spent() { return gate._spent; },
      get reserved() { return gate._activeReserved; },
      get limit() { return gate.limit; },
      remaining: () => state.reservedRemaining + gate.remaining(),
      canAfford: (needed: number) => {
        assertValidCount(needed, "calls");
        return needed <= state.reservedRemaining + gate.remaining();
      },
      reserve: (subCalls, subFn) => gate.reserveInScope(state, subCalls, subFn),
    };

    try {
      return await fn(scopedCtx, scopeHandle);
    } finally {
      const unused = state.reservedRemaining;
      state.reservedRemaining = 0;
      const returnToParent = state.parent ? Math.min(unused, state.returnToParentCap) : 0;
      if (state.parent) state.parent.reservedRemaining += returnToParent;
      this._activeReserved -= unused - returnToParent;
    }
  }

  private wrapMethods<T extends object>(target: T, prefix: string, scope: ScopeState | null): T {
    const gate = this;
    const fnCache = new Map<string | symbol, unknown>();
    return new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key, object);
        if (typeof value !== "function") return value;
        let wrapped = fnCache.get(key);
        if (!wrapped) {
          const callName = `${prefix}.${String(key)}`;
          wrapped = function (this: unknown, ...args: unknown[]) {
            gate.debit(callName, scope);
            return value.apply(object, args);
          };
          fnCache.set(key, wrapped);
        }
        return wrapped;
      },
    });
  }

  private wrapContext(scope: ScopeState | null): PluginContext {
    const gate = this;
    const nsCache = new Map<string, unknown>();
    return new Proxy(this.rawCtx, {
      get(target, key) {
        if (typeof key === "symbol") return Reflect.get(target, key, target);
        if (key === "then") return undefined;
        if (SYNC_CONTEXT_KEYS.has(key)) {
          const val = Reflect.get(target, key, target);
          return typeof val === "function" ? val.bind(target) : val;
        }
        if (!BRIDGE_NAMESPACES.has(key)) {
          throw new Error(`${gate.label}: unknown bridge surface "${key}"`);
        }
        if (nsCache.has(key)) return nsCache.get(key);
        const rawNs = Reflect.get(target, key, target);
        if (rawNs == null || typeof rawNs !== "object") {
          nsCache.set(key, rawNs);
          return rawNs;
        }
        if (key === "storage") {
          const collectionCache = new Map<string, unknown>();
          const storageProxy = new Proxy(rawNs as Record<string, unknown>, {
            get(storageTarget, colKey) {
              if (typeof colKey === "symbol") return Reflect.get(storageTarget, colKey, storageTarget);
              if (collectionCache.has(colKey)) return collectionCache.get(colKey);
              const rawCol = Reflect.get(storageTarget, colKey, storageTarget);
              if (rawCol == null || typeof rawCol !== "object") {
                collectionCache.set(colKey, rawCol);
                return rawCol;
              }
              const wrappedCol = gate.wrapMethods(rawCol, `storage.${colKey}`, scope);
              collectionCache.set(colKey, wrappedCol);
              return wrappedCol;
            },
          });
          nsCache.set(key, storageProxy);
          return storageProxy;
        }
        const wrappedNs = gate.wrapMethods(rawNs, key, scope);
        nsCache.set(key, wrappedNs);
        return wrappedNs;
      },
    });
  }
}

export async function runWithBudget<T>(
  rawCtx: PluginContext,
  label: string,
  fn: (ctx: PluginContext, gate: BudgetGate) => Promise<T>,
  limit = SANDBOX_BRIDGE_LIMIT,
): Promise<T> {
  const gate = new BudgetGate(rawCtx, label, limit);
  try {
    return await fn(gate.ctx, gate);
  } finally {
    gate.assertWithinBudget();
  }
}
