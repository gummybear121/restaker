import { Suspense } from "react";
import { MovePanel } from "../move-panel.tsx";

export default function Home() {
  return (
    <main>
      <h1>Move stake</h1>
      <p className="lede">
        The API builds the transaction. This page rebuilds it with its own SDK and sends it to your wallet
        only if the bytes match exactly. Your wallet signs and pays the fee (about $0.0002).
      </p>
      {/* MovePanel reads ?holder= and ?node= with useSearchParams, which needs a Suspense boundary. */}
      <Suspense
        fallback={
          <section className="panel">
            <p className="muted" role="status">
              Loading…
            </p>
          </section>
        }
      >
        <MovePanel />
      </Suspense>
    </main>
  );
}
