import type { CheckResponse } from "../../lib/api.ts";
import { apiGet } from "../../lib/api.ts";
import { explainPick } from "../../lib/explain.ts";
import { ACCOUNT_ID, apr, hbar, SEGMENT_TEXT } from "../../lib/format.ts";
import { CheckForm } from "../check-form.tsx";
import { Fill } from "../fill-meter.tsx";
import { SnapshotNote } from "../snapshot-note.tsx";
import { WhyThisNode } from "../why-this-node.tsx";

export const dynamic = "force-dynamic";

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function Check({ searchParams }: Props) {
  const raw = (await searchParams)["account"];
  const id = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (!ACCOUNT_ID.test(id)) {
    return (
      <main>
        <h1>Check an account</h1>
        {id && (
          <p className="error" role="alert">
            Use the 0.0.x form, for example 0.0.1234.
          </p>
        )}
        <section className="panel check-panel" aria-label="Check an account">
          <CheckForm value={id} />
        </section>
      </main>
    );
  }

  const res = await apiGet<CheckResponse>(`/v1/mainnet/accounts/${id}/check`);
  if (!res.ok) {
    return (
      <main>
        <h1>
          Account <span className="id">{id}</span>
        </h1>
        <p className="error" role="alert">
          {res.message}
        </p>
        <section className="panel check-panel" aria-label="Check an account">
          <CheckForm value={id} />
        </section>
      </main>
    );
  }

  const r = res.data.result;
  const seg = SEGMENT_TEXT[r.segment] ?? { title: r.segment, good: true };
  const losing = BigInt(r.lossPerYear) > 0n;
  // Template text only (lib/explain.ts): null unless the verdict is "move" and some node has room.
  const explained = explainPick(r, res.data.snapshot.sha256);
  return (
    <main>
      <div className="check-head">
        <h1>
          Account <span className="id">{r.accountId}</span>
        </h1>
        <section className={`result ${seg.good ? "good" : "bad"}`}>
          <strong>{seg.title}.</strong>
          {r.pendingRewardPhantom && (
            <p>The &quot;pending reward&quot; your wallet may show for this node will never be paid.</p>
          )}
        </section>
      </div>

      <dl>
        <dt>Staked to</dt>
        <dd>
          {r.stakedNodeId === null
            ? "No node"
            : `Node ${r.stakedNodeId}${r.nodeAccountId ? ` (account ${r.nodeAccountId})` : " (removed from the network)"}`}
        </dd>
        <dt>Stake</dt>
        <dd>{r.stakeHbar.replace(/\B(?=(\d{3})+(?!\d))/g, ",")} HBAR</dd>
        <dt>Rate now</dt>
        <dd>
          {r.currentRate} tinybar per HBAR per day ({apr(r.currentRate)} a year), against the full{" "}
          {r.networkRate} ({apr(r.networkRate)})
        </dd>
        <dt>Missed reward</dt>
        <dd>{losing ? `${hbar(r.lossPerDay)} HBAR a day, ${hbar(r.lossPerYear)} HBAR a year` : "None"}</dd>
        {r.unpaidDays !== undefined && (
          <>
            <dt>Days since rewards were last paid</dt>
            <dd>{r.unpaidDays}</dd>
          </>
        )}
      </dl>

      {r.verdict === "move" && (
        <section className="moving" aria-labelledby="moving">
          <h2 id="moving">Moving</h2>
          <dl>
            <dt>Switch-day cost</dt>
            <dd>
              {BigInt(r.switchCost) === 0n
                ? "Nothing: the current node pays nothing for the day of the move"
                : `${hbar(r.switchCost)} HBAR (the day of the move earns nothing)`}
            </dd>
            <dt>Break-even</dt>
            <dd>{r.breakevenDays === undefined ? "Never" : `${r.breakevenDays} day(s)`}</dd>
          </dl>
          {r.targets.length === 0 ? (
            <p>
              No single node has room for the whole stake under the 10% buffer. Splitting it across accounts
              would be needed.
            </p>
          ) : (
            <>
              <p>
                Nodes with room for the whole stake, least full first. The first is what Restaker&apos;s
                published rule would pick; any of them pays the full rate today, and the choice is yours.
              </p>
              <div className="table-wrap">
                <table>
                  <caption className="visually-hidden">Nodes with room for the whole stake</caption>
                  <thead>
                    <tr>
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
                    {r.targets.slice(0, 10).map((t) => (
                      <tr key={t.nodeId}>
                        <td>
                          <span className="node-id">{t.nodeId}</span>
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
              <p className="muted small">
                You change your staked node yourself, in your wallet; the move costs a network fee of about
                $0.0002.
              </p>
              {explained && <WhyThisNode explained={explained} />}
            </>
          )}
        </section>
      )}
      {r.verdict === "below-min-gain" || r.verdict === "below-hysteresis" ? (
        <p>
          The gap to the full rate is too small for a move to pay off under Restaker&apos;s rule (the day of
          the move earns nothing).
        </p>
      ) : null}

      <section className="panel check-panel again" aria-label="Check an account">
        <CheckForm value={id} />
      </section>
      <SnapshotNote snapshot={res.data.snapshot} />
    </main>
  );
}
