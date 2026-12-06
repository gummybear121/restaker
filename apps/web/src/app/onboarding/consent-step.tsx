"use client";

import { useEffect, useState } from "react";
import {
  canonicalConsentJson,
  type ConsentRecord,
  consentHash,
  createConsentRecord,
  type DisclosureId,
  disclosuresFor,
  geoGate,
  LEDGER_CODE_DISCLOSURE,
  type LedgerIdentity,
  type LedgerSecured,
  TERMS_VERSION,
} from "@restaker/core";
import { type CountryOption, countryOptions } from "../../lib/onboarding.ts";

export interface RecordedConsent {
  record: ConsentRecord;
  canonical: string;
  sha256: string;
}

const FREE_DISCLOSURES = disclosuresFor("free");

const LEDGER_CHOICES: { value: LedgerSecured; label: string }[] = [
  { value: "yes", label: "Yes, a Ledger device signs for this account" },
  { value: "no", label: "No" },
  { value: "unsure", label: "Not sure" },
];

const LEDGER_TEXT: Record<LedgerSecured, string> = { yes: "Yes", no: "No", unsure: "Not sure" };
const IDENTITY_TEXT: Record<LedgerIdentity, string> = {
  account: "By account ID",
  code: "By a code (not full anonymity)",
};

interface Props {
  accountId: string;
  recorded: RecordedConsent | null;
  onRecorded: (consent: RecordedConsent | null) => void;
}

/** Step 2: free-tier disclosures, residence, the Ledger question, and the consent hash (Section 3.8). */
export function ConsentStep({ accountId, recorded, onRecorded }: Props) {
  // Country names come from the browser's Intl data, which can differ from the server's, so the list is
  // built after hydration rather than during server rendering.
  const [countries, setCountries] = useState<CountryOption[]>([]);
  useEffect(() => setCountries(countryOptions("en")), []);
  const [acks, setAcks] = useState<ReadonlySet<DisclosureId>>(new Set());
  const [residence, setResidence] = useState("");
  const [ledger, setLedger] = useState<LedgerSecured | "">("");
  const [identity, setIdentity] = useState<LedgerIdentity | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const freeGate = residence ? geoGate(residence, "free") : null;
  const paidGate = residence ? geoGate(residence, "paid") : null;
  const missing: string[] = [];
  if (acks.size < FREE_DISCLOSURES.length) missing.push("tick every disclosure");
  if (!residence) missing.push("choose your country of residence");
  if (!ledger) missing.push("answer the Ledger question");
  if (!identity) missing.push("choose how you appear on the public ledger");
  const blocked = freeGate && !freeGate.allowed ? freeGate.message : null;

  function toggle(id: DisclosureId, on: boolean) {
    const next = new Set(acks);
    if (on) next.add(id);
    else next.delete(id);
    setAcks(next);
  }

  async function record() {
    if (!ledger || !identity || missing.length > 0 || blocked) return;
    setError(null);
    setBusy(true);
    try {
      const r = createConsentRecord({
        accountId,
        disclosures: FREE_DISCLOSURES.map((d) => d.id).filter((id) => acks.has(id)),
        residence,
        tier: "free",
        ledgerSecured: ledger,
        ledgerIdentity: identity,
        at: new Date(),
      });
      onRecorded({ record: r, canonical: canonicalConsentJson(r), sha256: await consentHash(r) });
    } catch (e) {
      setError(`The consent record could not be made: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  if (recorded) {
    const r = recorded.record;
    return (
      <div className="result good">
        <p className="done">Consent recorded in this browser.</p>
        <dl>
          <dt>Account</dt>
          <dd>{r.accountId}</dd>
          <dt>Tier</dt>
          <dd>Free</dd>
          <dt>Terms version</dt>
          <dd>{r.termsVersion}</dd>
          <dt>Disclosures acknowledged</dt>
          <dd>{r.disclosures.join(", ")}</dd>
          <dt>Residence (declared)</dt>
          <dd>{countries.find((c) => c.code === r.residence)?.name ?? r.residence}</dd>
          <dt>Secured by a Ledger</dt>
          <dd>{LEDGER_TEXT[r.ledgerSecured]}</dd>
          <dt>On the public ledger</dt>
          <dd>{r.ledgerIdentity ? IDENTITY_TEXT[r.ledgerIdentity] : "Not chosen"}</dd>
          <dt>Time (UTC)</dt>
          <dd>{r.at}</dd>
          <dt>SHA-256</dt>
          <dd>{recorded.sha256}</dd>
        </dl>
        <details>
          <summary className="small">The canonical record that was hashed</summary>
          <pre className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {recorded.canonical}
          </pre>
        </details>
        <p className="muted small">
          No consent service exists yet, so nothing was sent to a server. The record stays in this browser tab
          and is gone when you close it.
        </p>
        <button type="button" className="secondary" onClick={() => onRecorded(null)}>
          Change my answers
        </button>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void record();
      }}
    >
      <p>Read each point and tick it. They apply to the free service, which is all Restaker offers today.</p>
      {FREE_DISCLOSURES.map((d) => (
        <label key={d.id}>
          <span>
            <input
              type="checkbox"
              checked={acks.has(d.id)}
              onChange={(e) => toggle(d.id, e.target.checked)}
            />{" "}
            <strong>{d.title}</strong>
          </span>
          <span>{d.text}</span>
        </label>
      ))}

      <label>
        Country where you live
        <select
          value={residence}
          onChange={(e) => setResidence(e.target.value)}
          required
          style={{ font: "inherit", padding: "0.5rem" }}
        >
          <option value="">Choose…</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {blocked && (
        <p className="error" role="alert">
          {blocked}
        </p>
      )}

      <fieldset>
        <legend>Is this account secured by a Ledger?</legend>
        {LEDGER_CHOICES.map((c) => (
          <label key={c.value} style={{ display: "block" }}>
            <input
              type="radio"
              name="ledger"
              value={c.value}
              checked={ledger === c.value}
              onChange={() => setLedger(c.value)}
            />{" "}
            {c.label}
          </label>
        ))}
        <p className="muted small">
          A Ledger device signs only some transaction types. If the account is Ledger-secured, the next step
          shows how to change node in your wallet&apos;s own staking screen.
        </p>
      </fieldset>

      <fieldset>
        <legend>How should this account appear on our public ledger?</legend>
        <p className="small" id="ledger-code-disclosure">
          Every recommendation and fee is published on a public Hedera ledger so anyone can check them.{" "}
          {LEDGER_CODE_DISCLOSURE}
        </p>
        {(["account", "code"] as const).map((v) => (
          <label key={v} style={{ display: "block" }}>
            <input
              type="radio"
              name="ledger-identity"
              value={v}
              checked={identity === v}
              onChange={() => setIdentity(v)}
              aria-describedby="ledger-code-disclosure"
            />{" "}
            {IDENTITY_TEXT[v]}
          </label>
        ))}
      </fieldset>

      <div className="result">
        <strong>Paid tier: not available yet.</strong>
        <p className="small">
          {paidGate && !paidGate.allowed
            ? paidGate.message
            : "It waits for written legal opinions. Restaker charges nothing today."}
        </p>
      </div>

      <p className="muted small">
        Terms version {TERMS_VERSION} (a draft: the full terms are written before any launch). Recording
        consent makes a record of your answers, the terms version and the time, and computes its SHA-256 hash
        in this browser. No consent service exists yet: nothing is sent to a server, and the record stays in
        this browser tab.
      </p>

      <button
        type="submit"
        disabled={busy || missing.length > 0 || blocked !== null}
        aria-describedby={missing.length > 0 ? "consent-missing" : undefined}
      >
        {busy ? "Working…" : "Record consent"}
      </button>
      {missing.length > 0 && (
        <p id="consent-missing" className="muted small">
          To continue: {missing.join(", ")}.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
