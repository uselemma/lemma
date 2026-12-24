---
name: lemma-setup
description: >-
  Set up Lemma for an app from the dashboard's setup prompt: infer the project
  and agent names, ask how and what to instrument, approve the connection in
  the browser with `npx @uselemma/setup start` and `wait`, instrument with
  lemma-tracing, connect the Lemma MCP server, and record the first agent
  context. Use when the user pastes Lemma's setup prompt or asks to set up or
  connect Lemma. Do not use to fix traces already in Lemma
  (lemma-diagnostics) or to triage issues (lemma-mcp).
metadata:
  version: 1.2.3
---

# Lemma Setup

You are connecting this app to Lemma, so each run of its agent arrives as a trace, and connecting yourself to the Lemma MCP server. One browser approval by the user picks or creates the Lemma project and creates an ingest key for the app, which `npx @uselemma/setup` writes. The command also adds the Lemma MCP server to your MCP config without a key: you reach it signed in as the user, with OAuth, so you can do what their role allows in the organization they choose. You never see, copy, or ask for a key.

Work through the steps in order. Don't change application code before step 4.

## Rules

- Never print, copy, or ask for a Lemma key, and don't show the contents of `.env`, your MCP config, or the files the setup command writes.
- The setup command is the only writer of `LEMMA_API_KEY`. The `lemma-tracing` rule that you never write a key's value still holds.
- Ask before running the user's agent: a run calls their model provider.
- Preserve Langfuse or OpenTelemetry instrumentation for other monitoring unless the user asks you to remove it.

## 1. Infer the names

Read the codebase: package manifests, the README, the agent's entry points, and its model and tool calls. Decide these values:

- **Project name**: what the team calls this app, readable by people, for example `Support bot`. Take it from the package or repository name, or the README title. When the prompt has a `Lemma project:` line, for example `Lemma project: Support bot (0b7c2f1e-4d3a-4f6b-9c8d-1a2b3c4d5e6f)`, use the name before its last parentheses instead
- **Agent name**: the agent's root trace name, in lowercase letters, digits, and dashes, for example `support-bot`. If the code already sends traces to Lemma, reuse that name. With several agents, pick the main production one; the others belong to the scope question. Never `trace`
- **Harness**: your own id from the table below
- **Organization**: the slug in the last parentheses on the prompt's `Lemma organization:` line, for example `acme-inc-x1y2`. Skip it if the prompt has no such line
- **Project ID**: the ID in the last parentheses on the prompt's `Lemma project:` line, for example `0b7c2f1e-4d3a-4f6b-9c8d-1a2b3c4d5e6f`. The line names an existing Lemma project to connect. Skip it if the prompt has no such line
- **Lemma API**: the URL on the prompt's `Lemma API:` line, for example `https://dev.api.uselemma.ai`. Skip it if the prompt has no such line; setup then uses production
- **Framework** (optional): `vercel-ai`, `openai-agents`, `langchain`, `langgraph`, `mastra`, or `direct`
- **Repository** (optional): `owner/repo` from `git remote get-url origin`. Pass only `owner/repo`, never a remote URL, because one can contain credentials

| Coding agent | `--harness` |
| --- | --- |
| Claude Code | `claude-code` |
| Cursor | `cursor` |
| Codex | `codex` |
| OpenCode | `opencode` |
| Pi | `pi` |
| Hermes | `hermes` |
| OpenClaw | `openclaw` |
| Any other coding agent | `other` |

The user reviews the names and picks the project on the approval page, so don't ask for them here.

Also check the app's root, without reading file contents. Tell the user up front what setup will do differently:

- `.env` is a symlink, or isn't a regular file: setup won't write it, and saves `LEMMA_API_KEY` and `LEMMA_PROJECT_ID` (and `LEMMA_BASE_URL` when the prompt names a Lemma API) to a private file under `~/.lemma/setup/` instead, for the user to copy where the app loads its environment
- git tracks `.env` (`git ls-files --error-unmatch .env` exits with 0): setup won't write it either, saves the values to that private file, and says to run `git rm --cached .env`
- `wrangler.toml`, `wrangler.json`, or `wrangler.jsonc` is in the app's root: setup ends with an `npx wrangler secret put` command for each variable (`wrangler pages secret put` for a Pages project). Unless a Next.js, SvelteKit, or Nuxt config file is there too (their dev servers run in Node and load `.env`), the app is a Cloudflare Worker. Setup writes `.dev.vars` when it exists, when the app has no `.env` file, or when `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` (then wrangler loads no `.env` file into the Worker), and `.env` otherwise, since `wrangler dev` reads the `.env` files while there's no `.dev.vars`. When it writes `.dev.vars`, what this skill says about `.env` applies to `.dev.vars`, except that `wrangler dev` loads no `.env` file into the Worker once `.dev.vars` exists, so the user can't keep a tracked `.dev.vars` and put the values in `.env.local`: in step 3, ask them to untrack it; setup still adds placeholders to `.env.example`. When the Wrangler config declares secrets, sets a Lemma variable under `vars`, or names environments whose `.env.<environment>` file sets one, setup warns (step 3)
- `.env.example` is a symlink, or isn't a regular file: setup leaves it unchanged

If you know you run in a cloud sandbox or a remote virtual machine rather than on the user's own machine, for example a Claude Code cloud session, Codex cloud, a Cursor cloud agent, or a GitHub Codespace, tell the user up front: the key that setup saves stays in that environment and goes away with it, so their machine and their deployment need a key of their own, which they create in Lemma after setup. Otherwise assume you run on the user's machine. Setup recognizes a Claude Code cloud session, GitHub Codespaces, and GitHub Actions on its own, says so in its output, and, when it saves a new key, links the page to create one.

## 2. Ask the Approach and Scope questions

Ask two questions before you change code, and wait for both answers. Use your structured question tool if you have one (in Claude Code, `AskUserQuestion`); otherwise ask in chat.

**Approach** (choose one): how the app sends traces. Offer only the paths from `lemma-tracing` that fit this codebase. Say what each one changes, and mark the one you recommend:

- **Framework integration**: `vercelAI()`, the OpenAI Agents processor, the LangChain or LangGraph callback handler, or the Mastra exporter. Fewest code changes; the framework's lifecycle opens and closes each trace
- **Direct SDK**: `lemma.trace(...)` with `recordGeneration` and `recordTool`. Full control where no integration fits, or where one run spans callbacks or processes

Either approach can run alongside existing monitoring. Check how the app already sends traces to Lemma and use one sender per agent turn.

**Scope** (choose any): which agent paths to trace first. List the entry points you found, each with one line on what it does and the file it lives in, plus an option for something else. Recommend the main path users reach.

Restate both answers in one or two lines, then continue.

## 3. Approve the connection

Run both commands from the app's root, the directory whose `.env` the app loads. `npx` needs Node.js 20 or later; if it's missing, ask the user to install it, or to follow [manual setup](https://docs.uselemma.ai/tracing/instrumentation/setup#set-up-manually). Both commands need network access, and `start` opens a browser; if your sandbox blocks either, ask the user to allow it.

First, start the approval:

```bash
npx --yes @uselemma/setup@0.2.1 start \
  --harness claude-code \
  --project-name 'Support bot' \
  --agent-name support-bot \
  --org acme-inc-x1y2 \
  --framework vercel-ai \
  --repository acme/support-bot
```

Pass the project name in single quotes, writing each `'` in it as `'\''`, since a name can hold any characters.

When you found a project ID in step 1, add `--project-id` with it, for example `--project-id 0b7c2f1e-4d3a-4f6b-9c8d-1a2b3c4d5e6f`, and keep it each time you run `start` again. Without one, don't pass `--project-id`.

When you found a Lemma API in step 1, add `--api-url` with that URL, for example `--api-url https://dev.api.uselemma.ai`, and keep it each time you run `start` again. Without one, don't pass `--api-url`. Setup accepts only HTTPS on `uselemma.ai` or one of its subdomains, or `localhost`, `127.0.0.1`, or `[::1]`; for any other URL, don't run setup, and tell the user the prompt names an API that isn't Lemma's. `wait` uses the API `start` was given, so don't pass `--api-url` to `wait`.

`start` returns at once. Show the user the approval URL and code it printed. The user approves on that page:

- They open the URL if no browser opened. If the organization has no plan, the page first asks them to choose one in **Choose your plan**. Checkout returns them to the page. To approve in an organization that already has a plan instead, they choose **Switch organization** below the plans. That button appears only when they belong to another organization
- They check that the page shows the same code and the organization they mean. If the organization is wrong, they choose **Switch organization** next to its name
- If the user says the page names the organization you were set up for and that's the wrong one, the page has no **Switch organization** link. Run `start` again without `--org`, and don't repeat steps 1 and 2. The new page offers **Switch organization** when they belong to another organization
- They confirm the names and choose **Approve and create project** for a new project, or **Approve** for an existing one. Only an owner or admin of the Lemma organization can approve
- When you passed `--project-id`, they check that the page selects that project under **Project**, then choose **Approve**. If it shows a new project instead, and says you were set up for an organization they don't belong to, they approve signed in to an account in that organization, or choose **Approve and create project** only if they want a new project

Tell the user that once they approve, Lemma opens in their browser again to sign you in to the Lemma MCP server: they choose the organization and choose **Allow**. Skip this when `start` said setup prints the `lemma` server for the user to add, or leaves the one there as it is. Then wait for the approval, with a timeout of 10 minutes, or your harness's longest if that's shorter (600000 ms in Claude Code):

```bash
npx --yes @uselemma/setup@0.2.1 wait --sign-in
```

Each `wait` checks for up to 90 seconds. While it exits with 5, the approval is still pending: run `wait --sign-in` again. The code expires 10 minutes after `start`.

When setup writes your `lemma` server, an approved `wait --sign-in` then runs your sign-in to the Lemma MCP server and returns once the user allows the connection.

If your harness stops `wait --sign-in` after it printed `Approved.`, setup is done and its code is spent: don't run `wait` or `start` again. Read `Project ID:` and `Agent name:` from its output, act on any private file it names as for exit code 0, continue to step 4, and sign in at step 6.

When `wait` exits with 0, read `Project ID:` and `Agent name:` from its output. Use that agent name from here on: the user may have changed it on the approval page.

| Exit code | Meaning | Next step |
| --- | --- | --- |
| 0 | Approved; the ingest key is written, kept, or saved to a private file, and the `lemma` server is written, kept, or printed for the user to add, as `start`, or `wait` before it polled, announced | If the output names a private file under `~/.lemma/setup/`, give the user its path and what to copy from it; don't read it yourself. If it printed the `lemma` server, ask the user to add it where the output says. Continue to step 4 |
| 5 | Approval is still pending | Run `wait --sign-in` again |
| 2 | A flag is wrong | Fix the flag the message names, then run `start` again |
| 3 | The code expired | Run `start` again, and ask the user to approve within 10 minutes |
| 4 | Approval was denied or canceled | Ask the user; an owner or admin must approve. Then run `start` again |
| 1 | Anything else | Show the message. If it says coding-agent setup isn't available on this Lemma environment, point the user to [manual setup](https://docs.uselemma.ai/tracing/instrumentation/setup#set-up-manually). If a write failed after approval, the message says where the key went. When it names a private file under `~/.lemma/setup/`, give the user that path and what to copy from it, and don't read the file yourself. When it says setup could not save the key elsewhere, the key is lost: tell the user to run `start` again, and to revoke the unused `Setup: …` key under **Developer → API keys** in your organization settings. When it says `Add LEMMA_BASE_URL=… where the app loads its environment`, Lemma kept the key: add that line there (it isn't a secret). When it says `Remove LEMMA_BASE_URL from .env`, Lemma kept the key but setup couldn't edit the file: ask the user to delete that line, and don't open `.env` yourself. When it printed the `lemma` server because an MCP write failed, ask the user to add it where the output says. In these cases, read `Project ID:` and `Agent name:` from the output as for exit code 0, and continue to step 4 without running `start` again |

On success the command has written these:

- `.env`, or `.dev.vars` when step 1 says setup writes it (a Cloudflare Worker with a `.dev.vars` file or no `.env`): `LEMMA_API_KEY`, an ingest key that can only send traces to this project, and `LEMMA_PROJECT_ID`. With `--api-url`, also `LEMMA_BASE_URL`, which points the SDK at that API. A production setup removes a leftover `LEMMA_BASE_URL`. A key already in `.env` that Lemma confirms for the approved project is kept. When `.env` is a symlink, isn't a regular file, or is tracked by git, setup doesn't check a key in it, and the new values go to a private file under `~/.lemma/setup/` instead
- `.env.example`: empty `LEMMA_API_KEY=` and `LEMMA_PROJECT_ID=` placeholders, and `LEMMA_BASE_URL=` with `--api-url`, unless it is a symlink or isn't a regular file
- Your MCP config, as a `lemma` server with only its URL: through `claude mcp add-json` for Claude Code, and in the agent's own config file for Cursor, Codex, OpenCode, Pi, Hermes, and OpenClaw. A `lemma` server that already sends an API key is kept as it is, and needs no sign-in
- For `other`, or a config it can't edit safely, nothing: the output prints the `lemma` server and where to add it. Ask the user to add it there. For Claude Code, the output prints one `claude mcp add-json` command; you may run it as printed once the `claude` command is installed. Never add the server to the project's `.mcp.json`, which is committed

If the output warns that a file already sets `LEMMA_API_KEY`, `LEMMA_PROJECT_ID`, or `LEMMA_BASE_URL`, tell the user what the warning says and ask them to remove those lines before step 5. Don't open, edit, or print the file yourself. If it warns that the environment setup runs in already sets them, that is your own environment: run the app in step 5 without them, for example `env -u LEMMA_API_KEY -u LEMMA_PROJECT_ID <command>` with the names the warning listed, and tell the user to remove the export where it is set (a shell profile, `.envrc`, or an IDE run configuration) so their own runs use the new values.

If the output warns about a `.dev.vars.<environment>` file, ask the user to add the variables it names to that file too, without reading it. If it warns that the Wrangler config declares secrets, add the variables it names to `secrets.required` in that config. If it warns that the config sets a Lemma variable under `vars`, ask the user to remove that entry, without reading its value, and to redeploy if their deployment has it, before they run the `wrangler secret put` commands: wrangler refuses a secret whose name a var uses, and deploying the var deletes the secret. A `LEMMA_BASE_URL` there on a production setup would send traces to another API, so ask them to remove it too.

If the output warns that git doesn't ignore `.env`, add `.env` to `.gitignore`. If it says git tracks `.env`, `.gitignore` alone can't keep a key out of commits: ask the user before you add `.env` to `.gitignore` and run `git rm --cached .env` from the app's directory, as the output says. Committing that removes `.env` from the repository, and pulling the commit deletes `.env` from each teammate's working copy. If the user keeps `.env` tracked, they copy the values from the private file into a gitignored file the app loads, such as `.env.local` for Next.js, never into `.env`. If the output also says to revoke the `LEMMA_API_KEY` the tracked `.env` holds, tell the user: untracking doesn't remove a key already in git history, so they revoke it under **Developer → API keys** in their organization settings, in case it was pushed. Don't open `.env` to find the key.

## 4. Instrument with lemma-tracing

Follow the `lemma-tracing` skill with the Approach and Scope answers. If it isn't installed, fetch `https://raw.githubusercontent.com/uselemma/lemma/main/skills/lemma-tracing/SKILL.md`. These rules apply on top of it:

- The root trace `name` is the agent name from step 3, exactly
- `LEMMA_API_KEY` and `LEMMA_PROJECT_ID` are already in `.env`, with `LEMMA_BASE_URL` when you passed `--api-url`. When setup named a private file instead, they will be in `.env`, or in the gitignored file the user copies them into, once the user copies them. Don't ask for a key; its "Handing Back" section covers this case
- Where the SDK reads the process environment, don't pass `baseUrl` / `base_url`: it reads `LEMMA_BASE_URL` from there. That needs `@uselemma/tracing` or `uselemma-tracing` 7.14.0 or later; when the app pins an older version, upgrade it
- The process that runs the agent must load `.env`, or the file the user copied the values into. Next.js loads `.env`; a Node.js script needs `node --env-file=.env` or `dotenv`; Python needs `python-dotenv` or the framework's loader
- A Cloudflare Worker gets the values as bindings on its `env`: from the file setup wrote (`.dev.vars` or `.env`) under `wrangler dev`, and from secrets once deployed. Pass them to the SDK as the [Workers credentials section](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge#pass-credentials-from-bindings) shows, with `baseUrl` too when setup wrote `LEMMA_BASE_URL`
- A Node server built on Vite, such as SvelteKit, or Astro outside Cloudflare, can expose `.env` only through `import.meta.env` or `$env`, not `process.env`, which the SDK reads. If step 5 reports a missing key, pass `apiKey` and `projectId` from there, and `baseUrl` when setup wrote `LEMMA_BASE_URL`

## 5. Send the first trace

Ask the user before you run their agent. Run it once through a path in scope, in the runtime the app runs in: a local request to the dev server for a web app, the project's dev command for a Cloudflare Worker (`wrangler dev`, or `vite dev` with the Cloudflare Vite plugin), or the command itself for a command-line agent. A test or script that imports the agent runs in plain Node.js or Python, so it can pass while the app's own runtime sends nothing.

Set `LEMMA_DEBUG=1` for that run. For a Cloudflare Worker, append `--var LEMMA_DEBUG:1` to the project's `wrangler dev` command, keeping its other flags (`npm run dev -- --var LEMMA_DEBUG:1` when the `dev` script runs `wrangler dev`; `--binding LEMMA_DEBUG=1` for `wrangler pages dev`), and turn on debug mode when `env.LEMMA_DEBUG` is `1` where the client is built, as [Send the first trace from the Worker](https://docs.uselemma.ai/tracing/instrumentation/serverless-and-edge#send-the-first-trace-from-the-worker) shows. With the Cloudflare Vite plugin, which takes no `--var`, or in another runtime the shell's environment doesn't reach, call `enableDebugMode()` from `@uselemma/tracing` (`enable_debug_mode()` from `uselemma_tracing` in Python) when the app starts instead, and restore the code afterwards. Confirm the debug log shows `trace sent` with no `warnings`. In a new organization, Lemma's setup modal then checks that first trace.

Then confirm the trace went to the approved project and API: in the `[LEMMA:client] initialized` line, `projectId` must equal `Project ID:` from `wait`, and `baseUrl` must be the Lemma API setup used (`https://api.uselemma.ai` unless you passed `--api-url`). `trace sent` repeats the project ID (`project_id` in Python). A different value means a `LEMMA_PROJECT_ID` or `LEMMA_BASE_URL` from somewhere else, or one the code passes, wins over the one setup wrote. A `trace ingest failed` line in place of `trace sent` usually means a key or project ID from somewhere else wins over the one setup wrote; match its status and body to the list in the `lemma-tracing` skill's [Debug Missing Traces](../lemma-tracing/references/debug-mode.md#debug-missing-traces). `Missing LEMMA_API_KEY` or `Missing LEMMA_PROJECT_ID` at startup means the process didn't load the file setup wrote (see step 4), or an empty value from somewhere else wins. `.env.local` and a variable exported in the shell are the common sources, and setup warns about both. For a Worker, the cause can also be a `.dev.vars.<environment>` file the dev command loads for that environment in place of the file setup wrote, a `secrets.required` list in the Wrangler config that leaves the variable out (see step 3), or a value the code passes. Ask the user to remove the other value, without reading or printing it, or to add the variable to that `.dev.vars.<environment>` file; add it to `secrets.required` yourself. Then run the agent again.

If the user would rather not run it now, tell them the first trace appears under **Traces** in Lemma once the agent runs. In a new organization, Lemma's setup modal waits for that trace before it opens the dashboard.

## 6. Load the MCP server and record the agent's context

The Lemma tools answer only once you're signed in to the Lemma MCP server as the user. When setup writes your `lemma` server, step 3's `wait --sign-in` signs you in. The end of its output says whether the sign-in finished, unless setup kept a `lemma` server that sends an API key, which needs no sign-in:

- `MCP: signed in to Lemma.`: the user signed in during step 3
- A line with `to sign in to Lemma as yourself`, such as ``… run `(cd /path/to/app && codex mcp login lemma)` in a terminal``: the sign-in didn't finish, or setup printed the server for the user to add. Once the server is in place, ask the user to run the command in their own terminal, or to use the step inside your harness that the output names, such as `/mcp` in Claude Code. Lemma opens in their browser: they choose the organization and choose **Allow**
- Output whose last `MCP:` line is `MCP: signing in to Lemma with …`: your harness stopped `wait` during the sign-in. Ask the user to run the command that line names in their own terminal, or to use the step inside your harness, such as `/mcp` in Claude Code
- Only a step inside your harness: ask the user to do it

The approver in step 3 is an owner or admin, but anyone in the organization can sign in here; you then act with the role of whoever signs in.

Then load the Lemma MCP server the way the output says (for example `/mcp` in Claude Code, `/reload-mcp` in Hermes, a new Codex session). Ask the user to do it.

Once the Lemma tools are available, follow the `lemma-artifacts` skill for the project ID and agent name from step 3. If it isn't installed, fetch `https://raw.githubusercontent.com/uselemma/lemma/main/skills/lemma-artifacts/SKILL.md`. It records what the agent is for, and it asks the user to approve each claim before writing. If a Lemma tool says you're not signed in, ask the user to sign in again the same way. If the tools don't load in this session, say how to load them and offer to run `lemma-artifacts` next time.

## 7. Hand back

End with a short report:

- The project and agent names, and every file you changed
- That the key setup wrote or saved can only send traces to this project
- When you run in a cloud sandbox or remote virtual machine and setup saved a new key: that this key exists only there. Ask the user to create an ingest key for the project under **Developer → API keys** in their Lemma organization settings (setup prints the link when it recognized the environment), and to use it as `LEMMA_API_KEY` in their deployment and on their own machine
- The build and deploy steps that need attention, for example:
  - Add `LEMMA_API_KEY` and `LEMMA_PROJECT_ID`, and `LEMMA_BASE_URL` when setup wrote it, to the deployment's environment variables or secrets (Vercel, Railway, Fly.io, Docker, CI). With a Wrangler config, give the wrangler commands setup printed; when you added the variables to `secrets.required`, say that deploys fail until these commands run
  - Set `LEMMA_RELEASE` to the deployed version, such as the commit SHA, during deployment
  - Serverless functions and other short-lived processes must end and send each trace before they exit; `lemma-tracing` covers how
  - A container image or build that doesn't copy `.env` needs the variables set another way
- Any path in scope you didn't instrument, and why
