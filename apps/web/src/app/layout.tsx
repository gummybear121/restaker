import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Restaker",
  description: "Is your Hedera stake earning the full rate? A free checker and node-health page.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a href="#content" className="skip-link">
          Skip to content
        </a>
        <header>
          <nav className="top" aria-label="Main">
            <a href="/" className="brand">
              Restaker
            </a>
            <a href="/onboarding">Get started</a>
            <a href="/#nodes">Node health</a>
            <a href="/method">Method</a>
            <a href="/ledger">Ledger</a>
            <a href="/faq">FAQ</a>
            <a href="/move">Move (testnet)</a>
          </nav>
        </header>
        {/* The skip link's target. Each page renders its own <main> inside it. */}
        <div id="content" tabIndex={-1}>
          {children}
        </div>
      </body>
    </html>
  );
}
