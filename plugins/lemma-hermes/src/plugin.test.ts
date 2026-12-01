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

import { rejectedCredentialNotice } from "../../../packages/ts/tracing/src/coding-agent-queue.js";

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
    "logs once at the next turn that Lemma rejected the stored key",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "lemma-hermes-rejected-"));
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
      await writeFile(
        join(dataDir, "last-error.json"),
        JSON.stringify({
          version: 1,
          credentialId: "credential-1",
          status: 401,
          rejectedAt: "2026-08-21T01:00:00.000Z",
          dropped: 3,
        }),
      );
      const script = String.raw`
import importlib.util, logging, pathlib, sys
logging.basicConfig(stream=sys.stdout, format="%(name)s|%(levelname)s|%(message)s")
plugin_path = pathlib.Path(sys.argv[1]) / "__init__.py"
spec = importlib.util.spec_from_file_location("lemma_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._spawn_flush = lambda: None
for index in range(2):
    module.on_pre_llm_call(session_id="session-1", turn_id=f"turn-{index}", user_message="Fix it")
`;
      const result = await run("python3", ["-c", script, pluginRoot], {
        env: { ...process.env, LEMMA_HERMES_DATA_DIR: dataDir },
      });
      const notice = await rejectedCredentialNotice(
        dataDir,
        "credential-1",
        "Hermes",
        "pnpm dlx @uselemma/hermes setup",
      );
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        `lemma|WARNING|${notice?.message}`,
      ]);
      expect(notice?.message).toContain("3 older traces were dropped");
    },
    15_000,
  );

  it("ships no MCP, skill, or OTLP configuration", async () => {
    const contents = await Promise.all(
      ["__init__.py", "plugin.yaml"].map((name) =>
        readFile(resolve(pluginRoot, name), "utf8"),
      ),
    );
    expect(contents.join("\n")).not.toContain("mcp_servers");
    expect(contents.join("\n")).not.toContain("register_skill");
    expect(contents.join("\n")).not.toContain("/otel/v1/traces");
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
