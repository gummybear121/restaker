"use client";

import { usePathname } from "next/navigation";

const LINKS: { href: string; label: string; cta?: boolean }[] = [
  { href: "/#nodes", label: "Node health" },
  { href: "/method", label: "Method" },
  { href: "/ledger", label: "Ledger" },
  { href: "/faq", label: "FAQ" },
  { href: "/move", label: "Move (testnet)" },
  { href: "/onboarding", label: "Get started", cta: true },
];

/** The site's top links, with the current page marked for assistive tech and drawn with the signal rule. */
export function SiteNav() {
  const path = usePathname();
  return (
    <nav className="top" aria-label="Main">
      <a href="/" className="brand" aria-current={path === "/" ? "page" : undefined}>
        <BrandMark />
        Restaker
      </a>
      <ul className="links">
        {LINKS.map((l) => (
          <li key={l.href}>
            <a
              href={l.href}
              className={l.cta ? "cta" : undefined}
              aria-current={path === l.href ? "page" : undefined}
            >
              {l.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** A dial: the scale ring, and the needle resting on the cap. */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="10.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        className="needle"
        d="M12 12 L12 4.5"
        stroke="var(--signal)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="1.75" fill="currentColor" />
      <path
        d="M5.2 15.8 A7.75 7.75 0 0 1 18.8 15.8"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.35"
        strokeWidth="1.5"
        strokeDasharray="0.5 2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}
