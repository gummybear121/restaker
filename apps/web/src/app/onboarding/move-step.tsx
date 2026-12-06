"use client";

import { useMemo, useState } from "react";
import {
  type CheckResult,
  type CheckTarget,
  type LedgerSecured,
  recommendationGate,
  type Wire,
} from "@restaker/core";
import { explainPick } from "../../lib/explain.ts";
import { hbar } from "../../lib/format.ts";
import { MIRROR_ORIGIN, moveHref, moveRoute } from "../../lib/onboarding.ts";
import { Fill } from "../fill-meter.tsx";
import { WhyThisNode } from "../why-this-node.tsx";

/** Same switch as the move page: it signs on testnet unless the build says mainnet. */
const MOVE_NETWORK = process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";

interface Props {
  accountId: string;
  /** The API's check result; its targets are the nodes with room, least full first. */
  check: Wire<CheckResult>;
  /** The snapshot's content address, shown in the explanation's disclaimer. */
  snapshotHash: string;
  ledger: LedgerSecured;
  /** Declared country of residence (ISO 3166-1 alpha-2), from the consent record. */
  residence: string;
}

/**
 * Step 3: pick any eligible node, then move on /move or by hand. Where personalised recommendations are
 * allowed, the rule's pick comes first and is preselected. Where they are not (Section 3.8: Nigeria),
 * there is no pick and no preselection: every node with room, in node-ID order, and no "Why this node"
 * explanation: it is not even built.
 */
export function MoveStep({ accountId, check, snapshotHash, ledger, residence }: Props) {
  const recommend = recommendationGate(residence).allowed;
  const targets = check.targets;
  // The rule's pick explained by the deterministic template (lib/explain.ts); no LLM is called.
  const explained = useMemo(
    () => (recommend ? explainPick(check, snapshotHash) : null),
    [recommend, check, snapshotHash],
  );
  const rows = recommend ? targets : [...targets].sort((a, b) => a.nodeId - b.nodeId);
  const [picked, setPicked] = useState<number | null>(recommend ? (rows[0]?.nodeId ?? null) : null);
  const target = rows.find((t) => t.nodeId === picked);
  const route = moveRoute(ledger);

  const manual = (t: Wire<CheckTarget>) => (
    <ol>
      <li>
        Open your wallet&apos;s own staking screen for account {accountId}. HashPack supports staking from a
        Ledger-secured account in that screen since version 6.2.0.
      </li>
      <li>
        Choose node {t.nodeId} (node account {t.accountId}). Some wallets list nodes by node ID, others by
        node account ID.
      </li>
      <li>
        Review the change in your wallet{ledger === "yes" ? " and on your Ledger device" : ""}, then sign.
      </li>
      <li>
        Check that it worked: <a href={`/check?account=${accountId}`}>check the account again</a>, or read{" "}
        <code>staked_node_id</code> on the{" "}
        <a href={`${MIRROR_ORIGIN}/api/v1/accounts/${accountId}`} target="_blank" rel="noreferrer">
          public mirror node
        </a>
        .
      </li>
    </ol>
  );

  return (
    <>
      {recommend ? (
        <p>
          These nodes have room for the whole stake. The first is what Restaker&apos;s published rule picks;
          any of them pays the full rate today, and the choice is yours.
        </p>
      ) : (
        <p>
          {residence === "NG"
            ? "Personalised recommendations are not offered to residents of Nigeria"
            : "Personalised recommendations are not offered where you live"}
          ; these are all nodes with room, in node order. Any of them pays the full rate today: pick one and
          move it yourself.
        </p>
      )}
      <div className="table-wrap">
        <table>
          <caption className="visually-hidden">Nodes with room for the whole stake: pick one</caption>
          <thead>
            <tr>
              <th scope="col">Pick</th>
              <th scope="col">Node</th>
              <th scope="col">Account</th>
              <th scope="col" className="num">
                Fill
              </th>
              <th scope="col" className="num">
                Room (HBAR)
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t, i) => (
              <tr key={t.nodeId} className={t.nodeId === picked ? "picked" : undefined}>
                <td>
                  <input
                    type="radio"
                    name="target"
                    aria-label={`Node ${t.nodeId}`}
                    checked={t.nodeId === picked}
                    onChange={() => setPicked(t.nodeId)}
                  />
                </td>
                <td>
                  <span className="node-id">{t.nodeId}</span>
                  {recommend && i === 0 ? <span className="pick"> (the rule&apos;s pick)</span> : null}
                  {t.description ? <span className="node-host"> {t.description}</span> : null}
                </td>
                <td className="acct">{t.accountId}</td>
                <td className="num">
                  <Fill bps={t.fillBps} />
                </td>
                <td className="num">{hbar(t.room)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {explained && <WhyThisNode explained={explained} />}

      {!target ? (
        <p className="muted">Pick a node above to see how to move to it.</p>
      ) : route === "manual" ? (
        <div className="result">
          <h2>Change node by hand</h2>
          <p>
            This account is secured by a Ledger. A Ledger device signs only some transaction types, and
            Restaker has not yet confirmed that a Ledger-secured account can sign a move sent from this site.
            Use your wallet&apos;s own staking screen instead:
          </p>
          {manual(target)}
        </div>
      ) : (
        <div className="result">
          <h2>Move to node {target.nodeId}</h2>
          <p>
            The move page asks the API for the transaction, rebuilds it in your browser, and sends it to your
            wallet only if the bytes match exactly. You sign it in your wallet and pay the network fee.
          </p>
          <p>
            <a href={moveHref(accountId, target.nodeId)}>
              <strong>
                Open the move page for {accountId} → node {target.nodeId}
              </strong>
            </a>
          </p>
          {MOVE_NETWORK === "testnet" && (
            <p className="small">
              In this build the move page signs on <strong>testnet</strong>, while the check above reads
              mainnet. To change node on mainnet today, do it by hand in your wallet (steps below).
            </p>
          )}
          <details open={route === "direct-then-manual"}>
            <summary className="small">
              {route === "direct-then-manual"
                ? "If your wallet refuses the transaction or shows an error, change node by hand"
                : "Or change node by hand in your wallet"}
            </summary>
            {manual(target)}
          </details>
        </div>
      )}
      <p className="muted small">
        The day you change node earns nothing at the old node&apos;s rate; the new rate starts the next UTC
        day.
      </p>
    </>
  );
}
