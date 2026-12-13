import { test } from "node:test";
import assert from "node:assert/strict";
import { codeParts, newCodePart, safeUrl } from "./mdx-code.mjs";

test("Mintlify components, plain HTML and literal attributes are not code", () => {
  const page = [
    "# Title",
    "",
    '<CardGroup cols={2}>',
    '  <Card title="Spans" href="/tracing/spans">Read more</Card>',
    "</CardGroup>",
    "",
    '<Tabs>\n  <Tab title="TypeScript">\n    ```ts\n    start({ a: onClick })\n    ```\n  </Tab>\n</Tabs>',
    "",
    "Use `{x}` and `<script>` in inline code. {/* a comment */}",
    '<img src="/images/a.png" alt="A" />',
  ].join("\n");
  assert.deepEqual(codeParts(page), []);
});

test("imports, exports, expressions, unknown elements and script attributes are code", () => {
  const parts = codeParts([
    'import X from "/snippets/x.mdx"',
    "",
    "export const Y = () => null",
    "",
    "Hello {name}",
    "",
    "<Custom />",
    "",
    '<div onClick="x()">a</div>',
    "",
    "<div style={{ color: 'red' }}>b</div>",
    "",
    "<div {...props}>c</div>",
    "",
    '<a href="javascript:alert(1)">d</a>',
    "",
    '<a href=" JaVa\tscript:x">e</a>',
  ].join("\n"));
  assert.equal(parts.length, 9, parts.join("\n"));
  assert.ok(parts.some((p) => p.startsWith("import X")));
  assert.ok(parts.includes("<Custom> element"));
  assert.ok(parts.some((p) => p.includes("onClick")));
  assert.ok(parts.some((p) => p.includes("javascript:alert")));
});

test("URLs given as expressions and unsafe Markdown links are code", () => {
  const parts = codeParts('<a href={"javascript:x"}>a</a>\n\n[b](javascript:alert(1)) and ![c](data:text/html,x)\n\n[d]: vbscript:x\n\n[ok](/docs/a) ![ok](https://a.com/x.png)');
  assert.equal(parts.length, 4, parts.join("\n"));
});

test("a page the parser rejects counts as code", () => {
  assert.match(codeParts("<div>\n")[0], /unparsable/);
});

test("only parts the live page doesn't already have are new", () => {
  const live = "<div style={{ a: 1 }}>x</div>\n\nText";
  assert.equal(newCodePart(live, `${live}\n\nMore text`), null, "an existing style block is already reviewed");
  assert.match(newCodePart(live, `${live}\n\n<div style={{ a: 1 }}>y</div>`), /style/, "a second copy is new");
  assert.match(newCodePart("Text\n\n{/*\n<div onClick=\"x()\">a</div>\n*/}", 'Text\n\n<div onClick="x()">a</div>'), /onClick/, "uncommenting counts");
  assert.match(newCodePart("```\n<Custom />\n```", "<Custom />"), /Custom/, "removing a fence counts");
});

test("URLs pass only with a web, relative, anchor or mail target", () => {
  for (const ok of ["https://a.com", "/docs/a", "#x", "../a", "mailto:a@b.c", "a/b"]) assert.equal(safeUrl(ok), true, ok);
  for (const bad of ["javascript:x", "data:text/html,x", "vbscript:x", "java&#x73;cript:x", " java\nscript:x"]) assert.equal(safeUrl(bad), false, bad);
});
