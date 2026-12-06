import type { CSSProperties } from "react";
import type { NodesResponse } from "../lib/api.ts";
import { apiGet } from "../lib/api.ts";
import { apr, hbar } from "../lib/format.ts";
import { CheckForm } from "./check-form.tsx";
import { Fill, scalePosition } from "./fill-meter.tsx";
import { SnapshotNote } from "./snapshot-note.tsx";

export const dynamic = "force-dynamic";

const HEADLINE = "Is your stake earning the full rate?";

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

export default async function Home() {
  const nodes = await apiGet<NodesResponse>("/v1/mainnet/nodes");
  return (
    <main>
      <section className="hero" aria-labelledby="hero-title">
        <h1 id="hero-title">
          <Headline />
        </h1>
        <p className="lede">
          Hedera pays every node&apos;s stakers the same rate until the node holds more than 450M HBAR of
          rewarded stake. Past that the rate is diluted, and a node that was removed pays nothing at all.
          Paste an account ID to see what it earns and what it could earn.
        </p>
        <section className="panel check-panel" aria-label="Check an account">
          <CheckForm />
        </section>
      </section>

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
            // Every node's fill on one 0–200% scale; the orange line is the cap. The table below carries the figures.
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
