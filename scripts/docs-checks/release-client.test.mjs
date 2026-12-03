import { test } from "node:test";
import assert from "node:assert/strict";
import { makeClient, Unavailable } from "./release-client.mjs";
import { SDKS } from "./release-sdks.mjs";

const API = "https://api.github.com/repos/uselemma/lemma";
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init });

/** A fake fetch mapping URL (without host prefix handling) to a Response or function. */
function fake(routes, seen = []) {
  return async (url, opts) => {
    seen.push({ url: String(url), opts });
    const hit = routes[String(url)];
    if (hit === undefined) return new Response("{}", { status: 404 });
    if (hit instanceof Error) throw hit;
    return typeof hit === "function" ? hit() : hit;
  };
}
const gh = (routes, seen) => makeClient({ token: "t", repo: "uselemma/lemma", fetchImpl: fake(routes, seen) });

test("contains is true only when behind_by is 0", async () => {
  const cases = [[{ status: "ahead", behind_by: 0 }, true], [{ status: "identical", behind_by: 0 }, true], [{ status: "behind", behind_by: 2 }, false], [{ status: "diverged", behind_by: 1 }, false]];
  for (const [body, want] of cases) {
    const c = gh({ [`${API}/compare/abc...rel`]: json(body) });
    assert.equal(await c.contains("abc", "rel"), want);
  }
});

test("contains rejects Unavailable on 404", async () => {
  await assert.rejects(gh({}).contains("abc", "rel"), Unavailable);
});

test("pull returns null for 404 and for an issue payload", async () => {
  assert.equal(await gh({}).pull(5), null);
  const c = gh({ [`${API}/pulls/6`]: json({ number: 6, html_url: "x" }) });
  assert.equal(await c.pull(6), null);
});

test("pull maps fields and follows Link next for files", async () => {
  const pr = { number: 7, state: "closed", merged: true, merge_commit_sha: "m1", base: { ref: "main" }, head: { ref: "feat" }, body: "hi", user: { login: "u", type: "User" }, labels: [{ name: "a" }] };
  const p2 = `${API}/pulls/7/files?per_page=100&page=2`;
  const c = gh({
    [`${API}/pulls/7`]: json(pr),
    [`${API}/pulls/7/files?per_page=100`]: json([{ filename: "a.md" }], { headers: { Link: `<${p2}>; rel="next"` } }),
    [p2]: json([{ filename: "b.md", previous_filename: "old.md" }]),
  });
  assert.deepEqual(await c.pull(7), {
    number: 7, state: "closed", merged: true, mergeCommit: "m1", baseRef: "main", headRef: "feat", body: "hi",
    author: { login: "u", type: "User" }, labels: ["a"],
    files: [{ filename: "a.md" }, { filename: "b.md", previous_filename: "old.md" }],
  });
});

test("mergedPullForHead returns the merged one or null", async () => {
  const url = `${API}/pulls?state=closed&head=uselemma%3Afeat&per_page=100`;
  const c = gh({ [url]: json([{ number: 1, merged_at: null }, { number: 2, merged_at: "t", merge_commit_sha: "m", base: { ref: "main" } }]) });
  assert.deepEqual(await c.mergedPullForHead("feat"), { number: 2, mergeCommit: "m", baseRef: "main" });
  const none = gh({ [url]: json([{ number: 1, merged_at: null }]) });
  assert.equal(await none.mergedPullForHead("feat"), null);
});

test("labelAddedByHuman uses the latest labeled event", async () => {
  const url = `${API}/issues/3/events?per_page=100`;
  const bot = gh({ [url]: json([{ event: "labeled", label: { name: "x" }, actor: { type: "User" } }, { event: "labeled", label: { name: "x" }, actor: { type: "Bot" } }]) });
  assert.equal(await bot.labelAddedByHuman(3, "x"), false);
  const human = gh({ [url]: json([{ event: "labeled", label: { name: "x" }, actor: { type: "Bot" } }, { event: "labeled", label: { name: "x" }, actor: { type: "User" } }]) });
  assert.equal(await human.labelAddedByHuman(3, "x"), true);
  const none = gh({ [url]: json([]) });
  assert.equal(await none.labelAddedByHuman(3, "x"), false);
});

test("published reads npm and PyPI with the package name", async () => {
  const seen = [];
  const c = makeClient({ fetchImpl: fake({
    "https://registry.npmjs.org/@uselemma%2Ftracing": json({ "dist-tags": { latest: "1.2.3" } }),
    "https://pypi.org/pypi/uselemma-tracing/json": json({ info: { version: "0.4.0" } }),
  }, seen) });
  assert.deepEqual(await c.published(SDKS[0]), { version: "1.2.3" });
  assert.deepEqual(await c.published(SDKS[1]), { version: "0.4.0" });
  assert.equal(seen[0].opts?.headers?.Authorization, undefined);
});

test("published picks the newest Go tag by semver and dereferences annotated tags", async () => {
  const refs = [
    { ref: "refs/tags/packages/go/tracing/v0.9.0", object: { type: "commit", sha: "c9" } },
    { ref: "refs/tags/packages/go/tracing/v0.10.0", object: { type: "tag", sha: "t10" } },
    { ref: "refs/tags/packages/go/tracing/vjunk", object: { type: "commit", sha: "cx" } },
  ];
  const c = gh({
    [`${API}/git/matching-refs/tags/packages/go/tracing/v`]: json(refs),
    [`${API}/git/tags/t10`]: json({ object: { type: "commit", sha: "c10" } }),
  });
  assert.deepEqual(await c.published(SDKS[2]), { version: "0.10.0", commit: "c10" });
});

test("published Go with a lightweight tag uses the ref sha; no tags is Unavailable", async () => {
  const c = gh({ [`${API}/git/matching-refs/tags/packages/go/tracing/v`]: json([{ ref: "refs/tags/packages/go/tracing/v1.0.0", object: { type: "commit", sha: "c1" } }]) });
  assert.deepEqual(await c.published(SDKS[2]), { version: "1.0.0", commit: "c1" });
  await assert.rejects(gh({ [`${API}/git/matching-refs/tags/packages/go/tracing/v`]: json([]) }).published(SDKS[2]), Unavailable);
});

test("503 and thrown errors reject with Unavailable", async () => {
  await assert.rejects(gh({ [`${API}/pulls/1`]: new Response("", { status: 503 }) }).pull(1), Unavailable);
  await assert.rejects(gh({ [`${API}/pulls/1`]: new TypeError("fetch failed") }).pull(1), Unavailable);
  await assert.rejects(gh({ [`${API}/pulls/1`]: new Response("not json", { status: 200 }) }).pull(1), Unavailable);
});

test("no token rejects GitHub calls", async () => {
  const c = makeClient({ fetchImpl: fake({}) });
  await assert.rejects(c.pull(1), /GITHUB_TOKEN/);
});

test("GitHub calls send auth and version headers", async () => {
  const seen = [];
  await gh({ [`${API}/compare/a...b`]: json({ behind_by: 0 }) }, seen).contains("a", "b");
  assert.equal(seen[0].opts.headers.Authorization, "Bearer t");
  assert.equal(seen[0].opts.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.ok(seen[0].opts.signal);
});

test("listOpenPulls and pullFiles follow Link next", async () => {
  const open = `${API}/pulls?state=open&per_page=100`;
  const files = `${API}/pulls/5/files?per_page=100`;
  const c = gh({
    [open]: json([{ number: 4 }], { headers: { Link: `<${open}&page=2>; rel="next"` } }),
    [`${open}&page=2`]: json([{ number: 5 }]),
    [files]: json([{ filename: "a" }], { headers: { Link: `<${files}&page=2>; rel="next"` } }),
    [`${files}&page=2`]: json([{ filename: "b" }]),
  });
  assert.deepEqual((await c.listOpenPulls()).map((p) => p.number), [4, 5]);
  assert.deepEqual((await c.pullFiles(5)).map((f) => f.filename), ["a", "b"]);
});

test("latestDocsRunForHead returns the newest Docs run for a commit, or null", async () => {
  const url = `${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=abc&per_page=1`;
  assert.deepEqual(await gh({ [url]: json({ workflow_runs: [{ id: 9, status: "completed" }] }) }).latestDocsRunForHead("abc"), { id: 9, status: "completed" });
  assert.equal(await gh({ [url]: json({ workflow_runs: [] }) }).latestDocsRunForHead("abc"), null);
  await assert.rejects(gh({}).latestDocsRunForHead("abc"), Unavailable);
});

test("rerunWorkflowRun POSTs with the token, and a refusal is Unavailable naming the status", async () => {
  const url = `${API}/actions/runs/9/rerun`;
  const seen = [];
  await gh({ [url]: new Response(null, { status: 201 }) }, seen).rerunWorkflowRun(9);
  assert.equal(seen[0].opts.method, "POST");
  assert.equal(seen[0].opts.headers.Authorization, "Bearer t");
  await assert.rejects(gh({ [url]: new Response("{}", { status: 403 }) }).rerunWorkflowRun(9), (e) => e instanceof Unavailable && /403/.test(e.message));
  await assert.rejects(gh({}).rerunWorkflowRun(9), Unavailable);
});

test("the GitHub methods need a token and the repository passed in", async () => {
  const seen = [];
  const c = makeClient({ repo: "o/r", token: "t", fetchImpl: fake({ "https://api.github.com/repos/o/r/pulls?state=open&per_page=100": json([]) }, seen) });
  assert.deepEqual(await c.listOpenPulls(), []);
  await assert.rejects(makeClient({ fetchImpl: fake({}) }).rerunWorkflowRun(1), /GITHUB_TOKEN/);
});

test("the GitHub methods need the repository; the registries don't", async () => {
  const seen = [];
  const c = makeClient({ token: "t", fetchImpl: fake({ "https://pypi.org/pypi/uselemma-tracing/json": json({ info: { version: "1.0.0" } }) }, seen) });
  for (const call of [() => c.pull(1), () => c.listOpenPulls(), () => c.mergedPullForHead("feat"), () => c.rerunWorkflowRun(1)]) {
    await assert.rejects(call(), (e) => e instanceof Unavailable && e.message === "GITHUB_REPOSITORY is not set");
  }
  assert.ok(!seen.some((s) => s.url.includes("api.github.com")));
  assert.deepEqual(await c.published(SDKS.find((s) => s.id === "py")), { version: "1.0.0" });
});
