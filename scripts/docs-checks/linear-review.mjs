// Files a "Docs review" issue in Linear for each Autopilot PR the auto-merge merges, so the owner reviews merged docs
// from one queue (ENG-4083). Looks up its team, project, label and status by name, and assigns the issue to the owner
// of LINEAR_API_KEY, so no Linear ids live in this repository.

/** Where review issues go. A rename in Linear means changing these. */
export const LINEAR_TEAM_KEY = "ENG";
export const LINEAR_PROJECT = "Auto docs pilot";
export const LINEAR_LABEL = "Docs review";
export const LINEAR_STATE = "Todo";
const LINEAR_API = "https://api.linear.app/graphql";
/** The account the auto-merge merges as; any other merger is named in the description. */
const AUTO_MERGER = "github-actions[bot]";

/** The title prefix that identifies PR `n`'s review issue; the trailing space keeps #31 from matching #310. */
export const titlePrefix = (n) => `Review docs: #${n} `;

/** The review issue's description: what merged, from which code PRs, and what to do. */
export function reviewDescription(pr, files) {
  const basedOn = (pr.body ?? "").split("\n").filter((l) => /^\s*Based on\b/i.test(l)).map((l) => l.trim());
  return [
    pr.merged_by?.login && pr.merged_by.login !== AUTO_MERGER
      ? `[#${pr.number}](${pr.html_url}) was merged by ${pr.merged_by.login}.`
      : `Autopilot's [#${pr.number}](${pr.html_url}) merged on its own after the Docs checks, the release check and the Thermo-Nuclear review passed.`,
    "",
    "**Files**",
    ...files.map((f) => `* \`${f.filename}\``),
    ...(basedOn.length ? ["", "**Code it documents**", ...basedOn.map((l) => `* ${l}`)] : []),
    "",
    "Mark this Done if the docs are right. If not, comment what's wrong and ask a Claude session to open the fix PR.",
  ].join("\n");
}

/** Calls Linear's GraphQL API; throws with Linear's message on any error. */
async function linear(apiKey, query, variables, fetchImpl, timeoutMs) {
  let res;
  try {
    res = await fetchImpl(LINEAR_API, {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Could not reach Linear: ${err.message}`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.errors?.length) throw new Error(`Linear answered ${res.status}: ${data?.errors?.[0]?.message ?? "no usable response"}`);
  return data.data;
}

/** Creates PR `pr`'s review issue unless one exists; returns its identifier. */
export async function fileReviewIssue({ apiKey, pr, files, fetchImpl = fetch, timeoutMs = 20_000 }) {
  const ask = (q, v) => linear(apiKey, q, v, fetchImpl, timeoutMs);
  const prefix = titlePrefix(pr.number);
  const found = await ask(
    `query($team: String!, $prefix: String!) { issues(filter: { team: { key: { eq: $team } }, title: { startsWith: $prefix } }) { nodes { identifier } } }`,
    { team: LINEAR_TEAM_KEY, prefix },
  );
  const existing = found.issues.nodes[0];
  if (existing) return existing.identifier;

  const ids = await ask(
    `query($team: String!, $project: String!, $label: String!) {
      viewer { id }
      teams(filter: { key: { eq: $team } }) { nodes { id states { nodes { id name } } labels(filter: { name: { eq: $label } }) { nodes { id } } } }
      projects(filter: { name: { eq: $project } }) { nodes { id } }
    }`,
    { team: LINEAR_TEAM_KEY, project: LINEAR_PROJECT, label: LINEAR_LABEL },
  );
  const team = ids.teams.nodes[0];
  const project = ids.projects.nodes[0];
  const label = team?.labels.nodes[0];
  const state = team?.states.nodes.find((s) => s.name === LINEAR_STATE);
  const missing = [!team && `team ${LINEAR_TEAM_KEY}`, !project && `project "${LINEAR_PROJECT}"`, !label && `label "${LINEAR_LABEL}"`, !state && `status "${LINEAR_STATE}"`].filter(Boolean);
  if (missing.length) throw new Error(`Linear has no ${missing.join(", ")}.`);

  const made = await ask(
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier } } }`,
    { input: {
      teamId: team.id, projectId: project.id, labelIds: [label.id], stateId: state.id, assigneeId: ids.viewer.id,
      title: `${prefix}${pr.title}`, description: reviewDescription(pr, files),
    } },
  );
  if (!made.issueCreate.success) throw new Error("Linear didn't create the issue.");
  return made.issueCreate.issue.identifier;
}
