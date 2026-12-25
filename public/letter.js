// A cover letter's text as blocks, for the phone's approval page (public/approve.js): paragraphs, headings and
// bullet or numbered lists, with **bold** runs. No HTML is built from the text: the page makes its own elements from
// these blocks and sets their text, so nothing in a letter can run as markup.
// It lives apart from approve.js so it can be tested without a browser (test/letter.mjs).

const ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+/;
const HEADING = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/;
const listOf = (line) => (NUMBERED.test(line) ? "ol" : "ul");

// "a **b** c" -> [{t: "a "}, {t: "b", b: true}, {t: " c"}]
export function letterRuns(text) {
  const src = String(text ?? "");
  const runs = [];
  const bold = /\*\*([^*\n]+?)\*\*/g;
  let at = 0;
  for (let m; (m = bold.exec(src));) {
    if (m.index > at) runs.push({ t: src.slice(at, m.index) });
    runs.push({ t: m[1], b: true });
    at = m.index + m[0].length;
  }
  if (at < src.length) runs.push({ t: src.slice(at) });
  return runs;
}

// The letter, top to bottom: [{type: "p" | "h", runs}, {type: "ul" | "ol", items: [runs]}]
export function letterBlocks(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const head = line.match(HEADING);
    if (head) {
      out.push({ type: "h", runs: letterRuns(head[1]) });
      i++;
    } else if (ITEM.test(line)) {
      const type = listOf(line);
      const items = [];
      for (; i < lines.length && ITEM.test(lines[i]) && listOf(lines[i]) === type; i++) {
        const parts = [lines[i].match(ITEM)[1].trim()];
        // a long item wrapped onto indented lines: they belong to it
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !ITEM.test(lines[i + 1])) parts.push(lines[++i].trim());
        items.push(letterRuns(parts.join(" ")));
      }
      out.push({ type, items });
    } else {
      const para = [line.trim()];
      for (i++; i < lines.length && lines[i].trim() && !ITEM.test(lines[i]) && !HEADING.test(lines[i]); i++) para.push(lines[i].trim());
      out.push({ type: "p", runs: letterRuns(para.join(" ")) });
    }
  }
  return out;
}
