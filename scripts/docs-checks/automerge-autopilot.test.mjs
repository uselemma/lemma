import { test } from "node:test";
import assert from "node:assert/strict";
import { automerge, docsProblem, filesProblem, pullProblem, reviewProblem } from "./automerge-autopilot.mjs";

const API = "https://api.github.com/repos/uselemma/lemma";
const SHA = "a".repeat(40);
const OPEN = `${API}/pulls?state=open&per_page=100`;
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init });

const pr = (over = {}) => ({
  number: 7,
  draft: false,
  user: { login: "mintlify[bot]" },
  head: { sha: SHA, repo: { full_name: "uselemma/lemma" } },
  base: { ref: "main", repo: { default_branch: "main" } },
  ...over,
});

/** Routes for a PR that passes every gate; tests override one route to fail one gate. */
const passing = (over = {}) => ({
  [`GET ${OPEN}`]: json([pr()]),
  [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/tracing/spans.mdx" }]),
  [`GET ${API}/commits/${SHA}/status?per_page=100`]: json({ statuses: [{ context: "Thermo-Nuclear Review", state: "success" }] }),
  [`GET ${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${SHA}&per_page=1`]: json({ workflow_runs: [{ id: 5, status: "completed" }] }),
  [`GET ${API}/actions/runs/5/jobs?per_page=100`]: json({ jobs: [{ name: "checks", conclusion: "success" }, { name: "release", conclusion: "success" }] }),
  [`PUT ${API}/pulls/7/merge`]: json({ merged: true }),
  ...over,
});

/** A fake fetch keyed by "METHOD url"; unknown routes answer 404. */
function fake(routes, seen) {
  return async (url, opts = {}) => {
    const key = `${opts.method ?? "GET"} ${url}`;
    seen.push({ key, opts });
    const hit = routes[key];
    if (hit === undefined) return new Response("{}", { status: 404 });
    return typeof hit === "function" ? hit() : hit;
  };
}

async function run(routes, sha = SHA) {
  const seen = [];
  const lines = [];
  const out = await automerge({ token: "t", repo: "uselemma/lemma", sha, fetchImpl: fake(routes, seen), log: (l) => lines.push(l) });
  return { ...out, seen, lines, puts: seen.filter((s) => s.key.startsWith("PUT")) };
}

test("squash-merges an Autopilot docs PR when every gate passes, pinned to the head it checked", async () => {
  const { ok, merged, puts } = await run(passing());
  assert.equal(ok, true);
  assert.deepEqual(merged, [7]);
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(puts[0].opts.body), { merge_method: "squash", sha: SHA });
});

for (const [name, over, reason] of [
  ["a human's PR", { [`GET ${OPEN}`]: json([pr({ user: { login: "someone" } })]) }, /not Autopilot/],
  ["a draft", { [`GET ${OPEN}`]: json([pr({ draft: true })]) }, /draft/],
  ["a PR from a fork", { [`GET ${OPEN}`]: json([pr({ head: { sha: SHA, repo: { full_name: "x/lemma" } } })]) }, /another repository/],
  ["a PR that changes a skill", { [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/a.mdx" }, { filename: "skills/lemma-tracing/SKILL.md" }]) }, /skills\/lemma-tracing/],
  ["a changelog PR", { [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/changelog/python.mdx" }]) }, /changelog/],
  ["a review that asked for changes", { [`GET ${API}/commits/${SHA}/status?per_page=100`]: json({ statuses: [{ context: "Thermo-Nuclear Review", state: "failure" }] }) }, /failure/],
  ["a review still running", { [`GET ${API}/commits/${SHA}/status?per_page=100`]: json({ statuses: [] }) }, /hasn't reported/],
  ["a skipped release job", { [`GET ${API}/actions/runs/5/jobs?per_page=100`]: json({ jobs: [{ name: "checks", conclusion: "success" }, { name: "release", conclusion: "skipped" }] }) }, /release job is skipped/],
  ["a failed release check", { [`GET ${API}/actions/runs/5/jobs?per_page=100`]: json({ jobs: [{ name: "checks", conclusion: "success" }, { name: "release", conclusion: "failure" }] }) }, /release job is failure/],
]) {
  test(`doesn't merge ${name}, and says why`, async () => {
    const { ok, merged, puts, lines } = await run(passing(over));
    assert.equal(ok, true);
    assert.deepEqual(merged, []);
    assert.equal(puts.length, 0);
    assert.ok(lines.some((l) => /#7: not merging/.test(l) && reason.test(l)), lines.join("\n"));
  });
}

test("ignores open PRs whose head is another commit", async () => {
  const { merged, puts } = await run(passing({ [`GET ${OPEN}`]: json([pr({ head: { sha: "b".repeat(40), repo: { full_name: "uselemma/lemma" } } })]) }));
  assert.deepEqual(merged, []);
  assert.equal(puts.length, 0);
});

test("a refused merge fails the run instead of passing quietly", async () => {
  const { ok, merged, lines } = await run(passing({ [`PUT ${API}/pulls/7/merge`]: new Response("{}", { status: 405 }) }));
  assert.equal(ok, false);
  assert.deepEqual(merged, []);
  assert.ok(lines.some((l) => l.startsWith("::error::#7") && /405/.test(l)));
});

test("refuses to run without a token or a full commit id", async () => {
  assert.equal((await run(passing(), "abc")).ok, false);
  const lines = [];
  const out = await automerge({ token: "", repo: "uselemma/lemma", sha: SHA, log: (l) => lines.push(l) });
  assert.equal(out.ok, false);
  assert.match(lines[0], /GITHUB_TOKEN/);
});

test("the gate helpers pass a clean case", () => {
  assert.equal(filesProblem([{ filename: "docs/a.mdx", previous_filename: "docs/b.mdx" }]), null);
  assert.match(filesProblem([{ filename: "docs/a.mdx", previous_filename: "skills/x.md" }]), /skills\/x\.md/);
  assert.match(filesProblem([{ filename: "docs/.mintlify/AGENTS.md" }]), /isn't a docs page/);
  assert.match(filesProblem([{ filename: "docs/changelog.mdx" }]), /changelog/);
  assert.match(filesProblem([]), /no files/);
  assert.equal(pullProblem(pr(), "uselemma/lemma"), null);
  assert.equal(reviewProblem([{ context: "Thermo-Nuclear Review", state: "success" }]), null);
  assert.match(docsProblem({ status: "in_progress" }, []), /in_progress/);
  assert.match(docsProblem(null, []), /no Docs run/);
});
