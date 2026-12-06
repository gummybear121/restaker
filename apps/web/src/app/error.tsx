"use client";

import { useEffect } from "react";

/**
 * Fallback for an unexpected error while rendering a page. Errors thrown on the server arrive with a
 * generic message and a digest (Next keeps the details in the server log), so only the digest is shown.
 */
export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <main>
      <h1>This page did not load</h1>
      <p role="alert">
        Something went wrong while building this page. Restaker never changes an account by itself: any change
        is one you sign in your own wallet.
      </p>
      <p>
        <button type="button" onClick={() => retry()}>
          Try again
        </button>
      </p>
      <p className="muted small">
        If it keeps happening, the Restaker API or the Hedera mirror node may be down. The{" "}
        <a href="/method">method page</a> does not depend on either.
        {digest && ` Error reference: ${digest}.`}
      </p>
    </main>
  );
}
