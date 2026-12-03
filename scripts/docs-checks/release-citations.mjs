const LINK = /https?:\/\/(?:www\.)?github\.com\/([^/\s)]+)\/([^/\s)]+)\/pull\/(\d+)/gi;
// A Markdown link whose URL is a PR link: the URL alone decides, so its text (often "#N") is dropped.
const PR_LINK = /\[[^\]\n]*\]\(\s*(https?:\/\/(?:www\.)?github\.com\/[^/\s)]+\/[^/\s)]+\/pull\/\d+)[^)]*\)/gi;
const REF = /https?:\/\/(?:www\.)?github\.com\/[^/\s)]+\/[^/\s)]+\/pull\/\d+|(?<![\w/&])#(\d+)\b/gi;

/** Read PR numbers cited on lines starting "Based on" (code and other repos excluded). */
export function parseCitations(body, selfNumber) {
  const cited = [];
  const ignored = [];
  if (!body) return { cited, ignored };
  const text = String(body).replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|(?![\s\S]))/gm, "").replace(/`[^`\n]*`/g, "");
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*based on\b/i.test(line)) continue;
    for (const m of line.replace(PR_LINK, "$1").matchAll(REF)) {
      let n;
      if (m[1]) n = Number(m[1]);
      else {
        const l = [...m[0].matchAll(LINK)][0];
        if (l[1].toLowerCase() !== "uselemma" || l[2].toLowerCase() !== "lemma") {
          ignored.push(`${m[0]} (another repository)`);
          continue;
        }
        n = Number(l[3]);
      }
      if (n === selfNumber) ignored.push(`#${n} (this PR)`);
      else if (!cited.includes(n)) cited.push(n);
    }
  }
  return { cited, ignored };
}
