/**
 * A tiny Markdown reader for docs/support/faq.md (build plan Phase 3 task G1), so the /faq page shows the file's
 * wording exactly without a Markdown dependency. It covers only what that file uses:
 *
 *   blocks:  # / ## / ### headings, paragraphs, "-" and "1." lists (2-space continuation lines), "> " quotes,
 *            pipe tables with a separator row, and ``` fenced code;
 *   inline:  `code`, **strong**, [text](href).
 *
 * The output is a plain tree that the page turns into React elements, so nothing is ever set as raw HTML. A link is
 * kept only if its target is http(s) or a same-site path ("/..."); any other link shows as its text alone.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] };

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; id: string; content: Inline[] }
  | { kind: "paragraph"; content: Inline[] }
  | { kind: "list"; ordered: boolean; start: number; items: Inline[][] }
  | { kind: "quote"; content: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "table"; head: Inline[][]; rows: Inline[][][] };

/** http(s) URLs and same-site absolute paths only. "//host" (protocol-relative) and "/\host" are not same-site. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  if (/^\/(?![/\\])/.test(h)) return h;
  if (!/^https?:\/\//i.test(h)) return null;
  try {
    const u = new URL(h);
    return u.protocol === "http:" || u.protocol === "https:" ? h : null;
  } catch {
    return null;
  }
}

/** Inline spans. An opening marker with no closing one is plain text. */
export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") out.push({ kind: "text", text });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "code", text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (c === "*" && src[i + 1] === "*") {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: "strong", children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    } else if (c === "[") {
      const m = /^\[([^\]]+)\]\(([^()\s]+)\)/.exec(src.slice(i));
      if (m) {
        flush();
        const label = parseInline(m[1] ?? "");
        const href = safeHref(m[2] ?? "");
        if (href === null) out.push(...label);
        else out.push({ kind: "link", href, children: label });
        i += m[0].length;
        continue;
      }
    }
    text += c;
    i++;
  }
  flush();
  return out;
}

/** Plain text of inline content (for heading ids). */
export function inlineText(content: readonly Inline[]): string {
  return content
    .map((n) => (n.kind === "text" || n.kind === "code" ? n.text : inlineText(n.children)))
    .join("");
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const BULLET = /^[-*]\s+(.*)$/;
const ORDERED = /^(\d+)\.\s+(.*)$/;
const FENCE = /^```/;
const QUOTE = /^>\s?(.*)$/;
const TABLE_ROW = /^\|.*\|\s*$/;
const TABLE_SEPARATOR = /^\|(\s*:?-+:?\s*\|)+\s*$/;

function cells(row: string): Inline[][] {
  return row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => parseInline(c.trim()));
}

function startsBlock(line: string, next: string | undefined): boolean {
  return (
    HEADING.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line) ||
    FENCE.test(line) ||
    QUOTE.test(line) ||
    (TABLE_ROW.test(line) && next !== undefined && TABLE_SEPARATOR.test(next))
  );
}

export function parseFaq(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  const ids = new Map<string, number>();
  let i = 0;
  const at = (k: number): string => lines[k] ?? "";

  while (i < lines.length) {
    const line = at(i);
    if (line.trim() === "") {
      i++;
      continue;
    }

    if (FENCE.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(at(i))) body.push(at(i++));
      i++; // the closing fence (or the end of the file)
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length as 1 | 2 | 3;
      const content = parseInline(heading[2] ?? "");
      const base = slug(inlineText(content));
      const seen = ids.get(base) ?? 0;
      ids.set(base, seen + 1);
      blocks.push({ kind: "heading", level, id: seen === 0 ? base : `${base}-${seen + 1}`, content });
      i++;
      continue;
    }

    if (TABLE_ROW.test(line) && TABLE_SEPARATOR.test(at(i + 1))) {
      const head = cells(line);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(at(i))) rows.push(cells(at(i++)));
      blocks.push({ kind: "table", head, rows });
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(at(i))) body.push((QUOTE.exec(at(i++))?.[1] ?? "").trim());
      blocks.push({ kind: "quote", content: parseInline(body.filter((l) => l !== "").join(" ")) });
      continue;
    }

    const first = ORDERED.exec(line);
    if (first || BULLET.test(line)) {
      const ordered = first !== null;
      const item = ordered ? ORDERED : BULLET;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = at(i);
        const m = item.exec(l);
        if (m) {
          items.push([(ordered ? m[2] : m[1]) ?? ""]);
        } else if (/^\s{2,}\S/.test(l) && items.length > 0) {
          items.at(-1)?.push(l.trim());
        } else {
          break;
        }
        i++;
      }
      blocks.push({
        kind: "list",
        ordered,
        start: first ? Number(first[1]) : 1,
        items: items.map((parts) => parseInline(parts.join(" "))),
      });
      continue;
    }

    const body: string[] = [line.trim()];
    i++;
    while (i < lines.length && at(i).trim() !== "" && !startsBlock(at(i), lines[i + 1]))
      body.push(at(i++).trim());
    blocks.push({ kind: "paragraph", content: parseInline(body.join(" ")) });
  }
  return blocks;
}
