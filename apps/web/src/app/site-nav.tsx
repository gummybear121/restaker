"use client";

import { usePathname } from "next/navigation";

const LINKS: { href: string; label: string }[] = [
  { href: "/#nodes", label: "Network" },
  { href: "/ledger", label: "Ledger" },
  { href: "/method", label: "Docs" },
  { href: "/faq", label: "FAQ" },
];

/** The site's top links, with the current page marked for assistive tech and drawn as a filled tab. */
export function SiteNav() {
  const path = usePathname();
  return (
    <nav className="top" aria-label="Main">
      <a href="/" className="brand" aria-current={path === "/" ? "page" : undefined}>
        <BrandMark />
        <span className="wordmark">Restaker</span>
      </a>
      <ul className="links">
        {LINKS.map((l) => (
          <li key={l.href}>
            <a href={l.href} aria-current={path === l.href ? "page" : undefined}>
              {l.label}
            </a>
          </li>
        ))}
      </ul>
      <a href="/onboarding" className="cta" aria-current={path === "/onboarding" ? "page" : undefined}>
        Launch App
      </a>
    </nav>
  );
}

/** An orange disc with a dark four-point spark. */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" fill="var(--orange)" />
      <path
        className="spark"
        d="M16 5.5C16.9 12.2 19.8 15.1 26.5 16C19.8 16.9 16.9 19.8 16 26.5C15.1 19.8 12.2 16.9 5.5 16C12.2 15.1 15.1 12.2 16 5.5Z"
        fill="var(--black)"
      />
    </svg>
  );
}
