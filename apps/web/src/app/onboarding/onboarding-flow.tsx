"use client";

import { type ReactNode, useState } from "react";
import type { CheckResult, Wire } from "@restaker/core";
import { ConsentStep, type RecordedConsent } from "./consent-step.tsx";
import { MoveStep } from "./move-step.tsx";
import { Stepper } from "./stepper.tsx";

interface Props {
  accountId: string;
  /** The API's check result for the account (step 1); step 3 lists its targets. */
  check: Wire<CheckResult>;
  /** The snapshot's content address, from the API's snapshot metadata. */
  snapshotHash: string;
  /** Step 1, the checker result, rendered on the server. */
  children: ReactNode;
}

/** Steps 2 and 3 run in the browser; the consent record never leaves it (no consent API exists yet). */
export function OnboardingFlow({ accountId, check, snapshotHash, children }: Props) {
  const [consent, setConsent] = useState<RecordedConsent | null>(null);

  return (
    <div className="flow">
      <Stepper current={consent ? 2 : 1} />

      <section className="flow-check">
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
            check={check}
            snapshotHash={snapshotHash}
            ledger={consent.record.ledgerSecured}
            residence={consent.record.residence}
          />
        </section>
      )}
    </div>
  );
}
