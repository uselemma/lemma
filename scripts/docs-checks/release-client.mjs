/** Thrown for any network, HTTP (other than the documented 404s) or parse failure. */
export class Unavailable extends Error {
  constructor(message) {
    super(message);
    this.name = "Unavailable";
  }
}

const GITHUB = "https://api.github.com";

/** Parses a plain major.minor.patch version, or null. */
function parseSemver(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Orders two [major, minor, patch] triples. */
function compare(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Client for the GitHub API and the package registries; all release-check network access goes through it. */
export function makeClient({ token, repo, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const base = `${GITHUB}/repos/${repo}`;

  /** Fetches a URL; returns the Response (404 included), throws Unavailable on other failures. */
  async function request(url, headers, method = "GET", body) {
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new Unavailable(`Could not reach ${new URL(url).host}: ${err.message}`);
    }
    if (!res.ok && res.status !== 404) throw new Unavailable(`${new URL(url).host} answered ${res.status} for ${method} ${url}.`);
    return res;
  }

  async function readJson(res, url) {
    try {
      return await res.json();
    } catch {
      throw new Unavailable(`${url} returned a response that is not JSON.`);
    }
  }

  /**
   * Calls a GitHub URL; returns { res, data } with data null on 404 when allow404, else 404 is Unavailable. Only a GET's
   * body is read. `body` is sent as JSON.
   */
  async function github(url, { allow404 = false, method = "GET", body } = {}) {
    if (!token) throw new Unavailable("GITHUB_TOKEN is not set");
    if (!repo) throw new Unavailable("GITHUB_REPOSITORY is not set");
    const res = await request(url, {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    }, method, body === undefined ? undefined : JSON.stringify(body));
    if (res.status === 404) {
      if (allow404) return { res, data: null };
      throw new Unavailable(`GitHub answered 404 for ${method} ${url}.`);
    }
    return { res, data: method === "GET" ? await readJson(res, url) : null };
  }

  /** GET every page of a GitHub list, following Link rel="next". `key` names the list inside a wrapping object. */
  async function githubList(url, key) {
    const items = [];
    for (let next = url; next; ) {
      const { res, data } = await github(next);
      const page = key ? data?.[key] : data;
      if (!Array.isArray(page)) throw new Unavailable(`${next} did not return a list.`);
      items.push(...page);
      next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
    }
    return items;
  }

  async function registry(url) {
    const res = await request(url, { Accept: "application/json" });
    if (res.status === 404) throw new Unavailable(`The registry has no package at ${url}.`);
    return readJson(res, url);
  }

  /** Every file a pull request changes, as GitHub returns them. */
  const pullFiles = (n) => githubList(`${base}/pulls/${n}/files?per_page=100`);

  return {
    /** Every open pull request, as GitHub returns them. */
    listOpenPulls: () => githubList(`${base}/pulls?state=open&per_page=100`),

    pullFiles,

    /** The newest Docs workflow run for a pull request's head commit, or null. */
    async latestDocsRunForHead(sha) {
      const { data } = await github(`${base}/actions/workflows/docs.yml/runs?event=pull_request&head_sha=${sha}&per_page=1`);
      return data?.workflow_runs?.[0] ?? null;
    },

    /** The jobs of a workflow run's latest attempt. */
    runJobs: (id) => githubList(`${base}/actions/runs/${id}/jobs?per_page=100`, "jobs"),

    /** Every status on a commit, newest first, with who posted each. */
    commitStatuses: (sha) => githubList(`${base}/commits/${sha}/statuses?per_page=100`),

    /** A pull request as GitHub returns it, or null when there is none. */
    async pullDetails(n) {
      const { data } = await github(`${base}/pulls/${n}`, { allow404: true });
      return data;
    },

    /** A file's text at a commit. */
    async fileText(path, ref) {
      const url = `${base}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`;
      const { data } = await github(url);
      if (data?.encoding !== "base64" || typeof data.content !== "string") throw new Unavailable(`GitHub didn't return the text of ${path}.`);
      return Buffer.from(data.content, "base64").toString("utf8");
    },

    /** Every commit on a pull request, as GitHub returns them. */
    pullCommits: (n) => githubList(`${base}/pulls/${n}/commits?per_page=100`),

    /** Squash-merges a pull request, only if its head is still `sha`. */
    async squashMerge(n, sha) {
      await github(`${base}/pulls/${n}/merge`, { method: "PUT", body: { merge_method: "squash", sha } });
    },

    /** Reruns a workflow run. */
    async rerunWorkflowRun(id) {
      await github(`${base}/actions/runs/${id}/rerun`, { method: "POST" });
    },

    async pull(n) {
      const { data: pr } = await github(`${base}/pulls/${n}`, { allow404: true });
      if (!pr || !("merge_commit_sha" in pr) || !pr.head) return null;
      const files = await pullFiles(n);
      return {
        number: pr.number,
        state: pr.state,
        merged: Boolean(pr.merged),
        mergeCommit: pr.merge_commit_sha ?? null,
        baseRef: pr.base?.ref,
        headRef: pr.head.ref,
        body: pr.body ?? "",
        author: { login: pr.user?.login, type: pr.user?.type },
        labels: (pr.labels ?? []).map((l) => l.name),
        files: files.map((f) => (f.previous_filename ? { filename: f.filename, previous_filename: f.previous_filename } : { filename: f.filename })),
      };
    },

    async mergedPullForHead(ref) {
      if (!repo) throw new Unavailable("GITHUB_REPOSITORY is not set");
      const owner = repo.split("/")[0];
      const list = await githubList(`${base}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${ref}`)}&per_page=100`);
      const hit = list.find((p) => p.merged_at);
      return hit ? { number: hit.number, mergeCommit: hit.merge_commit_sha ?? null, baseRef: hit.base?.ref } : null;
    },

    async labelAddedByHuman(n, label) {
      const events = await githubList(`${base}/issues/${n}/events?per_page=100`);
      const latest = events.filter((e) => e.event === "labeled" && e.label?.name === label).at(-1);
      return Boolean(latest) && latest.actor?.type !== "Bot";
    },

    async published(sdk) {
      if (sdk.registry === "npm") {
        const data = await registry(`https://registry.npmjs.org/${encodeURIComponent(sdk.packageName).replace("%40", "@")}`);
        const version = data?.["dist-tags"]?.latest;
        if (typeof version !== "string") throw new Unavailable(`npm has no latest version for ${sdk.packageName}.`);
        return { version };
      }
      if (sdk.registry === "pypi") {
        const data = await registry(`https://pypi.org/pypi/${sdk.packageName}/json`);
        const version = data?.info?.version;
        if (typeof version !== "string") throw new Unavailable(`PyPI has no version for ${sdk.packageName}.`);
        return { version };
      }
      const prefix = sdk.tagPrefix;
      const { data: refs } = await github(`${base}/git/matching-refs/tags/${prefix}`);
      let best = null;
      for (const r of Array.isArray(refs) ? refs : []) {
        const version = String(r.ref ?? "").replace(`refs/tags/${prefix}`, "");
        const parts = parseSemver(version);
        if (!parts) continue;
        if (!best || compare(parts, best.parts) > 0) best = { version, parts, object: r.object };
      }
      if (!best) throw new Unavailable(`GitHub has no ${prefix}* tags.`);
      let commit = best.object?.sha;
      if (best.object?.type === "tag") {
        const { data: tag } = await github(`${base}/git/tags/${best.object.sha}`);
        commit = tag?.object?.sha;
      }
      return { version: best.version, commit };
    },
  };
}
