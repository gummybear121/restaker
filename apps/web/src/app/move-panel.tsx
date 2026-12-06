"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { PreparedStakeMove, StakeMoveIntent, StakeNetwork } from "@restaker/core";
import { StakeMoveIntentSchema } from "@restaker/core";
import type { MoveVerification } from "../lib/stake-move-2790.ts";
import { verifyPreparedMove } from "../lib/stake-move-2790.ts";
import type { Wallet } from "../lib/wallet.ts";

const NETWORK: StakeNetwork =
  process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
const PROJECT_ID = process.env["NEXT_PUBLIC_REOWN_PROJECT_ID"] ?? "";

interface Prepared {
  intent: StakeMoveIntent;
  raw: unknown;
  verification: MoveVerification;
}

export function MovePanel() {
  // Initial values from /move?holder=0.0.x&node=N (the onboarding flow links here).
  const searchParams = useSearchParams();
  const [holder, setHolder] = useState(() => searchParams.get("holder") ?? "");
  const [nodeId, setNodeId] = useState(() => searchParams.get("node") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [executed, setExecuted] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (account) setHolder(account);
  }, [account]);

  async function connect() {
    setError(null);
    try {
      const { getWallet } = await import("../lib/wallet.ts");
      const w = await getWallet(PROJECT_ID, NETWORK);
      w.onAccount(setAccount);
      setWallet(w);
      await w.open();
    } catch (e) {
      setError(`Wallet connection failed: ${String(e)}`);
    }
  }

  async function prepare() {
    setError(null);
    setPrepared(null);
    setExecuted(null);
    const intent = StakeMoveIntentSchema.safeParse({
      network: NETWORK,
      holder: holder.trim(),
      targetNodeId: Number(nodeId),
    });
    if (!intent.success) {
      setError("Enter an account ID like 0.0.1234 and a whole-number node ID.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/v1/moves/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(intent.data),
      });
      const raw: unknown = await res.json();
      if (!res.ok) {
        setError(`The API refused the move (${res.status}): ${JSON.stringify(raw)}`);
        return;
      }
      setPrepared({
        intent: intent.data,
        raw,
        verification: verifyPreparedMove(raw, intent.data, new Date()),
      });
    } catch (e) {
      setError(`Could not reach the API: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function sign() {
    if (!prepared || !wallet) return;
    // Check again right before sending: the time window may have closed since the move was prepared.
    const verification = verifyPreparedMove(prepared.raw, prepared.intent, new Date());
    setPrepared({ ...prepared, verification });
    if (!verification.ok) return;
    setBusy(true);
    setError(null);
    try {
      setExecuted(await wallet.signAndExecute(verification.move));
    } catch (e) {
      setError(`The wallet did not execute the move: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const move: PreparedStakeMove | null = prepared?.verification.ok ? prepared.verification.move : null;
  const secondsLeft = move ? Math.max(0, Math.floor((Date.parse(move.expiresAt) - now) / 1000)) : 0;
  const signBlocker = !PROJECT_ID
    ? "Wallet signing is off until NEXT_PUBLIC_REOWN_PROJECT_ID is set."
    : !account
      ? "Connect the holder's wallet to sign."
      : move && account !== move.params.holder
        ? `The connected account ${account} is not the holder ${move.params.holder}.`
        : secondsLeft < 15
          ? "This move is about to expire. Prepare it again."
          : null;

  return (
    <section className="panel">
      <div className="row">
        <span className="tag">{NETWORK}</span>
        {PROJECT_ID ? (
          <button type="button" className="secondary" onClick={connect}>
            {account ? `Connected: ${account}` : "Connect wallet"}
          </button>
        ) : (
          <span className="muted">Wallet connection waits for a Reown project ID.</span>
        )}
      </div>

      <form
        className="move-form"
        onSubmit={(e) => {
          e.preventDefault();
          void prepare();
        }}
      >
        <label>
          Holder account
          <input
            value={holder}
            onChange={(e) => setHolder(e.target.value)}
            placeholder="0.0.1234"
            className="id"
            readOnly={account !== null}
            inputMode="decimal"
            autoComplete="off"
          />
        </label>
        <label>
          Stake to node
          <input
            value={nodeId}
            onChange={(e) => setNodeId(e.target.value)}
            placeholder="3"
            inputMode="numeric"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Working…" : "Prepare move"}
        </button>
      </form>

      {error && <p className="error">{error}</p>}

      {prepared && !prepared.verification.ok && (
        <div className="result bad">
          <h2>Refused. This move will not be sent to a wallet.</h2>
          <ul>
            {prepared.verification.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      {move && (
        <div className="result good">
          <h2>Verified</h2>
          <ul>
            <li>
              It is the move you asked for: {move.params.holder} to node {move.params.targetNodeId}.
            </li>
            <li>
              Fee cap {Number(move.params.maxFeeTinybar) / 1e8} HBAR, memo {move.params.memo}.
            </li>
            <li>The bytes are identical to this page&apos;s own SDK 2.79.0 rebuild.</li>
          </ul>
          <dl>
            <dt>Transaction ID</dt>
            <dd>{move.transactionId}</dd>
            <dt>Submitted to</dt>
            <dd>{move.params.submitNodeAccountId}</dd>
            <dt>Expires in</dt>
            <dd>{secondsLeft} s</dd>
          </dl>
          <button type="button" onClick={sign} disabled={busy || signBlocker !== null}>
            Sign in wallet
          </button>
          {signBlocker && <p className="muted">{signBlocker}</p>}
        </div>
      )}

      {executed && (
        <p className="done">
          Executed {executed}.{" "}
          <a
            href={`https://${NETWORK === "mainnet" ? "mainnet-public" : "testnet"}.mirrornode.hedera.com/api/v1/accounts/${move?.params.holder ?? ""}`}
            target="_blank"
            rel="noreferrer"
          >
            Check staked_node_id on the mirror
          </a>
        </p>
      )}
    </section>
  );
}
