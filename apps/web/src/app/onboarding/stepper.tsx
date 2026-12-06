import { ONBOARDING_STEPS, type OnboardingStep } from "../../lib/onboarding.ts";

/** Check → Consent → Move, with the current step marked. Used by the server page and the client flow. */
export function Stepper({ current }: { current: OnboardingStep }) {
  return (
    <nav aria-label="Onboarding steps">
      <ol className="row small" style={{ justifyContent: "flex-start", listStyle: "none", padding: 0 }}>
        {ONBOARDING_STEPS.map((label, i) => (
          <li
            key={label}
            aria-current={i === current ? "step" : undefined}
            className={i < current ? "done" : i > current ? "muted" : undefined}
          >
            {i === current ? (
              <strong>
                {i + 1}. {label}
              </strong>
            ) : (
              `${i + 1}. ${label}${i < current ? " ✓" : ""}`
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
