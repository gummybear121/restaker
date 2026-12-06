"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { displayApr, displayWholeHbar, formatHbar, periodDate } from "@restaker/core";
import type { Challenge, Dashboard, Session, SignMessage } from "../../lib/dashboard.ts";
import {
  acknowledgeAlert,
  alertFacts,
  completeSignIn,
  fetchDashboard,
  isUrgent,
  requestChallenge,
  sortAlerts,
} from "../../lib/dashboard.ts";
import { ACCOUNT_ID } from "../../lib/format.ts";

const NETWORK = process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
const PROJECT_ID = process.env["NEXT_PUBLIC_REOWN_PROJECT_ID"] ?? "";

const hashscanTx = (txId: string) => `https://hashscan.io/${NETWORK}/transaction/${encodeURIComponent(txId)}`;
const HBAR = (tinybar: bigint) => `${formatHbar(tinybar)} HBAR`;
const WHOLE_HBAR = (tinybar: bigint) => `${displayWholeHbar(tinybar)} HBAR`;
const node = (id: number | null) => (id === null ? "no node" : `node ${id}`);

interface Props {
  /**
   * The wallet's hedera_signMessage (lib/wallet.ts). Absent when no Reown project ID is configured: then
   * sign-in stops after showing the challenge text.
   */
  signMessage?: SignMessage;
}

/**
 * Sign-in by a wallet-signed challenge, then the holder's own dashboard. The session token is kept in
 * React state only: never in localStorage, sessionStorage or a cookie, so it is gone with the tab.
 */
export function DashboardPanel({ signMessage }: Props) {
  // /dashboard?account=0.0.x comes from Connect Wallet: ask for the sign-in text and sign it right away.
  const fromWallet = useSearchParams().get("account") ?? "";
  const [account, setAccount] = useState(fromWallet);
  const autoSignIn = useRef(Boolean(signMessage) && ACCOUNT_ID.test(fromWallet));
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [busy, setBusy] = useState(false);
  /** Row id of the alert being acknowledged. */
  const [acking, setAcking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function getChallenge() {
    setError(null);
    setChallenge(null);
    const id = account.trim();
    if (!ACCOUNT_ID.test(id)) {
      setError("Use the 0.0.x form, for example 0.0.1234.");
      return;
    }
    setBusy(true);
    const res = await requestChallenge(id);
    setBusy(false);
    if (res.ok) setChallenge(res.data);
    else setError(res.message);
  }

  async function load(s: Session) {
    setBusy(true);
    const res = await fetchDashboard(s.token);
    setBusy(false);
    if (res.ok) {
      setDashboard(res.data);
      return;
    }
    setError(res.message);
    if (res.status === 401) signOut();
  }

  async function sign() {
    if (!challenge || !signMessage) return;
    setError(null);
    setBusy(true);
    const res = await completeSignIn(challenge, signMessage);
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setSession(res.data);
    setChallenge(null);
    await load(res.data);
  }

  async function acknowledge(id: string) {
    if (!session) return;
    setError(null);
    setAcking(id);
    const res = await acknowledgeAlert(session.token, id);
    setAcking(null);
    if (!res.ok) {
      setError(res.message);
      if (res.status === 401) signOut();
      return;
    }
    await load(session);
  }

  function signOut() {
    setSession(null);
    setDashboard(null);
  }

  useEffect(() => {
    if (autoSignIn.current) void getChallenge();
    // Once, on arrival from Connect Wallet.
  }, []);
  useEffect(() => {
    if (!challenge || !autoSignIn.current) return;
    autoSignIn.current = false;
    void sign();
    // sign() reads the challenge just set.
  }, [challenge]);

  if (session) {
    return (
      <>
        <section className="panel">
          <div className="row">
            <span>
              Signed in as <strong>{session.accountId}</strong>
              <span className="muted small"> until {session.expiresAt}</span>
            </span>
            <span className="row actions">
              <button type="button" className="secondary" onClick={() => void load(session)} disabled={busy}>
                {busy ? "Loading…" : "Refresh"}
              </button>
              <button type="button" className="secondary" onClick={signOut}>
                Sign out
              </button>
            </span>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </section>
        {dashboard && (
          <DashboardView
            d={dashboard}
            acking={acking}
            busy={busy}
            onAcknowledge={(id) => void acknowledge(id)}
          />
        )}
      </>
    );
  }

  return (
    <section className="panel">
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          void getChallenge();
        }}
      >
        <label>
          Hedera account ID
          <input
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            placeholder="0.0.1234"
            autoComplete="off"
            spellCheck={false}
            inputMode="decimal"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Working…" : "Get the sign-in text"}
        </button>
      </form>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {challenge && (
        <div className="result">
          <h2>Text to sign</h2>
          <pre className="small wrap-anywhere" style={{ whiteSpace: "pre-wrap" }}>
            {challenge.message}
          </pre>
          <p className="muted small">
            Valid until {challenge.expiresAt}. Signing it costs nothing and moves nothing.
          </p>
          {signMessage ? (
            <button type="button" onClick={() => void sign()} disabled={busy}>
              Sign in with your wallet
            </button>
          ) : (
            <p className="muted">
              {PROJECT_ID
                ? "Signing needs the wallet connection to support message signing (hedera_signMessage), which this site does not offer yet. Sign-in stops here."
                : "Signing needs the wallet connection, which waits for a Reown project ID (NEXT_PUBLIC_REOWN_PROJECT_ID). Sign-in stops here."}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

interface ViewProps {
  d: Dashboard;
  /** Row id of the alert being acknowledged, if any. */
  acking: string | null;
  busy: boolean;
  onAcknowledge: (id: string) => void;
}

function DashboardView({ d, acking, busy, onAcknowledge }: ViewProps) {
  return (
    <>
      <section className="panel" aria-labelledby="dash-account">
        <h2 id="dash-account">Account {d.accountId}</h2>
        <dl>
          <dt>Tier</dt>
          <dd>{d.tier === null ? "Not a Restaker client yet" : d.tier === "paid" ? "Paid" : "Free"}</dd>
          {d.status && (
            <>
              <dt>Status</dt>
              <dd>{d.status}</dd>
            </>
          )}
          {d.consent && (
            <>
              <dt>Terms accepted</dt>
              <dd>
                version {d.consent.termsVersion} on {d.consent.ts} (residency declared:{" "}
                {d.consent.residencyDeclared})
              </dd>
            </>
          )}
          <dt>As of</dt>
          <dd>
            {d.asOf} (period {d.period})
          </dd>
        </dl>
      </section>

      <section className="panel" aria-labelledby="dash-alerts">
        <h2 id="dash-alerts">Alerts</h2>
        {d.alerts.length === 0 ? (
          <p className="muted">No alerts in the last 90 days.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col">Alert</th>
                  <th scope="col">Facts</th>
                  <th scope="col">Seen</th>
                </tr>
              </thead>
              <tbody>
                {sortAlerts(d.alerts).map(({ id, acknowledgedAt, alert }) => (
                  <tr key={id} className={isUrgent(alert.severity) ? "warn" : undefined}>
                    <td className="nowrap">{periodDate(alert.period)}</td>
                    <td>
                      <span className="tag">{alert.severity}</span>{" "}
                      <span className="alert-title">{alert.title}</span>
                    </td>
                    <td>
                      <dl>
                        {alertFacts(alert).map((f, i) => (
                          <Fact key={i} label={f.label} value={f.value} />
                        ))}
                      </dl>
                    </td>
                    <td>
                      {acknowledgedAt ? (
                        <span className="muted small">Acknowledged {acknowledgedAt}</span>
                      ) : (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => onAcknowledge(id)}
                          disabled={busy || acking !== null}
                        >
                          {acking === id ? "Saving…" : "Acknowledge"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="dash-proposal">
        <h2 id="dash-proposal">Current proposal</h2>
        {d.proposal ? (
          <div className={`result ${d.proposal.signable ? "good" : "bad"}`}>
            <p>
              Move {WHOLE_HBAR(d.proposal.stake)} from {node(d.proposal.fromNode)} to{" "}
              {node(d.proposal.toNode)}.
            </p>
            <dl>
              <dt>Rate now</dt>
              <dd>{displayApr(d.proposal.rFrom)} a year</dd>
              <dt>Rate after the move</dt>
              <dd>{displayApr(d.proposal.rTo)} a year</dd>
              <dt>Extra reward per day</dt>
              <dd>{HBAR(d.proposal.gainDay)}</dd>
              <dt>Forfeited on the switch day</dt>
              <dd>{HBAR(d.proposal.forfeit)}</dd>
              <dt>State</dt>
              <dd>{d.proposal.state}</dd>
              <dt>Expires</dt>
              <dd>{d.proposal.expiresAt}</dd>
              <dt>Proposal</dt>
              <dd>{d.proposal.id}</dd>
            </dl>
            <p className="muted small">
              {d.proposal.signable
                ? `The unsigned move is built when you sign (POST ${d.proposal.txPath}), never in advance.`
                : "Signing is closed for this proposal: it has expired, or it is after 23:45 UTC."}
            </p>
          </div>
        ) : (
          <p className="muted">No open proposal. Your stake is where Restaker would put it.</p>
        )}
      </section>

      <section className="panel" aria-labelledby="dash-moves">
        <h2 id="dash-moves">Recent moves</h2>
        {d.executions.length === 0 ? (
          <p className="muted">No moves in the last 90 days.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col">Move</th>
                  <th scope="col">Stake</th>
                  <th scope="col">How</th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {d.executions.map((e) => (
                  <tr key={e.proposalId} className={e.result === "SUCCESS" ? undefined : "warn"}>
                    <td className="nowrap">{periodDate(e.confirmedPd ?? e.pd)}</td>
                    <td>
                      {node(e.fromNode)} to {node(e.toNode)}
                    </td>
                    <td className="num">{WHOLE_HBAR(e.stake)}</td>
                    <td>{e.path}</td>
                    <td>
                      <a href={hashscanTx(e.txId)} target="_blank" rel="noreferrer">
                        {e.result}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="dash-fees">
        <h2 id="dash-fees">Fees (last 12 months)</h2>
        <dl>
          <dt>Assessed</dt>
          <dd>{HBAR(d.fees.assessed)}</dd>
          <dt>Collected</dt>
          <dd>{HBAR(d.fees.collected)}</dd>
          <dt>Not yet collected</dt>
          <dd>{HBAR(d.fees.unpaid)}</dd>
        </dl>
        {d.fees.assessments.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Days</th>
                  <th scope="col">Extra reward</th>
                  <th scope="col">Fee</th>
                  <th scope="col">Collection</th>
                </tr>
              </thead>
              <tbody>
                {d.fees.assessments.map((a) => (
                  <tr key={a.id}>
                    <td className="nowrap">
                      {periodDate(a.pdFrom)} to {periodDate(a.pdTo)}
                    </td>
                    <td className="num">{HBAR(a.extra)}</td>
                    <td className="num">{HBAR(a.fee)}</td>
                    <td>
                      {a.collection ? (
                        <a href={hashscanTx(a.collection.txId)} target="_blank" rel="noreferrer">
                          {a.collection.result} ({a.collection.method}, {HBAR(a.collection.amount)})
                        </a>
                      ) : (
                        <span className="muted">none yet</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="dash-allowance">
        <h2 id="dash-allowance">Allowance</h2>
        {d.allowance === null || (d.allowance.cap === null && d.allowance.nextFee === null) ? (
          <p className="muted">No allowance to Restaker on record.</p>
        ) : (
          <dl>
            <dt>Approved to Restaker</dt>
            <dd>
              {d.allowance.cap === null
                ? "none seen"
                : d.allowance.cap === 0n
                  ? "0 (revoked)"
                  : HBAR(d.allowance.cap)}
            </dd>
            <dt>Remaining</dt>
            <dd>
              {d.allowance.remaining === null
                ? "not read yet"
                : `${HBAR(d.allowance.remaining)}${d.allowance.seenAt ? `, as of ${d.allowance.seenAt}` : ""}`}
            </dd>
            <dt>Next fee</dt>
            <dd>
              {d.allowance.nextFee
                ? `${HBAR(d.allowance.nextFee.fee)} for the days to ${periodDate(d.allowance.nextFee.pdTo)}`
                : "none due"}
            </dd>
          </dl>
        )}
      </section>
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}
