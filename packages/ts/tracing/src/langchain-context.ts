/**
 * LangChain hands a parent run's callbacks to calls that don't pass `config`
 * (a model call inside a LangGraph node) through an AsyncLocalStorage it reads
 * from this global. `@langchain/langgraph`'s Node entry installs one; its
 * `browser` entry, which Workers and edge bundlers resolve, does not, so those
 * calls run without callbacks and are never traced.
 */
const LANGCHAIN_ASYNC_LOCAL_STORAGE = Symbol.for(
  "ls:tracing_async_local_storage",
);

type AsyncLocalStorageClass = new () => unknown;

type RuntimeGlobals = {
  AsyncLocalStorage?: unknown;
  process?: { getBuiltinModule?: (id: string) => unknown };
};

/**
 * Edge runtimes expose `AsyncLocalStorage` as a global; Node and Workers with
 * `nodejs_compat` expose it through `process.getBuiltinModule`, which avoids a
 * static `node:async_hooks` import that browser bundles can't resolve.
 */
function asyncLocalStorageClass(): AsyncLocalStorageClass | undefined {
  const runtime = globalThis as RuntimeGlobals;
  if (typeof runtime.AsyncLocalStorage === "function") {
    return runtime.AsyncLocalStorage as AsyncLocalStorageClass;
  }
  const asyncHooks = runtime.process?.getBuiltinModule?.(
    "node:async_hooks",
  ) as { AsyncLocalStorage?: unknown } | undefined;
  return typeof asyncHooks?.AsyncLocalStorage === "function"
    ? (asyncHooks.AsyncLocalStorage as AsyncLocalStorageClass)
    : undefined;
}

/**
 * Install LangChain's AsyncLocalStorage when the runtime has one and nothing
 * installed it yet. An existing instance is kept, as LangChain's own
 * `initializeGlobalInstance` does.
 */
export function ensureLangChainAsyncContext(): void {
  const globals = globalThis as Record<symbol, unknown>;
  if (globals[LANGCHAIN_ASYNC_LOCAL_STORAGE] !== undefined) return;
  const Storage = asyncLocalStorageClass();
  if (Storage) globals[LANGCHAIN_ASYNC_LOCAL_STORAGE] = new Storage();
}
