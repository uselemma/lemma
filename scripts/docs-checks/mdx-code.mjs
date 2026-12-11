// Finds the parts of an MDX page that can run code on the docs site, with the same parser family Mintlify uses
// (micromark's MDX extension). The Autopilot auto-merge sends a PR to a person when a page gains one (ENG-4083).

import { fromMarkdown } from "mdast-util-from-markdown";
import { mdxFromMarkdown } from "mdast-util-mdx";
import { mdxjs } from "micromark-extension-mdxjs";

/** Mintlify's own components, plus plain HTML tags, that only lay out text. Anything else waits for a person. */
export const ALLOWED_ELEMENTS = new Set([
  "Accordion", "AccordionGroup", "Badge", "Card", "CardGroup", "Check", "CodeGroup", "Columns", "Expandable", "Frame",
  "Icon", "Info", "Note", "ParamField", "Prompt", "ResponseField", "Step", "Steps", "Tab", "Tabs", "Tip", "Tooltip",
  "Warning",
  "a", "b", "br", "code", "details", "div", "em", "hr", "i", "img", "li", "ol", "p", "pre", "span", "strong", "sub",
  "summary", "sup", "table", "tbody", "td", "th", "thead", "tr", "u", "ul",
]);
/** Attributes that run script or inject raw HTML, whatever their value. */
const SCRIPT_ATTRIBUTE = /^(on|srcdoc$|dangerouslysetinnerhtml$|formaction$)/i;
/** Attributes holding a URL; only web, relative, anchor and mail links pass. */
const URL_ATTRIBUTE = /^(href|src|action|poster|data|xlink:href)$/i;

/** Parses a page; throws on MDX the parser rejects. */
function parse(text) {
  return fromMarkdown(text, { extensions: [mdxjs()], mdastExtensions: [mdxFromMarkdown()] });
}

/** True when an expression is empty (a comment) or a single number, string or boolean. */
function inert(estree) {
  const body = estree?.body ?? [];
  if (body.length === 0) return true;
  return body.length === 1 && body[0].type === "ExpressionStatement" && body[0].expression.type === "Literal"
    && !(body[0].expression.regex);
}

/** True when a URL can't run script: no scheme other than http, https or mailto once spaces and controls are gone. */
export function safeUrl(value) {
  const plain = value.replace(/[\u0000- \u007f-\u009f]/g, "").toLowerCase();
  if (plain.includes("&#") || plain.includes("&colon")) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(plain)?.[1];
  return !scheme || scheme === "http" || scheme === "https" || scheme === "mailto";
}

/**
 * Every part of an MDX page that can run code, as its source text: imports and exports, non-literal `{…}` expressions,
 * elements outside the allowlist, attributes that are spread, script handlers, non-literal expressions, URLs given as
 * expressions or unsafe URLs, and Markdown links, images and definitions with unsafe URLs. Fenced and inline code are text to the parser, so they never count. A page that doesn't parse returns one
 * entry saying so.
 */
export function codeParts(text) {
  let tree;
  try {
    tree = parse(text);
  } catch (err) {
    return [`unparsable MDX: ${err.message}`];
  }
  const parts = [];
  const source = (node) => text.slice(node.position.start.offset, node.position.end.offset);
  (function walk(node) {
    if (node.type === "mdxjsEsm") parts.push(source(node));
    if ((node.type === "link" || node.type === "image" || node.type === "definition") && !safeUrl(node.url ?? "")) parts.push(`${node.type} to ${node.url}`);
    if ((node.type === "mdxFlowExpression" || node.type === "mdxTextExpression") && !inert(node.data?.estree)) parts.push(source(node));
    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const name = node.name ?? "<>";
      if (!ALLOWED_ELEMENTS.has(name)) parts.push(`<${name}> element`);
      for (const attr of node.attributes ?? []) {
        if (attr.type === "mdxJsxExpressionAttribute") {
          parts.push(`<${name} {${attr.value}}>`);
          continue;
        }
        const value = attr.value;
        const isUrl = URL_ATTRIBUTE.test(attr.name);
        const bad = SCRIPT_ATTRIBUTE.test(attr.name)
          || (value && typeof value === "object" && (isUrl || !inert(value.data?.estree)))
          || (typeof value === "string" && isUrl && !safeUrl(value));
        if (bad) parts.push(`<${name} ${attr.name}=${typeof value === "string" ? JSON.stringify(value) : `{${value?.value ?? ""}}`}>`);
      }
    }
    for (const child of node.children ?? []) walk(child);
  })(tree);
  return parts;
}

/** The first code part `head` has more often than `base`, or null. A part already on the live page was reviewed
 * when it got there, so only new ones need a person. */
export function newCodePart(base, head) {
  const left = new Map();
  for (const p of codeParts(base)) left.set(p, (left.get(p) ?? 0) + 1);
  for (const p of codeParts(head)) {
    const n = left.get(p) ?? 0;
    if (n === 0) return p;
    left.set(p, n - 1);
  }
  return null;
}
