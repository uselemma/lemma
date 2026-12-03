import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  checkCatalog,
  checkSkills,
  fetchOpenApi,
  OPENAPI_URL,
  operationsFrom,
  runCheck,
  unlistedVerbWarnings,
} from "./check-skill-mcp-tools.mjs";

/** A slice of the public document's shape: path, query, and body inputs. */
const OPENAPI = {
  paths: {
    "/traces/{trace_id}": {
      get: {
        operationId: "get_trace",
        parameters: [
          { name: "trace_id", in: "path", required: true },
          { name: "fields", in: "query", required: true },
        ],
      },
    },
    "/traces/query": {
      post: {
        operationId: "query_traces",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["match"],
                properties: {
                  match: {
                    type: "object",
                    additionalProperties: false,
                    required: ["kind"],
                    properties: {
                      kind: { enum: ["none", "span_content"] },
                      fields: {
                        type: "array",
                        items: { enum: ["has_error", "timestamp"] },
                      },
                    },
                  },
                  filters: { type: "object" },
                },
              },
            },
          },
        },
      },
    },
    "/issues/{issue_id}/linear-ticket": {
      put: {
        operationId: "link_linear_ticket",
        parameters: [{ $ref: "#/components/parameters/IssueId" }],
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/LinkTicket" },
            },
          },
        },
      },
    },
    "/monitors/{monitor_id}/corrections": {
      post: {
        operationId: "correct_monitor_judgment",
        parameters: [{ name: "monitor_id", in: "path", required: true }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  {
                    additionalProperties: false,
                    properties: {
                      action: { const: "record" },
                      trace_id: {},
                      verdict: {},
                    },
                    required: ["action", "trace_id", "verdict"],
                  },
                  {
                    additionalProperties: false,
                    properties: {
                      action: { const: "undo" },
                      correction_id: {},
                    },
                    required: ["action", "correction_id"],
                  },
                ],
              },
            },
          },
        },
      },
    },
  },
  components: {
    parameters: { IssueId: { name: "issue_id", in: "path", required: true } },
    schemas: {
      LinkTicket: {
        additionalProperties: false,
        properties: { preview_token: {} },
        required: ["preview_token"],
      },
    },
  },
};

const catalog = operationsFrom(OPENAPI);

function example(operationId, input) {
  return [
    "```json",
    JSON.stringify({ operation_id: operationId, input }, null, 2),
    "```",
  ].join("\n");
}

function problems(text) {
  return checkSkills([{ path: "skills/x/SKILL.md", text }], catalog).map(
    ({ line, message }) => `${line}: ${message}`,
  );
}

describe("skill citations", () => {
  it("passes live tools, MCP-only tools, document field and enum names, and other code", () => {
    assert.deepEqual(
      problems(
        [
          "Call `get_trace`, then `link_linear_ticket` with its `preview_token`.",
          "Filter on `has_error`; `call_tool` runs a tool in discovery mode.",
          "Keep `trace_id`, `start_span`, and `LEMMA_API_KEY` as written.",
          "```ts",
          "await get_weather(city);",
          "```",
        ].join("\n"),
      ),
      [],
    );
  });

  it("flags a backticked tool name the document doesn't have, with its line", () => {
    assert.deepEqual(problems("Intro.\nCall `list_dashboard_traces` first."), [
      `2: \`list_dashboard_traces\` is not an operation in ${OPENAPI_URL}`,
    ]);
  });

  it("passes examples that match an operation, nested keys and alternatives included", () => {
    assert.deepEqual(
      problems(
        [
          example("get_trace", { trace_id: "t", fields: ["agent_name"] }),
          example("query_traces", {
            match: { kind: "none", fields: ["timestamp"] },
            filters: { anything: true },
          }),
          example("correct_monitor_judgment", {
            monitor_id: "m",
            action: "undo",
            correction_id: "c",
          }),
        ].join("\n\n"),
      ),
      [],
    );
  });

  it("flags an unknown tool, an unknown or missing parameter at any depth, and a mixed alternative", () => {
    assert.deepEqual(
      problems(
        [
          example("read_issues", {}),
          example("get_trace", { trace_id: "t", response_version: "sections" }),
          example("query_traces", {
            match: { kind: "none", include_total: true },
            sort: "relevance",
          }),
          example("correct_monitor_judgment", {
            action: "undo",
            trace_id: "t",
            correction_id: "c",
          }),
        ].join("\n\n"),
      ),
      [
        `1: \`read_issues\` is not an operation in ${OPENAPI_URL}`,
        "8: `get_trace` has no parameter `response_version`",
        "8: `get_trace` requires `fields`",
        "18: `query_traces` has no parameter `match.include_total`",
        "18: `query_traces` has no parameter `sort`",
        "31: `correct_monitor_judgment` has no parameter `trace_id`",
        "31: `correct_monitor_judgment` requires `monitor_id`",
      ],
    );
  });

  it("follows `$ref`s to a parameter and a body", () => {
    assert.deepEqual(
      problems(example("link_linear_ticket", { issue_id: "i", token: "t" })),
      [
        "1: `link_linear_ticket` has no parameter `token`",
        "1: `link_linear_ticket` requires `preview_token`",
      ],
    );
    assert.deepEqual(
      problems(
        example("link_linear_ticket", { issue_id: "i", preview_token: "t" }),
      ),
      [],
    );
  });

  it("reads a discriminator to pick the alternative, and flags a value outside an enum", () => {
    assert.deepEqual(
      problems(
        [
          example("correct_monitor_judgment", {
            monitor_id: "m",
            action: "record",
            correction_id: "c",
          }),
          example("query_traces", {
            match: { kind: "all", fields: ["attributes"] },
          }),
        ].join("\n\n"),
      ),
      [
        "1: `correct_monitor_judgment` has no parameter `correction_id`",
        "1: `correct_monitor_judgment` requires `trace_id`",
        "1: `correct_monitor_judgment` requires `verdict`",
        '12: `query_traces` has `match.kind` "all", not "none" or "span_content"',
        '12: `query_traces` has `match.fields[0]` "attributes", not "has_error" or "timestamp"',
      ],
    );
  });

  it("warns, without failing, about a live operation whose verb the list doesn't have", () => {
    const withNewVerb = operationsFrom({
      paths: { "/x": { post: { operationId: "export_traces" } } },
    });
    assert.deepEqual(checkSkills([], withNewVerb), []);
    assert.deepEqual(unlistedVerbWarnings(withNewVerb), [
      "::warning::Add the verb of `export_traces` to OPERATION_VERBS in scripts/check-skill-mcp-tools.mjs.",
    ]);
  });

  it("flags a value of the wrong shape where an object or a list belongs", () => {
    assert.deepEqual(
      problems(
        example("query_traces", {
          match: "none",
        }) +
          "\n\n" +
          example("query_traces", {
            match: { kind: "none", fields: "timestamp" },
          }),
      ),
      [
        "1: `query_traces` has `match` that isn't an object",
        "10: `query_traces` has `match.fields` that isn't a list",
      ],
    );
  });

  it("flags any code block naming an operation that isn't a json example with only operation_id and input", () => {
    const shape =
      "an operation example must be a ```json block holding only `operation_id` and an `input` object";
    assert.deepEqual(
      problems(
        [
          '```json\n{ "operation_id": "get_trace" }\n```',
          '```json\n{ "operation_id": "get_trace", }\n```',
          '```jsonc\n{ "operation_id": "get_trace", "input": {} }\n```',
          '~~~json\n{ "operation_id": "list_projects", "arguments": {} }\n~~~',
          '```ts\ncallTool({ operation_id: "read_issues", input: {} });\n```',
          "```yaml\noperation_id: read_issues\n```",
          '```text\nnot an example\n```',
        ].join("\n\n"),
      ),
      [
        `1: ${shape}`,
        "5: an operation example that isn't valid JSON",
        `9: ${shape}`,
        `13: ${shape}`,
        `17: ${shape}`,
        `21: ${shape}`,
      ],
    );
  });
});

describe("REST routes in skills", () => {
  it("passes a live route whatever its path parameters are called, with its query parameters, outside code blocks", () => {
    assert.deepEqual(
      problems(
        "`GET /traces/{id}?fields=name` and `PUT /issues/{issue_id}/linear-ticket`\n```bash\n`GET /traces/{id}/catalog`\n```",
      ),
      [],
    );
  });

  it("flags a route the document doesn't have, and a query parameter it doesn't take", () => {
    assert.deepEqual(
      problems(
        "`GET /traces/{trace_id}/catalog`\n`GET /traces/{trace_id}?view=window`\n`POST /traces/{trace_id}`",
      ),
      [
        `1: \`GET /traces/{trace_id}/catalog\` is not a route in ${OPENAPI_URL}`,
        "2: `GET /traces/{trace_id}?view=window` has no query parameter `view`",
        `3: \`POST /traces/{trace_id}\` is not a route in ${OPENAPI_URL}`,
      ],
    );
  });

  it("checks a route span that wraps across lines, at the line it starts on", () => {
    assert.deepEqual(
      problems(
        "```text\nskipped\n```\nCall `GET\n  /traces/{trace_id}/catalog` first.",
      ),
      [`4: \`GET /traces/{trace_id}/catalog\` is not a route in ${OPENAPI_URL}`],
    );
  });

  it("flags a span that reads as a route but isn't in the METHOD /path form, a bare templated path included, and leaves other spans alone", () => {
    const form = "isn't a route in the form `METHOD /path?query`";
    assert.deepEqual(
      problems(
        [
          "`GET https://api.uselemma.ai/traces/{trace_id}`",
          "`get /traces/{trace_id}`",
          "`GET /traces/{trace_id} (with fields)`",
          "`POST` the body to `/traces/{trace_id}/catalog`",
          "`Get started`, `PUT it back`, `/mcp`, and `~/.lemma/setup/`",
        ].join("\n"),
      ),
      [
        `1: \`GET https://api.uselemma.ai/traces/{trace_id}\` ${form}`,
        `2: \`get /traces/{trace_id}\` ${form}`,
        `3: \`GET /traces/{trace_id} (with fields)\` ${form}`,
        `4: \`/traces/{trace_id}/catalog\` ${form}`,
      ],
    );
  });

  it("still checks a tool and a route after a span wrapped across lines", () => {
    assert.deepEqual(
      problems(
        'Pass `view:\n"window"` and the window, then `get_retired_tool` and `GET /traces/{trace_id}/catalog`.',
      ),
      [
        `2: \`get_retired_tool\` is not an operation in ${OPENAPI_URL}`,
        `2: \`GET /traces/{trace_id}/catalog\` is not a route in ${OPENAPI_URL}`,
      ],
    );
  });
});

describe("reading the document", () => {
  const respond = (status, body) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
    });

  it("returns the document, or why it couldn't be read", async () => {
    assert.deepEqual(
      await fetchOpenApi(OPENAPI_URL, respond(200, { paths: {} })),
      { document: { paths: {} } },
    );
    assert.deepEqual(await fetchOpenApi(OPENAPI_URL, respond(503, "")), {
      error: "HTTP 503",
    });
    const notJson = await fetchOpenApi(OPENAPI_URL, respond(200, "<html>"));
    assert.ok(notJson.error);
    assert.deepEqual(
      await fetchOpenApi(OPENAPI_URL, async () => {
        throw new TypeError("fetch failed");
      }),
      { error: "fetch failed" },
    );
  });
});

describe("the check", () => {
  const roots = [];
  after(() =>
    Promise.all(
      roots.map((root) => rm(root, { recursive: true, force: true })),
    ),
  );

  async function repoWith(text) {
    const root = await mkdtemp(join(tmpdir(), "lemma-skill-check-"));
    roots.push(root);
    await mkdir(join(root, "skills", "lemma-x", "references"), {
      recursive: true,
    });
    await writeFile(
      join(root, "skills", "lemma-x", "references", "a.md"),
      text,
    );
    return root;
  }

  it("fails with one annotated line per problem", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({ document: OPENAPI }),
      root: await repoWith("Use `transition_issues`."),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 1);
    assert.equal(
      lines[0],
      `::error file=skills/lemma-x/references/a.md,line=1::\`transition_issues\` is not an operation in ${OPENAPI_URL}`,
    );
  });

  it("fails on a route the document doesn't have", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({ document: OPENAPI }),
      root: await repoWith("Use `GET /traces/{trace_id}/catalog`."),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 1);
    assert.equal(
      lines[0],
      `::error file=skills/lemma-x/references/a.md,line=1::\`GET /traces/{trace_id}/catalog\` is not a route in ${OPENAPI_URL}`,
    );
  });

  it("passes when every citation matches", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({ document: OPENAPI }),
      root: await repoWith(example("get_trace", { trace_id: "t", fields: [] })),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.match(
      lines.at(-1),
      /^Every MCP tool and REST route the skills name/,
    );
  });

  it("warns and passes when the document has no `paths`, and fails on its own errors", async () => {
    const lines = [];
    const run = (document) =>
      runCheck({
        load: async () => ({ document }),
        root: roots.at(-1),
        log: (line) => lines.push(line),
      });
    await repoWith("Use `transition_issues`.");
    assert.equal(await run({}), 0);
    assert.deepEqual(lines, [
      `::warning::Skipped the skill tool and route check: ${OPENAPI_URL} could not be read (the document has no \`paths\`).`,
    ]);
    await assert.rejects(
      run({ paths: { "/x": { get: { operationId: "get_x", parameters: 5 } } } }),
      TypeError,
    );
  });

  it("warns and passes when `$ref`s in the document loop", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({
        document: {
          paths: {},
          components: {
            schemas: {
              A: { $ref: "#/components/schemas/B" },
              B: { $ref: "#/components/schemas/A" },
            },
          },
        },
      }),
      root: await repoWith("Use `transition_issues`."),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.match(lines[0], /^::warning::Skipped .* is in a `\$ref` loop\)\.$/);
  });

  it("warns and passes when a `$ref` in the document names nothing", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({
        document: {
          paths: {
            "/projects": {
              get: {
                operationId: "list_projects",
                parameters: [{ $ref: "#/components/parameters/Gone" }],
              },
            },
          },
        },
      }),
      root: await repoWith("Use `transition_issues`."),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, [
      `::warning::Skipped the skill tool and route check: ${OPENAPI_URL} could not be read (\`#/components/parameters/Gone\` names nothing in the document).`,
    ]);
  });

  it("warns and passes when the document can't be read", async () => {
    const lines = [];
    const code = await runCheck({
      load: async () => ({ error: "fetch failed" }),
      root: await repoWith("Use `transition_issues`."),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, [
      `::warning::Skipped the skill tool and route check: ${OPENAPI_URL} could not be read (fetch failed).`,
    ]);
  });

  it("returns a structured result: the operation count and each problem, or why it skipped", async () => {
    const root = await repoWith("Use `transition_issues`.");
    const checked = await checkCatalog({ document: OPENAPI, root });
    assert.equal(checked.skipped, undefined);
    assert.equal(checked.operations, operationsFrom(OPENAPI).operations.size);
    assert.deepEqual(checked.problems, [
      {
        path: "skills/lemma-x/references/a.md",
        line: 1,
        message: `\`transition_issues\` is not an operation in ${OPENAPI_URL}`,
      },
    ]);
    assert.deepEqual(await checkCatalog({ document: {}, root }), {
      skipped: "the document has no `paths`",
    });
  });
});
