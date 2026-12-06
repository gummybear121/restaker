import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactNode } from "react";
import { type Block, type Inline, parseFaq } from "../../lib/faq.ts";

export const metadata = { title: "FAQ · Restaker" };

// Rendered once at build time from docs/support/faq.md; the page has no request-time data.
export const dynamic = "force-static";

const FAQ_FILE = join("docs", "support", "faq.md");

/** `next build` runs in apps/web; walk up to the repository root that holds docs/support/faq.md. */
function readFaq(): string {
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, FAQ_FILE);
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${FAQ_FILE} not found above ${process.cwd()}`);
    dir = parent;
  }
}

function inline(nodes: readonly Inline[]): ReactNode[] {
  return nodes.map((n, k) => {
    switch (n.kind) {
      case "text":
        return n.text;
      case "code":
        return <code key={k}>{n.text}</code>;
      case "strong":
        return <strong key={k}>{inline(n.children)}</strong>;
      case "link":
        return (
          <a key={k} href={n.href}>
            {inline(n.children)}
          </a>
        );
    }
  });
}

function block(b: Block, k: number): ReactNode {
  switch (b.kind) {
    case "heading": {
      const H = b.level === 1 ? "h1" : b.level === 2 ? "h2" : "h3";
      return (
        <H key={k} id={b.id}>
          {inline(b.content)}
        </H>
      );
    }
    case "paragraph":
      return <p key={k}>{inline(b.content)}</p>;
    case "list": {
      const items = b.items.map((item, j) => <li key={j}>{inline(item)}</li>);
      return b.ordered ? (
        <ol key={k} start={b.start === 1 ? undefined : b.start}>
          {items}
        </ol>
      ) : (
        <ul key={k}>{items}</ul>
      );
    }
    case "quote":
      return (
        <blockquote key={k}>
          <p>{inline(b.content)}</p>
        </blockquote>
      );
    case "code":
      return (
        <pre key={k} className="table-wrap">
          <code>{b.text}</code>
        </pre>
      );
    case "table":
      return (
        <div key={k} className="table-wrap">
          <table>
            <thead>
              <tr>
                {b.head.map((c, j) => (
                  <th key={j} scope="col">
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((c, j) => (
                    <td key={j}>{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export default function Faq() {
  return <main className="read">{parseFaq(readFaq()).map(block)}</main>;
}
