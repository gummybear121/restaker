"use client";

import { type ReactNode, useState } from "react";
import type { CheckTarget, Wire } from "@restaker/core";
import { ConsentStep, type RecordedConsent } from "./consent-step.tsx";
import { MoveStep } from "./move-step.tsx";
import { Stepper } from "./stepper.tsx";

interface Props {
  accountId: string;
  targets: Wire<CheckTarget>[];
  /** Step 1, the checker result, rendered on the server. */
  children: ReactNode;
}

/** Steps 2 and 3 run in the browser; the consent record never leaves it (no consent API exists yet). */
export function OnboardingFlow({ accountId, targets, children }: Props) {
  const [consent, setConsent] = useState<RecordedConsent | null>(null);

  return (
    <>
      <Stepper current={consent ? 2 : 1} />

      <section>
        <h2>1. Check</h2>
        {children}
      </section>

      <section className="panel">
        <h2>2. Consent</h2>
        <ConsentStep accountId={accountId} recorded={consent} onRecorded={setConsent} />
      </section>

      {consent && (
        <section className="panel">
          <h2>3. Move</h2>
          <MoveStep
            accountId={accountId}
            targets={targets}
            ledger={consent.record.ledgerSecured}
            residence={consent.record.residence}
          />
        </section>
      )}
    </>
  );
}
