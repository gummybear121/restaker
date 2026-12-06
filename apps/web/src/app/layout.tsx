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
        <nav className="top">
          <a href="/" className="brand">
            Restaker
          </a>
          <a href="/onboarding">Get started</a>
          <a href="/#nodes">Node health</a>
          <a href="/method">Method</a>
          <a href="/ledger">Ledger</a>
          <a href="/move">Move (testnet)</a>
        </nav>
        {children}
      </body>
    </html>
  );
}
