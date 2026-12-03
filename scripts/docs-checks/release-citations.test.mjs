import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCitations } from "./release-citations.mjs";

test("reads #N and PR links only from lines starting 'Based on'", () => {
  const body = "Fixes #281.\nBased on [x](https://github.com/uselemma/lemma/pull/191), #207 and #235.\nbased on #207\nShips #274";
  assert.deepEqual(parseCitations(body, 300).cited, [191, 207, 235]);
});
test("ignores code spans, fences, other repositories and the PR's own number", () => {
  const body = "Based on `#12`, #300, https://github.com/other/repo/pull/5, #40\n```\nBased on #41\n```";
  const r = parseCitations(body, 300);
  assert.deepEqual(r.cited, [40]);
  assert.ok(r.ignored.some((x) => x.includes("other/repo")) && r.ignored.some((x) => x.includes("300")));
});
test("an empty or missing body cites nothing", () => {
  assert.deepEqual(parseCitations(null, 1).cited, []);
});
test("accepts http, www and mixed-case variants of this repository", () => {
  const body = "Based on http://www.github.com/UseLemma/Lemma/pull/12 and https://GitHub.com/uselemma/lemma/pull/13";
  assert.deepEqual(parseCitations(body, 1).cited, [12, 13]);
});
test("a Markdown link to a PR is decided by its URL, not its #N text", () => {
  const body = "Based on [#12](https://github.com/uselemma/platform/pull/12), [#13](https://github.com/uselemma/lemma/pull/14) and [see](https://github.com/uselemma/lemma/pull/15)";
  const r = parseCitations(body, 1);
  assert.deepEqual(r.cited, [14, 15]);
  assert.deepEqual(r.ignored, ["https://github.com/uselemma/platform/pull/12 (another repository)"]);
});
