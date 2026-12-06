import type { CSSProperties } from "react";
import type { NodesResponse, SegmentsResponse } from "../lib/api.ts";
import { apiGet } from "../lib/api.ts";
import { crawlReading, fillLine, networkSummary } from "../lib/bento.ts";
import { apr, count, hbar, percentBps } from "../lib/format.ts";
import { LEDGER_NETWORK, TOPIC_ID } from "../lib/ledger.ts";
import { CheckForm } from "./check-form.tsx";
import { ConnectWallet } from "./connect-wallet.tsx";
import { Fill, scalePosition } from "./fill-meter.tsx";
import { SnapshotNote } from "./snapshot-note.tsx";

export const dynamic = "force-dynamic";

const HEADLINE = "Never miss a staking reward.";

/** Where the move page signs: the same switch the move, onboarding and dashboard pages read. */
const MOVE_NETWORK = process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "Mainnet" : "Testnet";
const LEDGER_TOPIC = process.env["NEXT_PUBLIC_LEDGER_TOPIC_ID"]?.trim() ?? "";

/**
 * The headline, one masked span per word so the words can rise into place. The text content is the
 * plain sentence: spaces stay between the spans for screen readers and copy-paste.
 */
function Headline() {
  const words = HEADLINE.split(" ");
  return words.map((w, i) => (
    <span key={`${i}-${w}`}>
      <span className="word">
        <span style={{ "--w": i } as CSSProperties}>{w}</span>
      </span>
      {i < words.length - 1 ? " " : null}
    </span>
  ));
}

const FLAG_TEXT: Record<string, string> = { "over-cap": "over cap", "near-cap": "near cap" };

/** Flags as pills. The separator stays in the text for screen readers and copy-paste: "over cap, near cap". */
function Flags({ flags }: { flags: readonly string[] }) {
  return flags.map((f, i) => (
    <span key={f}>
      {i > 0 && <span className="visually-hidden">, </span>}
      <span className={`pill ${f}`}>{FLAG_TEXT[f] ?? f}</span>
    </span>
  ));
}

/** The ledger's message types (packages/core ledger schema), shown as a legend until the topic exists. */
const LEDGER_TYPES: [string, string][] = [
  ["snapshot", "The day's network data, hashed"],
  ["decision", "Each proposed move, with its numbers"],
  ["move_executed", "A move the holder signed"],
  ["fee_assessed", "Every fee, with its basis"],
  ["cost", "What running the agent cost"],
];

export default async function Home() {
  const [nodes, segments] = await Promise.all([
    apiGet<NodesResponse>("/v1/mainnet/nodes"),
    // Served only when the API has a database; a 404 or an error falls back to the snapshot's readings.
    apiGet<SegmentsResponse>("/v1/mainnet/segments"),
  ]);
  const crawl = segments.ok ? crawlReading(segments.data) : undefined;
  const summary = nodes.ok ? networkSummary(nodes.data.rows) : undefined;
  const best = summary?.mostRoom;
  const over = summary?.fullestOver;

  return (
    <main className="home">
      <div className="bento">
        <section className="card card-hero" aria-labelledby="hero-title">
          <p className="eyebrow">Autonomous staking agent</p>
          <h1 id="hero-title">
            <Headline />
          </h1>
          <p className="hero-copy">
            Restaker watches your stake every day. When your node goes over its cap or is removed, or unpaid
            rewards are about to expire, the agent prepares the fix. You sign in your own wallet and keep
            earning the full rate.
          </p>
          <section className="check-panel hero-check" aria-label="Check an account">
            <CheckForm />
          </section>

          <div className="hero-foot">
            {(summary || crawl) && (
              <dl className="stats">
                {nodes.ok && (
                  <div>
                    <dt>Full rate</dt>
                    <dd>
                      <span className="reading">{apr(nodes.data.networkRate)}</span>
                    </dd>
                  </div>
                )}
                {crawl ? (
                  <div>
                    <dt>Earning nothing</dt>
                    <dd>
                      <span className="reading">
                        {hbar(crawl.removedStakeTinybar)} <span className="unit">HBAR</span>
                      </span>
                    </dd>
                  </div>
                ) : (
                  summary && (
                    <div>
                      <dt>Nodes with room</dt>
                      <dd>
                        <span className="reading">
                          {summary.withRoom} <span className="of">of</span> {summary.total}
                        </span>
                      </dd>
                    </div>
                  )
                )}
              </dl>
            )}
            {crawl && (
              <p className="stats-note">
                {count(crawl.removedAccounts)} accounts are staked to removed nodes
                {crawl.overCapAccounts === undefined
                  ? ""
                  : ` and ${count(crawl.overCapAccounts)} to nodes over their cap`}
                .
                {crawl.lossPerYearTinybar === undefined
                  ? ""
                  : ` ${crawl.overCapAccounts === undefined ? "They" : "Together they"} miss ${hbar(crawl.lossPerYearTinybar)} HBAR of rewards a year.`}{" "}
                Accounts ≥ 10,000 HBAR, crawl of {crawl.date}.
              </p>
            )}
            <div className="hero-actions">
              <ConnectWallet className="btn btn-dark">
                Connect Wallet
                <ArrowGlyph />
              </ConnectWallet>
              {/* Not a switch: what each part of Restaker reads or signs on. */}
              <p className="segmented">
                <span className="on">
                  <span className="seg-label">Reads </span>Mainnet
                </span>
                <span className="visually-hidden">, </span>
                <span>
                  <span className="seg-label">Signs </span>
                  {MOVE_NETWORK}
                </span>
              </p>
            </div>
          </div>
        </section>

        <section className="card card-brain" aria-labelledby="brain-title">
          <div className="card-head">
            <h2 id="brain-title" className="eyebrow">
              Agent brain
            </h2>
            {nodes.ok &&
              (nodes.data.snapshot.current ? (
                <p className="live-tag">
                  <span className="pulse" aria-hidden="true" />
                  Live
                </p>
              ) : (
                <p className="live-tag">Period {nodes.data.snapshot.date}</p>
              ))}
          </div>

          {!nodes.ok ? (
            <p className="brain-empty">Node data is not available right now.</p>
          ) : best ? (
            <div className="target">
              <span className="target-icon" aria-hidden="true">
                <WalletGlyph />
              </span>
              <p>
                <strong>Node {best.nodeId}</strong>
                <span className="caps">Most room right now</span>
                <span className="target-meta">
                  {best.accountId} · {hbar(best.room)} HBAR of room · {percentBps(best.fillBps)} full
                </span>
              </p>
            </div>
          ) : (
            <p className="brain-empty">No node has room under the 10% buffer this period.</p>
          )}

          {nodes.ok && (
            <div className="alert-panel">
              <h3 className="caps">Optimizer alert</h3>
              <p>
                {over
                  ? `Node ${over.nodeId} is over its cap (${percentBps(over.fillBps)} full) and pays ${apr(over.rate)}. Nodes with room pay the full ${apr(nodes.data.networkRate)}.`
                  : `No node is over its cap this period. Nodes with room pay the full ${apr(nodes.data.networkRate)}.`}
              </p>
              <Trace d={fillLine(nodes.data.rows, 600, 120)} />
            </div>
          )}
        </section>

        <section className="card card-ledger" aria-labelledby="ledger-title">
          <div className="card-head">
            <h2 id="ledger-title" className="eyebrow">
              Public ledger
            </h2>
            <p className="ledger-state">
              {TOPIC_ID.test(LEDGER_TOPIC)
                ? LEDGER_NETWORK === "testnet"
                  ? "Live on testnet"
                  : "Live"
                : "Not live yet"}
            </p>
          </div>
          <ul className="ledger-legend">
            {LEDGER_TYPES.map(([code, what]) => (
              <li key={code}>
                <code>{code}</code>
                <span>{what}</span>
              </li>
            ))}
          </ul>
          <p className="ledger-note">
            {TOPIC_ID.test(LEDGER_TOPIC)
              ? `Every message is on public Hedera topic ${LEDGER_TOPIC}${LEDGER_NETWORK === "testnet" ? " (testnet)" : ""}. Replay it in your browser.`
              : "Publishing starts when the agent account goes live."}{" "}
            <a href="/ledger">Ledger replay</a>
          </p>
        </section>
      </div>

      <section className="nodes" aria-labelledby="nodes">
        <div className="nodes-head">
          <div>
            <h2 id="nodes">Node health</h2>
            <p className="live">
              <span className="live-dot" aria-hidden="true" />
              Mainnet, from the daily snapshot
            </p>
            {nodes.ok && (
              <p className="rate-readout">
                Full rate this period: <strong>{nodes.data.networkRate}</strong> tinybar per HBAR per day (
                {apr(nodes.data.networkRate)} a year).
              </p>
            )}
          </div>
          {nodes.ok && (
            // Every node's fill on one 0–200% scale; the line is the cap. The table below carries the figures.
            <div className="fill-strip" aria-hidden="true">
              {nodes.data.rows.map((r, i) => (
                <span
                  key={r.nodeId}
                  className={
                    r.flags.includes("over-cap") ? "over" : r.flags.includes("near-cap") ? "near" : undefined
                  }
                  style={{ "--h": scalePosition(r.fillBps), "--i": i } as CSSProperties}
                />
              ))}
            </div>
          )}
        </div>
        {!nodes.ok ? (
          <p className="error" role="alert">
            {nodes.message}
          </p>
        ) : (
          <>
            <div className="table-wrap nodes-wrap">
              <table className="nodes-table">
                <caption className="visually-hidden">
                  Every live mainnet node: rate, rewarded stake, fill and room for new stake
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Node</th>
                    <th scope="col">Account</th>
                    <th scope="col" className="num">
                      Rate (APR)
                    </th>
                    <th scope="col" className="num">
                      Rewarded stake (HBAR)
                    </th>
                    <th scope="col" className="num">
                      Fill
                    </th>
                    <th scope="col" className="num">
                      Room (HBAR)
                    </th>
                    <th scope="col">Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.data.rows.map((r) => (
                    <tr key={r.nodeId} className={r.flags.includes("over-cap") ? "warn" : undefined}>
                      <td>
                        <span className="node-id">{r.nodeId}</span>
                        {r.description ? <span className="node-host"> {r.description}</span> : null}
                      </td>
                      <td className="acct">{r.accountId}</td>
                      <td className="num">
                        {r.rate} <span className="apr">({apr(r.rate)})</span>
                      </td>
                      <td className="num">{hbar(r.stakeRewarded)}</td>
                      <td className="num">
                        <Fill bps={r.fillBps} />
                      </td>
                      <td className={BigInt(r.room) === 0n ? "num muted" : "num"}>{hbar(r.room)}</td>
                      <td className="nowrap">
                        <Flags flags={r.flags} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              Room is what a node can still take while staying 10% under its cap. Removed nodes are not listed
              by the mirror; accounts still staked to one show up in the checker as &quot;removed&quot;.
            </p>
            <SnapshotNote snapshot={nodes.data.snapshot} />
          </>
        )}
      </section>
    </main>
  );
}

/**
 * Every node's fill, left to right in table order, as one hand-drawn trace on the 0–200% scale; the
 * dashed line is the cap. Decorative: the table below carries the figures.
 */
function Trace({ d }: { d: string }) {
  return (
    <svg
      className="trace"
      viewBox="0 0 600 120"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <filter id="trace-hand" x="-2%" y="-10%" width="104%" height="120%">
          <feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7" />
          <feDisplacementMap in="SourceGraphic" scale="3" />
        </filter>
      </defs>
      <line className="trace-cap" x1="0" y1="60" x2="600" y2="60" />
      <path className="trace-shadow" d={d} filter="url(#trace-hand)" pathLength={1} />
      <path className="trace-line" d={d} filter="url(#trace-hand)" pathLength={1} />
    </svg>
  );
}

function WalletGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H17v2.5" strokeLinecap="round" />
      <rect x="4" y="7.5" width="16" height="11.5" rx="2.5" />
      <path d="M20 11h-3.5a2 2 0 0 0 0 4H20" />
      <circle cx="16.75" cy="13" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ArrowGlyph() {
  return (
    <svg className="arrow" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3 8h9.5M8.5 4l4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
