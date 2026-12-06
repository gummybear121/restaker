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
THESIS: Restaker reads as a calibrated instrument: one scale, one cap line, every figure a reading. It refuses the neon crypto dashboard and the cream editorial page.
OWN-WORLD: Braun-housing warm grey (light) or graphite body (dark), ink type, one signal orange reserved for the cap. Geist with tabular figures, Geist Mono for IDs. Hairline spec-sheet rows, rounded graphite keys, fill meters on a 0-200% scale with the cap line at the centre.
STORY: The holder reads the question, pastes an account ID, gets a verdict plate and spec-sheet readings, then a node list where the cap line shows who is full and who has room.
FIRST VIEWPORT: Large left-set headline, muted lede, one wide ID field joined to a graphite Check key; below, the node fill strip crossed by the orange cap line.
FORM: Braun-style calibrated instrument, candidate 5 of 7, seed key 52330172.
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
        <header className="site-header">
          <SiteNav />
        </header>
        {/* The skip link's target. Each page renders its own <main> inside it. */}
        <div id="content" tabIndex={-1}>
          {children}
        </div>
      </body>
    </html>
  );
}
