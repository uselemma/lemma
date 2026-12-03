import { test } from "node:test";
import assert from "node:assert/strict";
import { rerunDocsPrs, waitForRegistries } from "./rerun-docs-prs.mjs";
import { Unavailable } from "./release-client.mjs";

const API = "https://api.github.com/repos/uselemma/lemma";
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init });
const runsUrl = (sha) => `${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${sha}&per_page=1`;
const filesUrl = (n) => `${API}/pulls/${n}/files?per_page=100`;
const OPEN = `${API}/pulls?state=open&per_page=100`;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

/** A fake fetch keyed by "METHOD url"; unknown routes answer 404. */
function fake(routes, seen = []) {
  return async (url, opts = {}) => {
    const key = `${opts.method ?? "GET"} ${url}`;
    seen.push({ key, opts });
    const hit = routes[key];
    if (hit === undefined) return new Response("{}", { status: 404 });
    if (hit instanceof Error) throw hit;
    return typeof hit === "function" ? hit() : hit;
  };
}

async function run(routes) {
  const seen = [];
  const lines = [];
  const out = await rerunDocsPrs({ token: "t", repo: "uselemma/lemma", fetchImpl: fake(routes, seen), log: (l) => lines.push(l), now: NOW });
  return { ...out, seen, lines };
}

test("reruns the latest completed Docs run of each open PR that changes docs", async () => {
  const { ok, seen, lines } = await run({
    [`GET ${OPEN}`]: json([{ number: 1, head: { sha: "aaa" } }, { number: 2, head: { sha: "bbb" } }]),
    [`GET ${filesUrl(1)}`]: json([{ filename: "docs/tracing.mdx" }]),
    [`GET ${filesUrl(2)}`]: json([{ filename: "packages/ts/tracing/src/a.ts" }]),
    [`GET ${runsUrl("aaa")}`]: json({ workflow_runs: [{ id: 99, status: "completed" }] }),
    [`POST ${API}/actions/runs/99/rerun`]: new Response(null, { status: 201 }),
  });
  assert.equal(ok, true);
  assert.deepEqual(seen.filter((s) => s.key.startsWith("POST")).map((s) => s.key), [`POST ${API}/actions/runs/99/rerun`]);
  assert.equal(seen[0].opts.headers.Authorization, "Bearer t");
  assert.ok(lines.some((l) => /#1/.test(l) && /99/.test(l)));
  assert.ok(!seen.some((s) => s.key.includes("bbb")), "a PR without docs changes is not looked up");
});

test("ignores the generated docs/.mintlify/ files", async () => {
  const { seen } = await run({
    [`GET ${OPEN}`]: json([{ number: 3, head: { sha: "ccc" } }]),
    [`GET ${filesUrl(3)}`]: json([{ filename: "docs/.mintlify/AGENTS.md" }]),
  });
  assert.ok(!seen.some((s) => s.key.includes("/actions/")));
});

test("follows Link rel=next for open PRs and their files", async () => {
  const prs2 = `${OPEN}&page=2`;
  const files2 = `${filesUrl(5)}&page=2`;
  const { seen } = await run({
    [`GET ${OPEN}`]: json([], { headers: { Link: `<${prs2}>; rel="next"` } }),
    [`GET ${prs2}`]: json([{ number: 5, head: { sha: "eee" } }]),
    [`GET ${filesUrl(5)}`]: json([{ filename: "README.md" }], { headers: { Link: `<${files2}>; rel="next"` } }),
    [`GET ${files2}`]: json([{ filename: "docs/a.mdx" }]),
    [`GET ${runsUrl("eee")}`]: json({ workflow_runs: [{ id: 7, status: "completed" }] }),
    [`POST ${API}/actions/runs/7/rerun`]: new Response(null, { status: 201 }),
  });
  assert.ok(seen.some((s) => s.key === `POST ${API}/actions/runs/7/rerun`));
});

test("skips a PR with no Docs run, or whose run is still in progress", async () => {
  const { ok, seen, lines } = await run({
    [`GET ${OPEN}`]: json([{ number: 1, head: { sha: "aaa" } }, { number: 2, head: { sha: "bbb" } }]),
    [`GET ${filesUrl(1)}`]: json([{ filename: "docs/a.mdx" }]),
    [`GET ${filesUrl(2)}`]: json([{ filename: "docs/b.mdx" }]),
    [`GET ${runsUrl("aaa")}`]: json({ workflow_runs: [] }),
    [`GET ${runsUrl("bbb")}`]: json({ workflow_runs: [{ id: 8, status: "in_progress" }] }),
  });
  assert.equal(ok, true);
  assert.ok(!seen.some((s) => s.key.startsWith("POST")));
  assert.ok(lines.some((l) => /#1/.test(l) && /no Docs run/.test(l)));
  assert.ok(lines.includes("::notice::#2's run is in progress; if it started before this release, rerun it by hand"));
});

test("skips a run over 30 days old, which GitHub won't rerun, and reruns a newer one", async () => {
  const { ok, seen, lines } = await run({
    [`GET ${OPEN}`]: json([{ number: 1, head: { sha: "aaa" } }, { number: 2, head: { sha: "bbb" } }]),
    [`GET ${filesUrl(1)}`]: json([{ filename: "docs/a.mdx" }]),
    [`GET ${filesUrl(2)}`]: json([{ filename: "docs/b.mdx" }]),
    [`GET ${runsUrl("aaa")}`]: json({ workflow_runs: [{ id: 1, status: "completed", created_at: daysAgo(31) }] }),
    [`GET ${runsUrl("bbb")}`]: json({ workflow_runs: [{ id: 2, status: "completed", created_at: daysAgo(29) }] }),
    [`POST ${API}/actions/runs/2/rerun`]: new Response(null, { status: 201 }),
  });
  assert.equal(ok, true);
  assert.deepEqual(seen.filter((s) => s.key.startsWith("POST")).map((s) => s.key), [`POST ${API}/actions/runs/2/rerun`]);
  assert.ok(lines.includes("skipped #1: its last Docs run is over 30 days old; push to the PR to rerun"));
});

test("an HTTP failure on one PR still tries the rest, then reports failure", async () => {
  const { ok, seen, lines } = await run({
    [`GET ${OPEN}`]: json([{ number: 1, head: { sha: "aaa" } }, { number: 2, head: { sha: "bbb" } }]),
    [`GET ${filesUrl(1)}`]: json([{ filename: "docs/a.mdx" }]),
    [`GET ${filesUrl(2)}`]: json([{ filename: "docs/b.mdx" }]),
    [`GET ${runsUrl("aaa")}`]: json({ workflow_runs: [{ id: 1, status: "completed" }] }),
    [`POST ${API}/actions/runs/1/rerun`]: new Response("{}", { status: 403 }),
    [`GET ${runsUrl("bbb")}`]: json({ workflow_runs: [{ id: 2, status: "completed" }] }),
    [`POST ${API}/actions/runs/2/rerun`]: new Response(null, { status: 201 }),
  });
  assert.equal(ok, false);
  assert.ok(seen.some((s) => s.key === `POST ${API}/actions/runs/2/rerun`));
  assert.ok(lines.some((l) => /#1/.test(l) && /403/.test(l)));
});

test("a network error reports failure", async () => {
  const { ok } = await run({ [`GET ${OPEN}`]: new Error("offline") });
  assert.equal(ok, false);
});

test("fails without a token or repository, before any request", async () => {
  const seen = [];
  for (const args of [{ repo: "uselemma/lemma" }, { token: "t" }]) {
    const out = await rerunDocsPrs({ ...args, fetchImpl: fake({}, seen), log: () => {} });
    assert.equal(out.ok, false);
  }
  assert.equal(seen.length, 0);
});

test("ignores a head SHA that isn't a hex commit id", async () => {
  const { ok, seen } = await run({
    [`GET ${OPEN}`]: json([{ number: 1, head: { sha: "a&b=c" } }]),
    [`GET ${filesUrl(1)}`]: json([{ filename: "docs/a.mdx" }]),
  });
  assert.equal(ok, false);
  assert.ok(!seen.some((s) => s.key.includes("/actions/")));
});

/** A fake clock whose sleep advances it; `sleeps` records each wait. */
function fakeTime() {
  let t = 0;
  const sleeps = [];
  return { sleeps, clock: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } };
}
/** A client whose registries serve each SDK's versions in turn, the last one forever. */
function registries(served, calls = []) {
  return {
    calls,
    async published(sdk) {
      calls.push(["published", sdk.id]);
      const queue = served[sdk.id];
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return { version: next };
    },
  };
}
const local = { ts: "2.0.0", py: "3.0.0", go: "9.9.9" };
const localVersion = (sdk) => local[sdk.id];

test("waits, backing off from 10s to 60s, until each npm and PyPI SDK serves the default branch's version", async () => {
  const time = fakeTime();
  const lines = [];
  const client = registries({ ts: ["1.0.0", "1.0.0", "1.0.0", "1.0.0", "1.0.0", "2.0.0"], py: ["3.0.0"] });
  await waitForRegistries({ client, localVersion, ...time, log: (l) => lines.push(l) });
  assert.deepEqual(time.sleeps, [10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.ok(!client.calls.some(([, id]) => id === "go"), "Go isn't on a registry");
  assert.ok(!lines.some((l) => l.startsWith("::warning::")));
});

test("after 15 minutes it warns naming the SDK and both versions, and goes on", async () => {
  const time = fakeTime();
  const lines = [];
  const client = registries({ ts: ["2.0.0"], py: ["2.9.0"] });
  await waitForRegistries({ client, localVersion, ...time, log: (l) => lines.push(l) });
  assert.ok(time.clock() <= 15 * 60_000 && time.clock() >= 15 * 60_000 - 60_000, `waited ${time.clock()} ms`);
  assert.ok(time.sleeps.every((ms) => ms <= 60_000));
  assert.deepEqual(lines.filter((l) => l.startsWith("::warning::")), [
    "::warning::PyPI still serves uselemma-tracing 2.9.0, not 3.0.0 from the default branch, after 15 minutes; rerunning anyway.",
  ]);
});

test("a registry outage while waiting counts as not yet published", async () => {
  const time = fakeTime();
  const lines = [];
  const client = registries({ ts: [new Unavailable("npm is down"), "2.0.0"], py: ["3.0.0"] });
  await waitForRegistries({ client, localVersion, ...time, log: (l) => lines.push(l) });
  assert.deepEqual(time.sleeps, [10_000]);

  const down = fakeTime();
  await waitForRegistries({ client: registries({ ts: [new Unavailable("npm is down")], py: ["3.0.0"] }), localVersion, ...down, log: (l) => lines.push(l) });
  assert.ok(lines.includes("::warning::npm still serves @uselemma/tracing nothing (npm is down), not 2.0.0 from the default branch, after 15 minutes; rerunning anyway."), lines.join("\n"));
});

test("an unreadable version file on the default branch warns and isn't waited for", async () => {
  const time = fakeTime();
  const lines = [];
  const client = registries({ ts: ["2.0.0"], py: ["3.0.0"] });
  await waitForRegistries({ client, localVersion: (sdk) => { if (sdk.id === "py") throw new Error("Could not find the version in pyproject.toml."); return "2.0.0"; }, ...time, log: (l) => lines.push(l) });
  assert.ok(!client.calls.some(([, id]) => id === "py"));
  assert.ok(lines.some((l) => l.startsWith("::warning::") && /pyproject\.toml/.test(l)));
});

test("rerunDocsPrs waits for the registries before rerunning, and not for a Go tag", async () => {
  const order = [];
  const client = {
    ...registries({ ts: ["2.0.0"], py: ["3.0.0"] }),
    async published(sdk) { order.push(`published ${sdk.id}`); return { version: local[sdk.id] }; },
    async listOpenPulls() { order.push("list"); return []; },
  };
  const time = fakeTime();
  await rerunDocsPrs({ token: "t", repo: "uselemma/lemma", client, wait: true, localVersion, ...time, log: () => {} });
  assert.deepEqual(order, ["published ts", "published py", "list"]);
  order.length = 0;
  await rerunDocsPrs({ token: "t", repo: "uselemma/lemma", client, localVersion, ...time, log: () => {} });
  assert.deepEqual(order, ["list"]);
});
