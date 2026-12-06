import type { Metadata } from "next";
import type { ReactNode } from "react";
import { SiteNav } from "./site-nav.tsx";
import "./globals.css";

export const metadata: Metadata = {
  title: "Restaker",
  description: "Is your Hedera stake earning the full rate? A free checker and node-health page.",
};

/*
 * The design direction, emitted as an HTML comment so it survives the build (impeccable direction
 * contract). It is not displayed and is not read by assistive technology.
 */
const DIRECTION = `<!--
THESIS: Restaker is a bento of live cards on a near-black frame: the agent's state, the network's numbers and the ledger, each a solid slab of colour. It refuses the neon-glow crypto dashboard and the beige spec sheet.
OWN-WORLD: Near-black frame (#141414) in a rounded outer border; slabs of apricot orange (#E59D5C) and sage (#8FBC8F) with black type, dark cards with a hairline; Geist at 800-900 for headlines and readings, spaced caps for labels, Geist Mono for codes and IDs; every control a pill.
STORY: The holder reads "Sleep while your HBAR works.", pastes an account ID into the bar, and sees on the same screen the full rate, how many nodes have room, which node is over its cap, and what the ledger will publish.
FIRST VIEWPORT: Orange hero card left (58%) with headline, input bar, two readings, Connect Wallet; sage Agent Brain card and dark Public Ledger card stacked right.
FORM: the owner's pinned mockup (bento, orange and sage on black); pinned brief, no roll.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
-->`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div hidden dangerouslySetInnerHTML={{ __html: DIRECTION }} />
        <a href="#content" className="skip-link">
          Skip to content
        </a>
        {/* The rounded outer frame the whole site sits in. */}
        <div className="frame">
          <header className="site-header">
            <SiteNav />
          </header>
          {/* The skip link's target. Each page renders its own <main> inside it. */}
          <div id="content" tabIndex={-1}>
            {children}
          </div>
        </div>
      </body>
    </html>
  );
}
