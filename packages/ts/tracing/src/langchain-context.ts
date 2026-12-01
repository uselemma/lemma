/**
 * LangChain hands a parent run's callbacks to calls that don't pass `config`
 * (a model call inside a chain step or a LangGraph node) through an
 * AsyncLocalStorage it reads from this global. LangChain installs it only from
 * Node-specific entries such as `@langchain/core/context` and LangGraph's Node
 * entry, so plain `@langchain/core` and LangGraph's `browser` entry (what
 * Workers and edge bundlers resolve) run those calls without callbacks, and
 * they are never traced.
 */
const LANGCHAIN_ASYNC_LOCAL_STORAGE = Symbol.for(
  "ls:tracing_async_local_storage",
);

type AsyncLocalStorageClass = new () => unknown;

/**
 * Edge runtimes expose `AsyncLocalStorage` as a global. Node 20.16+/22.3+ and
 * Workers with `nodejs_compat` (compatibility date 2024-09-23 or later) expose
 * it through `process.getBuiltinModule`, which avoids a static
 * `node:async_hooks` import that browser bundles can't resolve.
 */
type RuntimeGlobals = {
  [LANGCHAIN_ASYNC_LOCAL_STORAGE]?: unknown;
  AsyncLocalStorage?: AsyncLocalStorageClass;
  process?: {
    getBuiltinModule?: (
      id: "node:async_hooks",
    ) => { AsyncLocalStorage?: AsyncLocalStorageClass } | undefined;
  };
};

/**
 * Install LangChain's AsyncLocalStorage when the runtime has one and nothing
 * installed it yet. An existing instance is kept, as LangChain's own
 * `initializeGlobalInstance` does.
 */
export function ensureLangChainAsyncContext(): void {
  const runtime = globalThis as RuntimeGlobals;
  if (runtime[LANGCHAIN_ASYNC_LOCAL_STORAGE] !== undefined) return;
  const Storage =
    runtime.AsyncLocalStorage ??
    runtime.process?.getBuiltinModule?.("node:async_hooks")?.AsyncLocalStorage;
  if (Storage) runtime[LANGCHAIN_ASYNC_LOCAL_STORAGE] = new Storage();
}
