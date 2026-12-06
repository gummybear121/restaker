import type { NodesResponse } from "../lib/api.ts";
import { apiGet } from "../lib/api.ts";
import { apr, hbar, percentBps } from "../lib/format.ts";
import { CheckForm } from "./check-form.tsx";
import { SnapshotNote } from "./snapshot-note.tsx";

export const dynamic = "force-dynamic";

const FLAG_TEXT: Record<string, string> = { "over-cap": "over cap", "near-cap": "near cap" };

export default async function Home() {
  const nodes = await apiGet<NodesResponse>("/v1/mainnet/nodes");
  return (
    <main>
      <h1>Is your stake earning the full rate?</h1>
      <p className="lede">
        Hedera pays every node&apos;s stakers the same rate until the node holds more than 450M HBAR of
        rewarded stake. Past that the rate is diluted, and a node that was removed pays nothing at all. Paste
        an account ID to see what it earns and what it could earn.
      </p>
      <section className="panel" aria-label="Check an account">
        <CheckForm />
      </section>

      <h2 id="nodes">Node health</h2>
      {!nodes.ok ? (
        <p className="error" role="alert">
          {nodes.message}
        </p>
      ) : (
        <>
          <p>
            Full rate this period: <strong>{nodes.data.networkRate}</strong> tinybar per HBAR per day (
            {apr(nodes.data.networkRate)} a year).
          </p>
          <div className="table-wrap">
            <table>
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
                      {r.nodeId}
                      {r.description ? <span className="muted small"> {r.description}</span> : null}
                    </td>
                    <td>{r.accountId}</td>
                    <td className="num">
                      {r.rate} ({apr(r.rate)})
                    </td>
                    <td className="num">{hbar(r.stakeRewarded)}</td>
                    <td className="num">{percentBps(r.fillBps)}</td>
                    <td className="num">{hbar(r.room)}</td>
                    <td className="nowrap">{r.flags.map((f) => FLAG_TEXT[f] ?? f).join(", ")}</td>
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
    </main>
  );
}
