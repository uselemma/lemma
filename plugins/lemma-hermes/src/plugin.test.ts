import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { versionedTraceEndpoint } from "../../../test-support/trace-endpoint.js";

const run = promisify(execFile);
const directories: string[] = [];
const pluginRoot = resolve("hermes-plugin/lemma");

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("Hermes native plugin", () => {
  it(
    "buffers lifecycle events and writes one sanitized pending turn",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-plugin-"));
      directories.push(dataDir);
      await writeFile(
        join(dataDir, "credentials.json"),
        JSON.stringify({
          version: 1,
          apiUrl: "https://dev.api.uselemma.ai",
          projectId: "project-1",
          credentialId: "credential-1",
          accessToken: "secret-token",
        }),
      );
      const script = String.raw`
import importlib.util, json, pathlib, sys
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._spawn_flush = lambda: None
module.on_pre_llm_call(session_id="session-1", turn_id="turn-1", user_message="Fix it", model="model-1", platform="cli")
module.on_pre_api_request(session_id="session-1", turn_id="turn-1", provider="provider-1", model="model-1")
module.on_pre_tool_call(session_id="session-1", turn_id="turn-1", tool_call_id="tool-1", tool_name="terminal", args={"command": "echo ok", "api_key": "do-not-store"})
module.on_post_tool_call(session_id="session-1", turn_id="turn-1", tool_call_id="tool-1", tool_name="terminal", result={"output": "ok", "access_token": "do-not-store"}, status="ok")
module.on_post_api_request(session_id="session-1", turn_id="turn-1", assistant_message={"content": "Done"}, provider="provider-1", response_model="model-1")
module.on_session_end(session_id="session-1", turn_id="turn-1", completed=True, model="model-1", platform="cli", turn_exit_reason="text_response(stop)")
`;
      await run("python3", ["-c", script, pluginRoot], {
        env: { ...process.env, LEMMA_HERMES_DATA_DIR: dataDir },
      });
      const pendingFiles = await readdir(join(dataDir, "pending"));
      expect(pendingFiles).toHaveLength(1);
      const pending = await readFile(
        join(dataDir, "pending", pendingFiles[0]),
        "utf8",
      );
      expect(pending).not.toContain("do-not-store");
      expect(JSON.parse(pending)).toMatchObject({
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-1",
        turn: {
          sessionId: "session-1",
          turnId: "turn-1",
          prompt: "Fix it",
          response: "Done",
          tools: [{ toolUseId: "tool-1", toolName: "terminal" }],
        },
      });
    },
    15_000,
  );

  it(
    "accumulates earliest generationStartedAt and latest generationEndedAt across multi-step API calls and records error on failed turns",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-multi-"));
      directories.push(dataDir);
      await writeFile(
        join(dataDir, "credentials.json"),
        JSON.stringify({
          version: 1,
          apiUrl: "https://dev.api.uselemma.ai",
          projectId: "project-1",
          credentialId: "credential-1",
          accessToken: "secret-token",
        }),
      );
      const script = String.raw`
import importlib.util, json, pathlib, sys
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._spawn_flush = lambda: None
timestamps = iter([
    "2026-08-21T01:00:00.000Z",  # pre_llm_call startedAt (turn-ok)
    "2026-08-21T01:00:00.000Z",  # pre_llm_call initial endedAt (turn-ok)
    "2026-08-21T01:00:00.200Z",  # pre_api_request #1
    "2026-08-21T01:00:01.000Z",  # post_api_request #1
    "2026-08-21T01:00:02.000Z",  # pre_api_request #2
    "2026-08-21T01:00:03.500Z",  # post_api_request #2
    "2026-08-21T01:00:04.000Z",  # session_end (turn-ok)
    "2026-08-21T01:01:00.000Z",  # pre_llm_call startedAt (turn-err)
    "2026-08-21T01:01:00.000Z",  # pre_llm_call initial endedAt (turn-err)
    "2026-08-21T01:01:00.100Z",  # pre_api_request
    "2026-08-21T01:01:01.000Z",  # on_api_request_error
    "2026-08-21T01:01:02.000Z",  # session_end (turn-err)
])
module._now = lambda: next(timestamps)

module.on_pre_llm_call(session_id="s-1", turn_id="turn-ok", user_message="Step 1 & 2", model="model-1")
module.on_pre_api_request(session_id="s-1", turn_id="turn-ok", provider="anthropic", model="model-1")
module.on_post_api_request(session_id="s-1", turn_id="turn-ok", assistant_message={"content": "Calling tool"})
module.on_pre_api_request(session_id="s-1", turn_id="turn-ok", provider="anthropic", model="model-1")
module.on_post_api_request(session_id="s-1", turn_id="turn-ok", assistant_message={"content": "Final answer"})
module.on_session_end(session_id="s-1", turn_id="turn-ok", completed=True)

module.on_pre_llm_call(session_id="s-1", turn_id="turn-err", user_message="Fail this", model="model-1")
module.on_pre_api_request(session_id="s-1", turn_id="turn-err", provider="anthropic", model="model-1")
module.on_api_request_error(session_id="s-1", turn_id="turn-err", error="API rate limit 429", retryable=False)
module.on_session_end(session_id="s-1", turn_id="turn-err", failed=True)
`;
      await run("python3", ["-c", script, pluginRoot], {
        env: { ...process.env, LEMMA_HERMES_DATA_DIR: dataDir },
      });
      const pendingFiles = (await readdir(join(dataDir, "pending"))).sort();
      expect(pendingFiles).toHaveLength(2);
      const turns = await Promise.all(
        pendingFiles.map(async (f) =>
          JSON.parse(await readFile(join(dataDir, "pending", f), "utf8")).turn,
        ),
      );
      const okTurn = turns.find((t) => t.turnId === "turn-ok");
      const errTurn = turns.find((t) => t.turnId === "turn-err");

      expect(okTurn).toMatchObject({
        generationStartedAt: "2026-08-21T01:00:00.200Z",
        generationEndedAt: "2026-08-21T01:00:03.500Z",
        response: "Final answer",
      });
      expect(errTurn).toMatchObject({
        error: "API rate limit 429",
        response: "",
        generationStartedAt: "2026-08-21T01:01:00.100Z",
        generationEndedAt: "2026-08-21T01:01:01.000Z",
      });
    },
    15_000,
  );

  describe("delivery start", () => {
    const credentials = JSON.stringify({
      version: 1,
      apiUrl: "https://dev.api.uselemma.ai",
      projectId: "project-1",
      credentialId: "credential-1",
      accessToken: "secret-token",
    });

    // Runs three turns with no `node` on PATH and prints the Lemma log lines,
    // the commands delivery was started with, and the pending count.
    async function runTurns(
      dataDir: string,
      prelude: string,
      root = pluginRoot,
    ): Promise<{ log: string[]; spawned: string[][]; pending: number }> {
      const script = String.raw`
import importlib.util, json, logging, os, pathlib, subprocess, sys
os.environ["PATH"] = os.path.join(sys.argv[2], "no-node-here")
os.environ.pop("NODE", None)
logging.basicConfig(stream=sys.stdout, format="%(name)s|%(levelname)s|%(message)s")
spawned = []
real_popen = subprocess.Popen
def popen(command, **kwargs):
    if os.path.basename(command[0]) == os.path.basename(sys.executable):
        spawned.append(command)
        return None
    return real_popen(command, **kwargs)
subprocess.Popen = popen
${prelude}
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
for index in range(3):
    module.on_pre_llm_call(session_id="session-1", turn_id=f"turn-{index}", user_message="Fix it")
    module.on_session_end(session_id="session-1", turn_id=f"turn-{index}", completed=True)
pending = pathlib.Path(sys.argv[2]) / "pending"
print("RESULT " + json.dumps({"spawned": spawned, "pending": len(list(pending.glob("*.json"))) if pending.exists() else 0}))
`;
      const result = await run("python3", ["-c", script, root, dataDir], {
        env: { ...process.env, LEMMA_HERMES_DATA_DIR: dataDir },
      });
      const lines = result.stdout.trim().split(/\r?\n/);
      const summary = JSON.parse(
        lines.find((line) => line.startsWith("RESULT "))!.slice(7),
      ) as { spawned: string[][]; pending: number };
      return {
        log: lines.filter((line) => line.startsWith("lemma|")),
        ...summary,
      };
    }

    async function dataDirWith(files: Record<string, string>): Promise<string> {
      const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-delivery-"));
      directories.push(dataDir);
      for (const [name, contents] of Object.entries(files)) {
        await writeFile(join(dataDir, name), contents);
      }
      return dataDir;
    }

    it(
      "starts delivery with the node setup recorded when PATH has none",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const { log, spawned } = await runTurns(
          dataDir,
          String.raw`(pathlib.Path(sys.argv[2]) / "node.json").write_text(json.dumps({"version": 1, "path": sys.executable}))`,
        );
        expect(log).toEqual([]);
        expect(spawned).toHaveLength(3);
        expect(spawned[0]?.[1]).toBe(
          join(await realpath(pluginRoot), "runtime", "flush.mjs"),
        );
      },
      15_000,
    );

    it(
      "logs one warning naming the fix when Node.js cannot be found",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const { log, spawned, pending } = await runTurns(dataDir, "");
        expect(spawned).toEqual([]);
        expect(pending).toBe(3);
        expect(log).toHaveLength(1);
        expect(log[0]).toMatch(/^lemma\|WARNING\|Lemma cannot send Hermes traces/);
        expect(log[0]).toContain("Node.js 20 or later");
        expect(log[0]).toContain("pnpm dlx @uselemma/hermes setup");
      },
      15_000,
    );

    it(
      "logs one warning when NODE cannot start",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const { log, pending } = await runTurns(
          dataDir,
          String.raw`os.environ["NODE"] = os.path.join(sys.argv[2], "missing-node")`,
        );
        expect(pending).toBe(3);
        expect(log).toHaveLength(1);
        expect(log[0]).toContain("missing-node failed");
      },
      15_000,
    );

    it(
      "prefers NODE over the recorded node",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const { log, spawned } = await runTurns(
          dataDir,
          String.raw`(pathlib.Path(sys.argv[2]) / "node.json").write_text(json.dumps({"version": 1, "path": os.path.join(sys.argv[2], "stale-node")}))
os.environ["NODE"] = sys.executable`,
        );
        expect(log).toEqual([]);
        expect(spawned).toHaveLength(3);
      },
      15_000,
    );

    it(
      "falls back to PATH when the recorded node is gone",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const { log, spawned } = await runTurns(
          dataDir,
          String.raw`(pathlib.Path(sys.argv[2]) / "node.json").write_text(json.dumps({"version": 1, "path": os.path.join(sys.argv[2], "stale-node")}))`,
        );
        expect(spawned).toEqual([]);
        expect(log).toHaveLength(1);
        expect(log[0]).toContain("starting node failed");
      },
      15_000,
    );

    it(
      "logs one warning when the delivery runtime is missing",
      async () => {
        const dataDir = await dataDirWith({ "credentials.json": credentials });
        const root = join(dataDir, "plugin");
        await mkdir(root);
        await copyFile(join(pluginRoot, "__init__.py"), join(root, "__init__.py"));
        const { log, spawned, pending } = await runTurns(
          dataDir,
          String.raw`os.environ["NODE"] = sys.executable`,
          root,
        );
        expect(spawned).toEqual([]);
        expect(pending).toBe(3);
        expect(log).toHaveLength(1);
        expect(log[0]).toMatch(/^lemma\|WARNING\|.*flush\.mjs is missing/);
        expect(log[0]).toContain("pnpm dlx @uselemma/hermes setup");
      },
      15_000,
    );

    it(
      "logs one warning when setup has not stored credentials",
      async () => {
        const dataDir = await dataDirWith({});
        const { log, pending } = await runTurns(dataDir, "");
        expect(pending).toBe(0);
        expect(log).toHaveLength(1);
        expect(log[0]).toContain("credentials are missing or invalid");
        expect(log[0]).toContain("pnpm dlx @uselemma/hermes setup");
      },
      15_000,
    );
  });

  it(
    "logs the runtime's notice once, and drops only after claiming them",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-notice-"));
      directories.push(dataDir);
      await writeFile(
        join(dataDir, "credentials.json"),
        JSON.stringify({
          version: 1,
          apiUrl: "https://dev.api.uselemma.ai",
          projectId: "project-1",
          credentialId: "credential-1",
          accessToken: "secret-token",
        }),
      );
      await mkdir(join(dataDir, "dropped"));
      for (const name of ["1-aa.json", "2-bb.json"]) {
        await writeFile(join(dataDir, "dropped", name), '{"version":1,"count":1}');
      }
      const script = String.raw`
import importlib.util, json, logging, pathlib, sys
logging.basicConfig(stream=sys.stdout, format="%(name)s|%(levelname)s|%(message)s")
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
data_dir = pathlib.Path(sys.argv[2])
notices = [
    ("rejected", "rejected:1", "credential-1", []),
    ("rejected", "rejected:1", "credential-1", []),
    ("dropped", "dropped:x", "credential-1", ["dropped/1-aa.json", "../credentials.json"]),
    ("dropped", "dropped:y", "credential-1", ["dropped/1-aa.json"]),
    ("rejected", "rejected:2", "credential-old", ["dropped/2-bb.json"]),
]
for kind, notice_id, credential_id, records in notices:
    (data_dir / "notice.json").write_text(json.dumps({"version": 1, "kind": kind, "id": notice_id, "credentialId": credential_id, "message": f"notice {notice_id}", "dropRecords": records}))
    module.on_pre_llm_call(session_id="session-1", turn_id=notice_id, user_message="Fix it")
    print("FILES " + " ".join(sorted(path.relative_to(data_dir).as_posix() for path in data_dir.rglob("*.json"))))
`;
      const result = await run("python3", ["-c", script, pluginRoot, dataDir], {
        env: { ...process.env, LEMMA_HERMES_DATA_DIR: dataDir },
      });
      const files = "credentials.json dropped/1-aa.json dropped/2-bb.json";
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        "lemma|WARNING|notice rejected:1",
        `FILES ${files} notice.json`,
        `FILES ${files} notice.json`,
        "lemma|WARNING|notice dropped:x",
        "FILES credentials.json dropped/2-bb.json",
        "FILES credentials.json dropped/2-bb.json",
        "FILES credentials.json dropped/2-bb.json notice.json",
      ]);
    },
    15_000,
  );

  it("ships no MCP, skills, or versioned trace endpoint", async () => {
    const contents = await Promise.all(
      ["__init__.py", "plugin.yaml"].map((name) =>
        readFile(resolve(pluginRoot, name), "utf8"),
      ),
    );
    expect(contents.join("\n")).not.toContain("mcp_servers");
    expect(contents.join("\n")).not.toContain("register_skill");
    expect(contents.join("\n")).not.toMatch(versionedTraceEndpoint);
  });

  it("discovers the setup data directory from Hermes home", async () => {
    const hermesHome = await mkdtemp(join(tmpdir(), "lemma-hermes-home-"));
    const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-custom-"));
    directories.push(hermesHome, dataDir);
    await writeFile(
      join(dataDir, "credentials.json"),
      JSON.stringify({
        version: 1,
        apiUrl: "https://dev.api.uselemma.ai",
        projectId: "project-1",
        credentialId: "credential-1",
        accessToken: "secret-token",
      }),
    );
    await mkdir(join(hermesHome, "lemma"), { recursive: true });
    await writeFile(
      join(hermesHome, "lemma", "data-dir-location.json"),
      JSON.stringify({ version: 1, dataDir }),
    );
    const script = String.raw`
import importlib.util, pathlib, sys
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._spawn_flush = lambda: None
module.on_pre_llm_call(session_id="session-1", turn_id="turn-1", user_message="Fix it")
module.on_session_end(session_id="session-1", turn_id="turn-1", completed=True)
print(module._data_dir())
`;
    const result = await run("python3", ["-c", script, pluginRoot], {
      env: { ...process.env, HERMES_HOME: hermesHome, LEMMA_HERMES_DATA_DIR: "" },
    });

    expect(await realpath(result.stdout.trim())).toBe(await realpath(dataDir));
    expect(await readdir(join(dataDir, "pending"))).toHaveLength(1);
  });
});
