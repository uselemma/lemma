import { test } from "node:test";
import assert from "node:assert/strict";
import { automerge, fileForMergedPr, commitsProblem, docsProblem, fileCountProblem, filesProblem, pullProblem, reviewProblem } from "./automerge-autopilot.mjs";

const API = "https://api.github.com/repos/uselemma/lemma";
const SHA = "a".repeat(40);
const BASE = "f".repeat(40);
const OPEN = `${API}/pulls?state=open&per_page=100`;
const AUTOPILOT_COMMIT = { sha: "c1", author: { login: "mintlify[bot]" }, committer: { login: "web-flow" }, commit: { verification: { verified: true } } };
const b64 = (text) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
/** Linear's replies in order; empty means "the review issue already exists". */
let LINEAR_REPLIES = [];
const STATUSES = `${API}/commits/${SHA}/statuses?per_page=100`;
const REVIEW_OK = { context: "Thermo-Nuclear Review", state: "success", creator: { login: "lemma-code-review-publisher[bot]" } };
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init });

const pr = (over = {}) => ({
  number: 7,
  draft: false,
  user: { login: "mintlify[bot]" },
  head: { sha: SHA, repo: { full_name: "uselemma/lemma" } },
  base: { ref: "main", sha: BASE, repo: { default_branch: "main" } },
  ...over,
});

/** Routes for a PR that passes every gate; tests override one route to fail one gate. */
const passing = (over = {}) => ({
  [`GET ${OPEN}`]: json([pr()]),
  [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/tracing/spans.mdx", patch: "@@ -1 +1 @@\n-old\n+new text" }]),
  [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1 })),
  [`GET ${API}/pulls/7/commits?per_page=100`]: json([AUTOPILOT_COMMIT]),
  [`GET ${STATUSES}`]: json([REVIEW_OK]),
  [`GET ${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${SHA}&per_page=1`]: json({ workflow_runs: [{ id: 5, status: "completed", pull_requests: [{ number: 7 }] }] }),
  [`GET ${API}/actions/runs/5/jobs?per_page=100`]: json({ jobs: [{ name: "checks", conclusion: "success" }, { name: "release", conclusion: "success" }] }),
  [`GET ${API}/contents/docs/tracing/spans.mdx?ref=${SHA}`]: json(b64("<CardGroup cols={2}>\nnew text\n")),
  [`GET ${API}/contents/docs/tracing/spans.mdx?ref=${BASE}`]: json(b64("<CardGroup cols={2}>\nold\n")),
  [`PUT ${API}/pulls/7/merge`]: json({ merged: true }),
  [`POST https://api.linear.app/graphql`]: () => json(LINEAR_REPLIES.shift() ?? { data: { issues: { nodes: [{ identifier: "ENG-1" }] } } }),
  ...over,
});

/** A fake fetch keyed by "METHOD url"; unknown routes answer 404. */
function fake(routes, seen) {
  return async (url, opts = {}) => {
    const key = `${opts.method ?? "GET"} ${url}`;
    seen.push({ key, opts });
    const hit = routes[key];
    if (hit === undefined) return new Response("{}", { status: 404 });
    return typeof hit === "function" ? hit() : hit.clone();
  };
}

async function run(routes, sha = SHA) {
  const seen = [];
  const lines = [];
  const out = await automerge({ token: "t", repo: "uselemma/lemma", sha, linearKey: "lin", fetchImpl: fake(routes, seen), log: (l) => lines.push(l) });
  return { ...out, seen, lines, puts: seen.filter((s) => s.key.startsWith("PUT")) };
}

test("squash-merges an Autopilot docs PR when every gate passes, pinned to the head it checked", async () => {
  LINEAR_REPLIES = [];
  const { ok, merged, puts } = await run(passing());
  assert.equal(ok, true);
  assert.deepEqual(merged, [7]);
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(puts[0].opts.body), { merge_method: "squash", sha: SHA });
});

for (const [name, over, reason] of [
  ["a human's PR", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, user: { login: "someone" } })) }, /not Autopilot/],
  ["a draft", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, draft: true })) }, /draft/],
  ["a PR someone labeled to skip the release check", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, labels: [{ name: "release-check: skip" }] })) }, /release-check: skip/],
  ["a PR whose head moved", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, head: { sha: "b".repeat(40), repo: { full_name: "uselemma/lemma" } } })) }, /head moved/],
  ["a PR from a fork", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, head: { sha: SHA, repo: { full_name: "x/lemma" } } })) }, /another repository/],
  ["a Docs run still going", { [`GET ${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${SHA}&per_page=1`]: json({ workflow_runs: [{ id: 5, status: "in_progress", pull_requests: [{ number: 7 }] }] }) }, /in_progress/],
  ["a Docs run for another PR", { [`GET ${API}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${SHA}&per_page=1`]: json({ workflow_runs: [{ id: 5, status: "completed", pull_requests: [{ number: 8 }] }] }) }, /another PR/],
  ["a PR with a non-page file under docs/", { [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/custom.js" }]) }, /docs\/custom\.js/],
  ["a rename into the changelog", { [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/changelog/python.mdx", previous_filename: "docs/a.mdx" }]) }, /changelog/],
  ["a PR that changes a skill", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 2 })), [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/a.mdx" }, { filename: "skills/lemma-tracing/SKILL.md" }]) }, /skills\/lemma-tracing/],
  ["a changelog PR", { [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/changelog/python.mdx" }]) }, /changelog/],
  ["a review that asked for changes", { [`GET ${STATUSES}`]: json([{ ...REVIEW_OK, state: "failure" }, REVIEW_OK]) }, /failure/],
  ["a review still running", { [`GET ${STATUSES}`]: json([]) }, /hasn't reported/],
  ["a review status posted by someone other than the review app", { [`GET ${STATUSES}`]: json([{ ...REVIEW_OK, creator: { login: "someone" } }]) }, /not the review app/],
  ["a PR with a person's commit", { [`GET ${API}/pulls/7/commits?per_page=100`]: json([AUTOPILOT_COMMIT, { ...AUTOPILOT_COMMIT, sha: "c2abcdef", author: { login: "someone" } }]), [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 2, changed_files: 1 })) }, /c2abcde is by someone/],
  ["a pushed commit that claims Autopilot's email", { [`GET ${API}/pulls/7/commits?per_page=100`]: json([{ ...AUTOPILOT_COMMIT, committer: { login: "someone" }, commit: { verification: { verified: false } } }]) }, /made and signed through GitHub/],
  ["a PR whose commit list GitHub cut short", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 300, changed_files: 1 })) }, /listed 1 of its 300 commits/],
  ["a page that adds an export", {
    [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/a.mdx", status: "modified" }]),
    [`GET ${API}/contents/docs/a.mdx?ref=${SHA}`]: json(b64("text\n\nexport const X = () => null\n")),
    [`GET ${API}/contents/docs/a.mdx?ref=${BASE}`]: json(b64("text\n")),
  }, /docs\/a\.mdx adds code/],
  ["a PR that deletes an opening fence", {
    [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/a.mdx", status: "modified" }]),
    [`GET ${API}/contents/docs/a.mdx?ref=${SHA}`]: json(b64("prose\n<div onClick={x}>\n```\n")),
    [`GET ${API}/contents/docs/a.mdx?ref=${BASE}`]: json(b64("prose\n```\n<div onClick={x}>\n```\n")),
  }, /adds code/],
  ["a PR whose file list GitHub cut short", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 4000 })) }, /listed 1 of its 4000/],
  ["a PR that changes docs.json", { [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 2 })), [`GET ${API}/pulls/7/files?per_page=100`]: json([{ filename: "docs/a.mdx" }, { filename: "docs/docs.json" }]) }, /docs\/docs\.json/],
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

test("without a commit, sweeps every open Autopilot PR and skips the rest", async () => {
  const human = pr({ number: 9, user: { login: "someone" } });
  const seen = [];
  const out = await automerge({ token: "t", repo: "uselemma/lemma", linearKey: "lin", fetchImpl: fake(passing({ [`GET ${OPEN}`]: json([pr(), human]) }), seen), log: () => {} });
  assert.deepEqual(out.merged, [7]);
  assert.ok(!seen.some((s) => s.key.includes("/pulls/9")), "a human's PR isn't even looked up");
});

test("an API error fails the run", async () => {
  const { ok, merged } = await run(passing({ [`GET ${STATUSES}`]: new Response("{}", { status: 502 }) }));
  assert.equal(ok, false);
  assert.deepEqual(merged, []);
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
  assert.match(filesProblem([{ filename: "docs/logo.svg" }]), /isn't a docs page/);
  assert.equal(filesProblem([{ filename: "docs/images/spans.png" }]), null);
  assert.match(commitsProblem([], 0), /no commits/);
  assert.match(fileCountProblem({}, []), /didn't say/);
  assert.match(filesProblem([{ filename: "docs/changelog.mdx" }]), /changelog/);
  assert.match(filesProblem([]), /no files/);
  assert.equal(pullProblem(pr({ state: "open" }), "uselemma/lemma"), null);
  assert.equal(reviewProblem([REVIEW_OK]), null);
  assert.match(docsProblem({ status: "in_progress", pull_requests: [{ number: 7 }] }, [], 7), /in_progress/);
  assert.match(docsProblem(null, [], 7), /no Docs run/);
  assert.match(docsProblem({ id: 5, status: "completed", pull_requests: [{ number: 7 }] }, [{ name: "checks", conclusion: "success" }], 7), /release job didn't run/);
});

test("files a Docs review issue after merging, assigned to the key's owner", async () => {
  LINEAR_REPLIES = [
    { data: { issues: { nodes: [] } } },
    { data: { viewer: { id: "me" }, teams: { nodes: [{ id: "t", states: { nodes: [{ id: "s", name: "Todo" }] }, labels: { nodes: [{ id: "l" }] } }] }, projects: { nodes: [{ id: "p" }] } } },
    { data: { issueCreate: { success: true, issue: { identifier: "ENG-9" } } } },
  ];
  const { ok, merged, seen, lines } = await run(passing({ [`GET ${API}/pulls/7`]: json(pr({ state: "open", commits: 1, changed_files: 1, title: "Show typed spans", html_url: "https://github.com/uselemma/lemma/pull/7", body: "Based on #5" })) }));
  assert.equal(ok, true);
  assert.deepEqual(merged, [7]);
  const create = JSON.parse(seen.filter((s) => s.key.startsWith("POST")).at(-1).opts.body);
  assert.equal(create.variables.input.title, "Review docs: #7 Show typed spans");
  assert.deepEqual([create.variables.input.assigneeId, create.variables.input.labelIds, create.variables.input.projectId, create.variables.input.stateId], ["me", ["l"], "p", "s"]);
  assert.match(create.variables.input.description, /Based on #5/);
  assert.equal(seen.filter((s) => s.key.startsWith("POST"))[0].opts.headers.Authorization, "lin");
  assert.ok(lines.some((l) => /ENG-9/.test(l)));
});

test("a merged PR whose review issue fails fails the run, naming the PR", async () => {
  LINEAR_REPLIES = [{ errors: [{ message: "bad key" }] }];
  const { ok, merged, lines } = await run(passing());
  assert.equal(ok, false);
  assert.deepEqual(merged, [7]);
  assert.ok(lines.some((l) => /::error::#7 has no Docs review issue/.test(l) && /bad key/.test(l)));
});

test("without a Linear key nothing merges", async () => {
  const seen = [];
  const lines = [];
  const out = await automerge({ token: "t", repo: "uselemma/lemma", sha: SHA, fetchImpl: fake(passing(), seen), log: (l) => lines.push(l) });
  assert.deepEqual(out.merged, []);
  assert.equal(seen.length, 0);
  assert.match(lines[0], /LINEAR_API_KEY/);
});

test("files the review issue for a merged PR on demand, naming who merged it", async () => {
  LINEAR_REPLIES = [
    { data: { issues: { nodes: [] } } },
    { data: { viewer: { id: "me" }, teams: { nodes: [{ id: "t", states: { nodes: [{ id: "s", name: "Todo" }] }, labels: { nodes: [{ id: "l" }] } }] }, projects: { nodes: [{ id: "p" }] } } },
    { data: { issueCreate: { success: true, issue: { identifier: "ENG-10" } } } },
  ];
  const seen = [];
  const lines = [];
  const routes = passing({ [`GET ${API}/pulls/7`]: json(pr({ state: "closed", merged: true, changed_files: 1, merged_by: { login: "someone" }, title: "Typed spans", html_url: "https://github.com/uselemma/lemma/pull/7" })) });
  const out = await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7", linearKey: "lin", fetchImpl: fake(routes, seen), log: (l) => lines.push(l) });
  assert.equal(out.ok, true);
  assert.equal(out.id, "ENG-10");
  const create = JSON.parse(seen.filter((s) => s.key.startsWith("POST")).at(-1).opts.body);
  assert.match(create.variables.input.description, /was merged by someone/);
  assert.equal(seen.filter((s) => s.key.startsWith("PUT")).length, 0, "nothing is merged");
});

test("on demand, refuses an unmerged PR, a bad number and a missing key", async () => {
  const lines = [];
  const routes = passing({ [`GET ${API}/pulls/7`]: json(pr({ state: "open", merged: false })) });
  assert.equal((await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7", linearKey: "lin", fetchImpl: fake(routes, []), log: (l) => lines.push(l) })).ok, false);
  assert.ok(lines.some((l) => /isn't merged/.test(l)));
  assert.equal((await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7; rm", linearKey: "lin", log: () => {} })).ok, false);
  assert.equal((await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7", log: () => {} })).ok, false);
});

test("on demand, reuses the review issue that already exists", async () => {
  LINEAR_REPLIES = [{ data: { issues: { nodes: [{ identifier: "ENG-3" }] } } }];
  const seen = [];
  const routes = passing({ [`GET ${API}/pulls/7`]: json(pr({ state: "closed", merged: true, changed_files: 1 })) });
  const out = await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7", linearKey: "lin", fetchImpl: fake(routes, seen), log: () => {} });
  assert.equal(out.id, "ENG-3");
  assert.equal(seen.filter((s) => s.key.startsWith("POST")).length, 1, "only the lookup, no create");
});

test("on demand, refuses a file list GitHub cut short", async () => {
  const lines = [];
  const routes = passing({ [`GET ${API}/pulls/7`]: json(pr({ state: "closed", merged: true, changed_files: 4000 })) });
  const out = await fileForMergedPr({ token: "t", repo: "uselemma/lemma", prNumber: "7", linearKey: "lin", fetchImpl: fake(routes, []), log: (l) => lines.push(l) });
  assert.equal(out.ok, false);
  assert.ok(lines.some((l) => /listed 1 of its 4000/.test(l) && /review_issue_for_pr=7/.test(l)));
});
