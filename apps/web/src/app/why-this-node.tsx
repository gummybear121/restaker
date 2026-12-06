import { type ExplainedDecision, NOT_ADVICE } from "@restaker/core";

/**
 * The "Why this node" section: the deterministic template explanation (lib/explain.ts) as plain text,
 * never HTML (build plan Phase 3 task F.4), always with its disclaimer. No hooks, so both the server
 * page (/check) and the client onboarding step can render it.
 */
export function WhyThisNode({ explained }: { explained: ExplainedDecision }) {
  const { explanation, disclaimer } = explained;
  return (
    <section className="why" aria-labelledby="why-this-node">
      <h2 id="why-this-node">Why this node</h2>
      <p>{explanation.summary}</p>
      <ul>
        {explanation.steps.map((step, i) => (
          // A fixed, ordered list: the position is the identity.
          <li key={i}>{step}</li>
        ))}
      </ul>
      <p className="muted small wrap-anywhere">
        {disclaimer.startsWith(NOT_ADVICE) ? disclaimer : `${NOT_ADVICE} ${disclaimer}`}
      </p>
    </section>
  );
}
