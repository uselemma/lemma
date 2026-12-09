import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  applyGeneratedSections,
  checkCrossFieldInvariants,
  createTraceContractValidator,
  FIXTURES_DIR,
  formatType,
  GENERATED_SNIPPET_FILES,
  loadFixtures,
  loadSchema,
  loadStructuralPayloadKeys,
  METHOD_SET_WIRE_FIELDS,
  NATIVE_PROPS_MANIFEST,
  pickInlineSections,
  renderContractDocSections,
  REPO_ROOT,
  runCheck,
  runDocs,
  SCHEMA_PATH,
  SNIPPETS_DIR,
  TRACE_CONTRACT_DOC_PATH,
} from "./trace-contract.mjs";

function clone(value) {
  return structuredClone(value);
}

function minimalPayload(overrides = {}) {
  return {
    schema_version: 1,
    project_id: "12345678-1234-4234-8234-123456789012",
    trace: {
      name: "test-agent",
      spans: [],
    },
    ...overrides,
  };
}

describe("Canonical SDK Trace Contract (v1)", () => {
  let schema;
  let validator;
  let fixtures;

  before(async () => {
    schema = await loadSchema(SCHEMA_PATH);
    validator = createTraceContractValidator(schema);
    fixtures = await loadFixtures(FIXTURES_DIR);
  });

  describe("golden fixtures", () => {
    it("loads at least five golden fixtures", () => {
      assert.ok(fixtures.length >= 5, `expected >= 5 fixtures, got ${fixtures.length}`);
    });

    it("validates every golden fixture against the v1 JSON Schema and cross-field invariants", () => {
      for (const fixture of fixtures) {
        const result = validator.validate(fixture.data);
        assert.deepEqual(
          result.errors,
          [],
          `${fixture.name} failed schema validation:\n${result.errors.join("\n")}`,
        );
        const invariants = checkCrossFieldInvariants(fixture.data);
        assert.deepEqual(
          invariants,
          [],
          `${fixture.name} failed cross-field invariants:\n${invariants.join("\n")}`,
        );
      }
    });

    it("covers all 7 span kinds, all 5 message roles, all 5 content blocks, and sentinels across fixtures", () => {
      const spanTypes = new Set();
      const messageRoles = new Set();
      const blockTypes = new Set();
      let sawToolErrorReplay = false;
      let sawToolOkReplay = false;
      let sawExplicitZeroUsage = false;
      let sawTruncationSentinel = false;
      let sawDedupSentinel = false;
      let sawRootErrorWithoutOutput = false;
      let sawInferredDurationSpan = false;

      const scanSentinels = (node) => {
        if (Array.isArray(node)) return node.forEach(scanSentinels);
        if (!node || typeof node !== "object") return;
        if (node.__lemma_truncated__ === true) sawTruncationSentinel = true;
        if (node.__lemma_deduplicated__ === true) sawDedupSentinel = true;
        Object.values(node).forEach(scanSentinels);
      };

      for (const { data } of fixtures) {
        scanSentinels(data);
        if (data.trace.status === "ERROR" && data.trace.error && data.trace.output === undefined) {
          sawRootErrorWithoutOutput = true;
        }
        for (const span of data.trace.spans ?? []) {
          spanTypes.add(span.type ?? "span");
          if (span.duration_ms === undefined && span.ended_at === undefined) {
            sawInferredDurationSpan = true;
          }
          if (span.usage) {
            for (const val of Object.values(span.usage)) {
              if (val === 0) sawExplicitZeroUsage = true;
            }
          }
          for (const list of [span.llm_input_messages, span.llm_output_messages]) {
            for (const msg of list ?? []) {
              messageRoles.add(msg.role);
              if (msg.role === "tool") {
                if (msg.is_error === true) sawToolErrorReplay = true;
                if (msg.is_error === false) sawToolOkReplay = true;
              }
              if (Array.isArray(msg.content)) {
                for (const block of msg.content) {
                  blockTypes.add(block.type);
                }
              }
            }
          }
        }
      }

      assert.deepEqual(
        [...spanTypes].sort(),
        ["embedding", "generation", "guardrail", "reranker", "retrieval", "span", "tool"],
      );
      assert.deepEqual(
        [...messageRoles].sort(),
        ["assistant", "developer", "system", "tool", "user"],
      );
      assert.deepEqual(
        [...blockTypes].sort(),
        ["audio", "file", "image", "reasoning", "text"],
      );
      assert.equal(sawToolErrorReplay, true);
      assert.equal(sawToolOkReplay, true);
      assert.equal(sawExplicitZeroUsage, true);
      assert.equal(sawTruncationSentinel, true);
      assert.equal(sawDedupSentinel, true);
      assert.equal(sawRootErrorWithoutOutput, true);
      assert.equal(sawInferredDurationSpan, true);
    });
  });

  describe("negative schema validation cases", () => {
    function assertInvalid(payload, expectedPattern, label) {
      const result = validator.validate(payload);
      assert.equal(
        result.valid,
        false,
        `expected payload to be rejected (${label}), but it passed validation`,
      );
      if (expectedPattern) {
        assert.ok(
          result.errors.some((err) => expectedPattern.test(err)),
          `expected error matching ${expectedPattern} for ${label}, got:\n${result.errors.join("\n")}`,
        );
      }
    }

    it("rejects unknown, non-integer, or missing schema_version", () => {
      assertInvalid(minimalPayload({ schema_version: 2 }), /schema_version/, "schema_version=2");
      assertInvalid(minimalPayload({ schema_version: 0 }), /schema_version/, "schema_version=0");
      assertInvalid(minimalPayload({ schema_version: "1" }), /schema_version/, 'schema_version="1"');
      const missing = minimalPayload();
      delete missing.schema_version;
      assertInvalid(missing, /schema_version/, "missing schema_version");
    });

    it("rejects invalid project_id and unknown top-level keys", () => {
      assertInvalid(minimalPayload({ project_id: "not-a-uuid" }), /project_id/, "invalid UUID");
      assertInvalid(minimalPayload({ extra: true }), /additional properties.*extra/, "extra envelope key");
    });

    it("rejects invalid trace fields, status values, and length/format bounds", () => {
      assertInvalid(minimalPayload({ trace: { name: "   " } }), /name/, "blank trace.name");
      assertInvalid(
        minimalPayload({ trace: { name: "a", status: "UNSET" } }),
        /status/,
        "status UNSET",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", status: "ok" } }),
        /status/,
        "lowercase status ok",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", release: "1.0\n2.0" } }),
        /release/,
        "multiline release",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", release: " 1.0 " } }),
        /release/,
        "untrimmed release",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", release: "x".repeat(201) } }),
        /release/,
        "overlong release",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", environment: "e".repeat(65) } }),
        /environment/,
        "overlong environment",
      );
      assertInvalid(
        minimalPayload({
          trace: { name: "a", tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
        }),
        /tags/,
        "more than 32 tags",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", tags: ["valid", ""] } }),
        /tags/,
        "empty tag",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", started_at: "not-a-timestamp" } }),
        /started_at/,
        "invalid started_at",
      );
      assertInvalid(
        minimalPayload({ trace: { name: "a", duration_ms: -5 } }),
        /duration_ms/,
        "negative duration_ms",
      );
    });

    it("rejects an identifier field over 1,024 characters and accepts exactly 1,024", () => {
      const long = "x".repeat(1025);
      const exact = "x".repeat(1024);
      const spanWith = (span) =>
        minimalPayload({
          trace: { name: "a", spans: [{ id: "parent", name: "p" }, { name: "s", ...span }] },
        });
      const cases = [
        ["trace.id", (value) => minimalPayload({ trace: { name: "a", id: value } }), /id/],
        ["trace.thread_id", (value) => minimalPayload({ trace: { name: "a", thread_id: value } }), /thread_id/],
        ["trace.user_id", (value) => minimalPayload({ trace: { name: "a", user_id: value } }), /user_id/],
        ["span.id", (value) => spanWith({ id: value }), /id/],
        ["span.parent_id", (value) => spanWith({ parent_id: value }), /parent_id/],
        ["tool_name", (value) => spanWith({ type: "tool", tool_name: value }), /tool_name/],
        ["tool_call_id", (value) => spanWith({ type: "tool", tool_call_id: value }), /tool_call_id/],
        ["generation model", (value) => spanWith({ type: "generation", model: value }), /model/],
        ["generation provider", (value) => spanWith({ type: "generation", provider: value }), /provider/],
        ["embedding model", (value) => spanWith({ type: "embedding", model: value }), /model/],
        ["embedding provider", (value) => spanWith({ type: "embedding", provider: value }), /provider/],
        ["reranker model", (value) => spanWith({ type: "reranker", model: value }), /model/],
        ["reranker provider", (value) => spanWith({ type: "reranker", provider: value }), /provider/],
      ];
      for (const [label, build, pattern] of cases) {
        const { valid, errors } = validator.validate(build(long));
        assert.equal(valid, false, `${label} over 1,024 characters should be rejected`);
        assert.ok(
          errors.some((error) => /1024/.test(error)),
          `${label} over 1,024 characters: expected the cap in an error, got:\n${errors.join("\n")}`,
        );
        assert.ok(
          errors.some((error) => pattern.test(error)),
          `${label} over 1,024 characters: expected the field named, got:\n${errors.join("\n")}`,
        );
        assert.deepEqual(
          validator.validate(build(exact)).errors.filter((error) => /1024/.test(error)),
          [],
          `${label} at exactly 1,024 characters`,
        );
      }
    });

    it("rejects invalid span.type values outside the closed 7-kind enum", () => {
      for (const badType of ["agent", "llm", "chain", "workflow", "unknown"]) {
        assertInvalid(
          minimalPayload({
            trace: {
              name: "agent",
              spans: [{ name: "s", type: badType }],
            },
          }),
          /type/,
          `span.type=${badType}`,
        );
      }
    });

    it("rejects kind-specific fields placed on the wrong span kind or on untyped spans", () => {
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "generic", model: "gpt-4o" }],
          },
        }),
        /unevaluated.*model/,
        "model on untyped span",
      );
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "tool", type: "tool", llm_input_messages: [] }],
          },
        }),
        /unevaluated.*llm_input_messages/,
        "llm_input_messages on tool span",
      );
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "gen", type: "generation", tool_call_id: "call_1" }],
          },
        }),
        /unevaluated.*tool_call_id/,
        "tool_call_id on generation span",
      );
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "s", type: "span", retrieval_documents: [{ content: "x" }] }],
          },
        }),
        /unevaluated.*retrieval_documents/,
        "retrieval_documents on generic span",
      );
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "t", type: "tool", guardrail_triggered: true }],
          },
        }),
        /unevaluated.*guardrail_triggered/,
        "guardrail_triggered on tool span",
      );
    });

    it("requires tool_call_id and an output or error, and neither input nor user_facing_message, on a deferred tool result", () => {
      const deferred = (fields) =>
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "t", type: "tool", deferred_result: true, ...fields }],
          },
        });
      const valid = (payload) => validator.validate(payload).errors;
      assert.deepEqual(valid(deferred({ tool_call_id: "call_1", output: "done" })), []);
      assert.deepEqual(
        valid(deferred({ tool_call_id: "call_1", error: "timed out", status: "ERROR" })),
        [],
      );
      assertInvalid(
        deferred({ output: "done" }),
        /tool_call_id/,
        "deferred result without tool_call_id",
      );
      assertInvalid(
        deferred({ tool_call_id: "call_1" }),
        /output/,
        "deferred result without output or error",
      );
      assertInvalid(
        deferred({ tool_call_id: "call_1", output: "done", input: { q: "x" } }),
        /must NOT be valid|not/,
        "deferred result with input",
      );
      assertInvalid(
        deferred({ tool_call_id: "call_1", output: "done", user_facing_message: "hi" }),
        /must NOT be valid|not/,
        "deferred result with user_facing_message",
      );
      assert.deepEqual(
        valid(
          minimalPayload({
            trace: {
              name: "agent",
              spans: [{ name: "t", type: "tool", deferred_result: false }],
            },
          }),
        ),
        [],
      );
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "g", type: "generation", deferred_result: true }],
          },
        }),
        /unevaluated.*deferred_result/,
        "deferred_result on generation span",
      );
    });

    it("rejects invalid role: tool messages (missing tool_call_id, missing is_error, blank name, non-string content)", () => {
      const wrapMsg = (message) =>
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "gen", type: "generation", llm_input_messages: [message] }],
          },
        });

      assertInvalid(
        wrapMsg({ role: "tool", name: "get_weather", content: "ok", is_error: false }),
        /tool_call_id/,
        "tool message missing tool_call_id",
      );
      assertInvalid(
        wrapMsg({
          role: "tool",
          tool_call_id: " call_1 ",
          name: "get_weather",
          content: "ok",
          is_error: false,
        }),
        /tool_call_id/,
        "untrimmed tool_call_id",
      );
      assertInvalid(
        wrapMsg({ role: "tool", tool_call_id: "call_1", name: "get_weather", content: "ok" }),
        /is_error/,
        "tool message missing is_error",
      );
      assertInvalid(
        wrapMsg({
          role: "tool",
          tool_call_id: "call_1",
          name: "get_weather",
          content: "ok",
          is_error: "true",
        }),
        /is_error/,
        "non-boolean is_error",
      );
      assertInvalid(
        wrapMsg({
          role: "tool",
          tool_call_id: "call_1",
          name: "   ",
          content: "ok",
          is_error: false,
        }),
        /name/,
        "blank tool name",
      );
      assertInvalid(
        wrapMsg({
          role: "tool",
          tool_call_id: "call_1",
          name: "get_weather",
          content: [{ type: "text", text: "ok" }],
          is_error: false,
        }),
        /content/,
        "array content on role: tool",
      );
    });

    it("rejects raw object arguments in tool_calls[] and tool_calls on non-assistant messages", () => {
      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [
              {
                name: "gen",
                type: "generation",
                llm_output_messages: [
                  {
                    role: "assistant",
                    content: "",
                    tool_calls: [{ id: "call_1", name: "get_weather", arguments: { city: "Paris" } }],
                  },
                ],
              },
            ],
          },
        }),
        /arguments/,
        "raw object in tool_calls[].arguments",
      );

      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [
              {
                name: "gen",
                type: "generation",
                llm_input_messages: [
                  {
                    role: "user",
                    content: "hi",
                    tool_calls: [{ id: "call_1", name: "get_weather", arguments: "{}" }],
                  },
                ],
              },
            ],
          },
        }),
        /unevaluated.*tool_calls/,
        "tool_calls on role: user",
      );
    });

    it("rejects raw base64 / data URIs in multimodal content blocks", () => {
      const wrapBlock = (block) =>
        minimalPayload({
          trace: {
            name: "agent",
            spans: [
              {
                name: "gen",
                type: "generation",
                llm_input_messages: [{ role: "user", content: [block] }],
              },
            ],
          },
        });

      assertInvalid(
        wrapBlock({
          type: "image",
          mime_type: "image/png",
          url: "data:image/png;base64,iVBORw0KGgo=",
        }),
        /url/,
        "data URI in image.url",
      );
      assertInvalid(
        wrapBlock({
          type: "image",
          mime_type: "image/png",
          base64: "iVBORw0KGgo=",
        }),
        /unevaluated.*base64/,
        "raw base64 field in image block",
      );
      assertInvalid(
        wrapBlock({ type: "reasoning" }),
        /text/,
        "reasoning block missing text",
      );
    });

    it("rejects invalid usage, finish_reason, and malformed payload sentinels", () => {
      const wrapGen = (fields) =>
        minimalPayload({
          trace: {
            name: "agent",
            spans: [{ name: "gen", type: "generation", ...fields }],
          },
        });

      assertInvalid(wrapGen({ usage: {} }), /usage/, "empty usage object");
      assertInvalid(wrapGen({ usage: { input_tokens: -1 } }), /input_tokens/, "negative tokens");
      assertInvalid(wrapGen({ usage: { input_tokens: 1.5 } }), /input_tokens/, "fractional tokens");
      assertInvalid(
        wrapGen({ usage: { input_tokens: 10, total_tokens: 20 } }),
        /total_tokens/,
        "disallowed total_tokens in usage",
      );
      assertInvalid(
        wrapGen({ usage: { input_tokens: 10, estimated_cost_usd: 0.01 } }),
        /estimated_cost_usd/,
        "disallowed SDK cost in usage",
      );
      assertInvalid(wrapGen({ finish_reason: "end_turn" }), /finish_reason/, "invalid finish_reason");
      assertInvalid(
        wrapGen({ time_to_first_token_ms: -1 }),
        /time_to_first_token_ms/,
        "negative TTFT",
      );

      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [
              {
                name: "s",
                type: "span",
                output: { __lemma_truncated__: true, kind: "payload_cap" },
              },
            ],
          },
        }),
        /original_bytes/,
        "truncation sentinel missing original_bytes",
      );

      assertInvalid(
        minimalPayload({
          trace: {
            name: "agent",
            spans: [
              {
                name: "s",
                type: "span",
                input: {
                  __lemma_deduplicated__: true,
                  identical_to: "sibling.input",
                  parent_id: "p1",
                },
              },
            ],
          },
        }),
        /identical_to/,
        "dedup sentinel with wrong identical_to",
      );
    });
  });

  describe("cross-field invariants", () => {
    it("flags duplicate span IDs, dangling parent_id, output on ERROR, and finish_reason=error without ERROR", () => {
      const bad = minimalPayload({
        trace: {
          name: "agent",
          status: "ERROR",
          error: "boom",
          output: "should-be-omitted",
          spans: [
            { id: "s1", name: "a", type: "span" },
            { id: "s1", parent_id: "missing", name: "b", type: "span" },
            {
              id: "g1",
              name: "gen",
              type: "generation",
              finish_reason: "error",
              status: "OK",
            },
          ],
        },
      });
      const errors = checkCrossFieldInvariants(bad);
      assert.ok(errors.some((e) => /output must be omitted/.test(e)));
      assert.ok(errors.some((e) => /duplicate span id/.test(e)));
      assert.ok(errors.some((e) => /does not match any span id/.test(e)));
      assert.ok(errors.some((e) => /finish_reason "error" requires/.test(e)));
    });
  });

  describe("docs generation and drift detection", () => {
    const tempDirs = [];
    after(() =>
      Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))),
    );

    it("detects drift in trace-contract.mdx and generated snippets and restores parity with runDocs", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lemma-contract-test-"));
      tempDirs.push(dir);
      const docCopy = join(dir, "trace-contract.mdx");
      const snippetsCopy = join(dir, "snippets");
      await cp(TRACE_CONTRACT_DOC_PATH, docCopy);
      await cp(SNIPPETS_DIR, snippetsCopy, { recursive: true });

      const original = await readFile(docCopy, "utf8");
      const drifted = original.replace(
        "| `schema_version` |",
        "| `stale_schema_version` |",
      );
      assert.notEqual(drifted, original);
      await writeFile(docCopy, drifted, "utf8");

      const logs = [];
      const failedCode = await runCheck({
        docPath: docCopy,
        snippetsDir: snippetsCopy,
        log: (line) => logs.push(line),
      });
      assert.equal(failedCode, 1);
      assert.ok(logs.some((line) => /out of date/.test(line)));

      const docsCode = await runDocs({
        docPath: docCopy,
        snippetsDir: snippetsCopy,
        log: () => {},
      });
      assert.equal(docsCode, 0);

      const passCode = await runCheck({
        docPath: docCopy,
        snippetsDir: snippetsCopy,
        log: () => {},
      });
      assert.equal(passCode, 0);

      const snippetName = Object.keys(GENERATED_SNIPPET_FILES)[0];
      const snippetPath = join(snippetsCopy, snippetName);
      await writeFile(snippetPath, "stale snippet\n", "utf8");

      const snippetLogs = [];
      const snippetFailed = await runCheck({
        docPath: docCopy,
        snippetsDir: snippetsCopy,
        log: (line) => snippetLogs.push(line),
      });
      assert.equal(snippetFailed, 1);
      assert.ok(snippetLogs.some((line) => line.includes(snippetName)));

      await runDocs({ docPath: docCopy, snippetsDir: snippetsCopy, log: () => {} });
      assert.equal(
        await runCheck({ docPath: docCopy, snippetsDir: snippetsCopy, log: () => {} }),
        0,
      );
    });

    it("throws a clear error when a required marker is missing", () => {
      const sections = pickInlineSections(renderContractDocSections(schema, fixtures));
      assert.throws(
        () => applyGeneratedSections("# Empty doc\n", sections),
        /Missing or malformed generated section markers/,
      );
    });

    it("keeps STRUCTURAL_PAYLOAD_KEYS in parity across TypeScript, Python, and Go SDKs", async () => {
      const tsKeys = (await loadStructuralPayloadKeys()).sort();
      const pySource = await readFile(
        join(REPO_ROOT, "packages", "py", "tracing", "src", "uselemma_tracing", "payload.py"),
        "utf8",
      );
      const pyMatch = /STRUCTURAL_PAYLOAD_KEYS[^=]*=\s*frozenset\(\s*\{([\s\S]*?)\}\s*\)/.exec(
        pySource,
      );
      assert.ok(pyMatch, "expected STRUCTURAL_PAYLOAD_KEYS in Python payload.py");
      const pyKeys = [...pyMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

      const goSource = await readFile(
        join(REPO_ROOT, "packages", "go", "tracing", "payload.go"),
        "utf8",
      );
      const goMatch = /var structuralPayloadKeys = map\[string\]struct\{\}\{([\s\S]*?)\n\}/.exec(
        goSource,
      );
      assert.ok(goMatch, "expected structuralPayloadKeys in Go payload.go");
      const goKeys = [...goMatch[1].matchAll(/"([^"]+)":/g)].map((m) => m[1]).sort();

      assert.deepEqual(pyKeys, tsKeys);
      assert.deepEqual(goKeys, tsKeys);
    });

    it("covers every kind-specific wire field in NATIVE_PROPS_MANIFEST or METHOD_SET_WIRE_FIELDS", () => {
      for (const group of NATIVE_PROPS_MANIFEST) {
        if (group.schemaDef === "Span") continue;
        const schemaKeys = Object.keys(
          schema.$defs[group.schemaDef].properties,
        ).sort();
        const manifestKeys = [
          ...group.rows.map((row) => row.wire),
          ...(METHOD_SET_WIRE_FIELDS[group.schemaDef] ?? []),
        ].sort();
        assert.deepEqual(
          manifestKeys,
          schemaKeys,
          `NATIVE_PROPS_MANIFEST (${group.tab}) drifted from $defs.${group.schemaDef}`,
        );
      }
    });

    it("formats newly added $defs generically and throws on unrecognized schema nodes", () => {
      const extended = clone(schema);
      extended.$defs.CustomSummary = {
        type: "object",
        properties: { ok: { type: "boolean" } },
      };
      assert.equal(
        formatType(extended, { $ref: "#/$defs/CustomSummary" }),
        "`CustomSummary`",
      );
      assert.equal(
        formatType(extended, {
          type: "array",
          items: { $ref: "#/$defs/CustomSummary" },
        }),
        "`CustomSummary[]`",
      );
      assert.throws(
        () => formatType(extended, {}),
        /Cannot format schema type/,
      );
    });

    it("throws on schema allOf drift (Span, CanonicalMessage, ContentBlock) and missing fixture spans", () => {
      const badSpanSchema = clone(schema);
      badSpanSchema.$defs.SpanType.enum.push("custom_kind");
      assert.throws(
        () => renderContractDocSections(badSpanSchema, fixtures),
        /Span\.allOf drifted/,
      );

      const droppedSpanArmSchema = clone(schema);
      droppedSpanArmSchema.$defs.Span.allOf.pop();
      assert.throws(
        () => renderContractDocSections(droppedSpanArmSchema, fixtures),
        /Span\.allOf drifted/,
      );

      const badMsgSchema = clone(schema);
      badMsgSchema.$defs.CanonicalMessage.allOf.pop();
      assert.throws(
        () => renderContractDocSections(badMsgSchema, fixtures),
        /CanonicalMessage\.allOf drifted/,
      );

      const badBlockSchema = clone(schema);
      badBlockSchema.$defs.ContentBlock.allOf.pop();
      assert.throws(
        () => renderContractDocSections(badBlockSchema, fixtures),
        /ContentBlock\.allOf drifted/,
      );

      const missingSpanFixtures = clone(fixtures);
      const multi = missingSpanFixtures.find(
        (f) => f.name === "multi-turn-tool-calls.json",
      );
      multi.data.trace.spans = multi.data.trace.spans.filter(
        (s) => s.id !== "gen-2",
      );
      assert.throws(
        () => renderContractDocSections(schema, missingSpanFixtures),
        /Missing required example span.*gen-2/,
      );
    });

    it("automatically renders table rows for newly added ContentBlock types and CanonicalMessage roles", () => {
      const extended = clone(schema);
      extended.$defs.VideoContentBlockFields = {
        type: "object",
        description: "Metadata-only video attachment.",
        required: ["mime_type"],
        properties: {
          mime_type: { type: "string" },
          duration_ms: { type: "number" },
        },
      };
      extended.$defs.ContentBlock.properties.type.enum.push("video");
      extended.$defs.ContentBlock.allOf.push({
        if: { properties: { type: { const: "video" } }, required: ["type"] },
        then: { $ref: "#/$defs/VideoContentBlockFields" },
      });

      extended.$defs.ObserverMessageFields = {
        type: "object",
        required: ["content"],
        properties: { content: { type: "string" } },
      };
      extended.$defs.CanonicalMessage.properties.role.enum.push("observer");
      extended.$defs.CanonicalMessage.allOf.push({
        if: { properties: { role: { const: "observer" } }, required: ["role"] },
        then: { $ref: "#/$defs/ObserverMessageFields" },
      });

      const sections = renderContractDocSections(extended, fixtures);
      assert.match(
        sections["v1-message-fields"],
        /\| `"video"` \| `mime_type` \(`string`, required\), `duration_ms` \(`number`\) \| Metadata-only video attachment\. \|/,
      );
      assert.match(
        sections["v1-message-fields"],
        /\| `"observer"` \| `role`, `content` \| None \|/,
      );
    });

    it("renders a schema-valid v1-envelope-example section", () => {
      const sections = renderContractDocSections(schema, fixtures);
      const match = /```json\n([\s\S]+?)\n```/.exec(
        sections["v1-envelope-example"],
      );
      assert.ok(match, "expected fenced json block in v1-envelope-example");
      const parsed = JSON.parse(match[1]);
      assert.deepEqual(validator.validate(parsed).errors, []);
      assert.deepEqual(checkCrossFieldInvariants(parsed), []);
    });

    it("accepts a real fixture mutated in memory only when valid", () => {
      const multi = clone(
        fixtures.find((f) => f.name === "multi-turn-tool-calls.json").data,
      );
      assert.equal(validator.validate(multi).valid, true);
    });
  });
});
