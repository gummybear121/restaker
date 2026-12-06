import type { ReactNode } from "react";
import { type LedgerCostAmount, type LedgerCostKind, type LedgerReplay, periodDate } from "@restaker/core";
import {
  consensusTime,
  describeLedgerMessage,
  type FeeBasisCheck,
  hashscanTransactionUrl,
  hbarExact,
  isHashedHolder,
  ledgerSections,
  txText,
  usdMicros,
} from "../../lib/ledger.ts";

/** The fee basis check runs after the replay (it hashes in the browser), so it has its own state. */
export type BasisState =
  { state: "checking" } | { state: "error"; message: string } | { state: "done"; checks: FeeBasisCheck[] };

const PNL_FIELDS = [
  ["rev", "Revenue"],
  ["cost", "Cost"],
  ["net", "Net"],
  ["cumRev", "Revenue to date"],
  ["cumCost", "Cost to date"],
] as const;

const PAYOUT_REASON: Record<string, string> = {
  pre_assessment: "before a fee assessment",
  stale_365: "rewards unpaid for too long (stale_365)",
};

function Holder({ c }: { c: string }) {
  return (
    <>
      <code>{c}</code>
      {isHashedHolder(c) && <span className="muted"> (hashed)</span>}
    </>
  );
}

function Num({ children }: { children: ReactNode }) {
  return <td className="num">{children}</td>;
}

function Table({ caption, head, children }: { caption: string; head: ReactNode; children: ReactNode }) {
  return (
    <div className="table-wrap">
      <table>
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>{head}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Th({ children, num = false }: { children: ReactNode; num?: boolean }) {
  return (
    <th scope="col" className={num ? "num" : undefined}>
      {children}
    </th>
  );
}

function basisText(check: FeeBasisCheck | undefined, basis: BasisState): string {
  if (basis.state === "checking") return "Checking…";
  if (basis.state === "error") return "Not checked";
  if (!check) return "Not checked";
  switch (check.status) {
    case "match":
      return `Matches: ${check.detail}`;
    case "mismatch":
      return `Mismatch: ${check.detail}`;
    case "missing":
      return `Missing snapshots: ${check.detail}`;
    case "malformed":
      return `Cannot check: ${check.detail}`;
  }
}

/** Everything the replay shows once the topic is read. Pure rendering: no fetching, no hashing. */
export function LedgerReport({ replay: r, basis }: { replay: LedgerReplay; basis: BasisState }) {
  const t = r.total;
  const s = ledgerSections(r.entries);
  const counted = r.entries.filter((e) => e.duplicateOf === null).length;
  const kinds = Object.entries(t.costs.byKind) as [LedgerCostKind, LedgerCostAmount][];
  const pnlDiffers = r.pnlChecks.filter((c) => c.differs.length > 0).length;
  const checks = basis.state === "done" ? basis.checks : [];
  const basisById = new Map(checks.map((c) => [c.sequence, c]));
  const basisBad = checks.filter((c) => c.status !== "match").length;
  const problems = r.rejected.length + r.gaps.length + r.warnings.length + pnlDiffers + basisBad;

  return (
    <>
      <section className={`result ${problems === 0 ? "good" : "bad"}`}>
        {problems === 0 ? (
          <strong>
            Every message is valid, the sequence has no gaps, every published daily P&amp;L matches the replay
            {s.fees.length > 0 && (basis.state === "done" ? " and every fee basis matches" : "")}.
          </strong>
        ) : (
          <strong>
            {r.rejected.length} rejected message(s), {r.gaps.length} sequence gap(s), {r.warnings.length}{" "}
            warning(s), {pnlDiffers} daily P&amp;L difference(s), {basisBad} fee basis problem(s). Details are
            below.
          </strong>
        )}
        {basis.state === "error" && <p className="error">{basis.message}</p>}
      </section>

      <h2>Books, recomputed</h2>
      <dl>
        <dt>Fees collected</dt>
        <dd>{hbarExact(t.feesCollected + t.refunds)} HBAR</dd>
        <dt>Refunds</dt>
        <dd>{hbarExact(t.refunds)} HBAR, returned to holders by corrections</dd>
        <dt>Revenue (fees collected minus refunds)</dt>
        <dd>{hbarExact(t.feesCollected)} HBAR</dd>
        <dt>On-chain costs</dt>
        <dd>{hbarExact(t.costs.tinybar)} HBAR</dd>
        <dt>Net (revenue minus on-chain costs)</dt>
        <dd>{hbarExact(t.net)} HBAR</dd>
        <dt>Off-chain costs</dt>
        <dd>
          {usdMicros(t.costs.usdMicros)}, paid in dollars and not included in net (the topic carries no
          exchange rate)
        </dd>
        <dt>Fees assessed</dt>
        <dd>
          {hbarExact(t.feesAssessed)} HBAR, of which {hbarExact(t.outstanding)} HBAR is not collected
        </dd>
        <dt>Capital in (builder funding)</dt>
        <dd>{hbarExact(t.capitalIn)} HBAR, kept out of revenue and net</dd>
      </dl>
      <p className="muted small">
        {counted} message(s) counted. A message repeated under the same ID is counted once. A refund lowers
        revenue in the period of its correction.
      </p>

      {kinds.length > 0 && (
        <>
          <h2>Costs by kind</h2>
          <Table
            caption="On-chain and off-chain costs by kind"
            head={
              <>
                <Th>Kind</Th>
                <Th num>HBAR</Th>
                <Th num>USD (off-chain)</Th>
              </>
            }
          >
            {kinds.map(([kind, c]) => (
              <tr key={kind}>
                <td>{kind}</td>
                <Num>{hbarExact(c.tinybar)}</Num>
                <Num>{usdMicros(c.usdMicros)}</Num>
              </tr>
            ))}
          </Table>
        </>
      )}

      {r.periods.length > 0 && (
        <>
          <h2>By staking period</h2>
          <Table
            caption="Books by staking period"
            head={
              <>
                <Th>Period</Th>
                <Th num>Capital in</Th>
                <Th num>Costs (HBAR)</Th>
                <Th num>Costs (USD)</Th>
                <Th num>Fees assessed</Th>
                <Th num>Fees collected</Th>
                <Th num>Refunds</Th>
                <Th num>Revenue</Th>
                <Th num>Net</Th>
                <Th num>Net to date</Th>
              </>
            }
          >
            {r.periods.map((p) => (
              <tr key={p.period}>
                <td className="nowrap">
                  {p.period} <span className="muted small">{periodDate(p.period)}</span>
                </td>
                <Num>{hbarExact(p.capitalIn)}</Num>
                <Num>{hbarExact(p.costs.tinybar)}</Num>
                <Num>{usdMicros(p.costs.usdMicros)}</Num>
                <Num>{hbarExact(p.feesAssessed)}</Num>
                <Num>{hbarExact(p.feesCollected + p.refunds)}</Num>
                <Num>{hbarExact(p.refunds)}</Num>
                <Num>{hbarExact(p.feesCollected)}</Num>
                <Num>{hbarExact(p.net)}</Num>
                <Num>{hbarExact(p.cumulative.net)}</Num>
              </tr>
            ))}
          </Table>
          <p className="muted small">Amounts in HBAR unless marked. A period is a UTC day.</p>
        </>
      )}

      {r.pnlChecks.length > 0 && (
        <>
          <h2>Published daily P&amp;L against the replay</h2>
          <p className="muted small">
            Each <code>pnl_daily</code> message next to the figures this page recomputed for the same period.
            A figure that differs is marked ≠.
          </p>
          <Table
            caption="Published daily P&L against the replay"
            head={
              <>
                <Th>Period</Th>
                <Th num>Seq</Th>
                {PNL_FIELDS.map(([f, label]) => (
                  <Th key={f} num>
                    {label}, published / replay
                  </Th>
                ))}
                <Th>Check</Th>
              </>
            }
          >
            {r.pnlChecks.map((c) => (
              <tr key={c.sequence} className={c.differs.length > 0 ? "warn" : undefined}>
                <td>{c.period}</td>
                <Num>{c.sequence}</Num>
                {PNL_FIELDS.map(([f]) =>
                  c.differs.includes(f) ? (
                    <Num key={f}>
                      <strong>
                        {hbarExact(c.reported[f])} ≠ {hbarExact(c.recomputed[f])}
                      </strong>
                    </Num>
                  ) : (
                    <Num key={f}>{hbarExact(c.reported[f])}</Num>
                  ),
                )}
                <td>{c.differs.length === 0 ? "Matches" : `Differs: ${c.differs.join(", ")}`}</td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {(s.fees.length > 0 || s.collections.length > 0 || s.corrections.length > 0) && <h2>Fees</h2>}
      {s.fees.length > 0 && (
        <>
          <h3>Assessments and their snapshot basis</h3>
          <p className="muted small">
            An assessment is not revenue; only a collection is. Its <code>basis</code> is a Merkle root over
            the archive digests of the snapshots it used, in period order. This page rebuilds that root from
            the <code>snapshot</code> messages on this topic, independently of Restaker. The rate a node paid
            in period p is published in the snapshot of p + 1, so an assessment of periods a–b rests on the
            snapshots a + 1 to b + 1, and the first assessment after a move also on the snapshot of a. Newer
            assessments state the range they used (<code>basisFrom</code>–<code>basisTo</code>), and the root
            is rebuilt over exactly that range.
          </p>
          <Table
            caption="Fee assessments, collections against them and the basis check"
            head={
              <>
                <Th num>Seq</Th>
                <Th>Holder</Th>
                <Th>Periods</Th>
                <Th num>Extra reward</Th>
                <Th num>Forfeit netted</Th>
                <Th num>Rate</Th>
                <Th num>Fee</Th>
                <Th num>Collected</Th>
                <Th num>Refunded</Th>
                <Th>Basis</Th>
              </>
            }
          >
            {s.fees.map((f) => {
              const m = f.message;
              const check = basisById.get(f.sequence);
              const bad = check !== undefined && check.status !== "match";
              return (
                <tr key={f.sequence} className={bad ? "warn" : undefined}>
                  <Num>{f.sequence}</Num>
                  <td>
                    <Holder c={m.c} />
                  </td>
                  <td className="nowrap">
                    {m.pdFrom}–{m.pdTo}
                  </td>
                  <Num>{hbarExact(BigInt(m.extra))}</Num>
                  <Num>{hbarExact(BigInt(m.forfeitNet))}</Num>
                  <Num>{m.rate}</Num>
                  <Num>{hbarExact(BigInt(m.fee))}</Num>
                  <Num>{hbarExact(f.collected)}</Num>
                  <Num>{hbarExact(f.refunded)}</Num>
                  <td className="small wrap-anywhere">
                    {bad ? <strong>{basisText(check, basis)}</strong> : basisText(check, basis)}
                    <br />
                    <span className="muted">root {m.basis.join(", ") || "none"}</span>
                  </td>
                </tr>
              );
            })}
          </Table>
          <p className="muted small">Amounts in HBAR.</p>
        </>
      )}

      {s.collections.length > 0 && (
        <>
          <h3>Collections (revenue)</h3>
          <Table
            caption="Fees collected"
            head={
              <>
                <Th num>Seq</Th>
                <Th num>Period</Th>
                <Th>Holder</Th>
                <Th num>Fee (HBAR)</Th>
                <Th>Assessment</Th>
                <Th>Pull transaction</Th>
              </>
            }
          >
            {s.collections.map(({ sequence, message: m }) => (
              <tr key={sequence}>
                <Num>{sequence}</Num>
                <Num>{m.pd}</Num>
                <td>
                  <Holder c={m.c} />
                </td>
                <Num>{hbarExact(BigInt(m.fee))}</Num>
                <td className="small">{m.asm}</td>
                <td className="small">{m.tx}</td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {s.corrections.length > 0 && (
        <>
          <h3>Corrections and refunds</h3>
          <Table
            caption="Corrections"
            head={
              <>
                <Th num>Seq</Th>
                <Th num>Period</Th>
                <Th>Corrects</Th>
                <Th>Reason</Th>
                <Th num>Refund (HBAR)</Th>
                <Th>Refund transaction</Th>
              </>
            }
          >
            {s.corrections.map(({ sequence, message: m }) => (
              <tr key={sequence}>
                <Num>{sequence}</Num>
                <Num>{m.pd}</Num>
                <td className="small">{m.ref}</td>
                <td>{m.reason}</td>
                <Num>{m.amt === undefined ? "none" : hbarExact(BigInt(m.amt))}</Num>
                <td className="small">{m.refundTx}</td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {s.decisionDays.length > 0 && (
        <>
          <h2>Decisions</h2>
          <p className="muted small">
            A day with many proposals publishes one <code>decision_set</code>: the Merkle root over that
            day&apos;s decisions and their count. The decisions themselves are served with an inclusion proof
            that must hash up to this root.
          </p>
          <Table
            caption="Decisions by period"
            head={
              <>
                <Th>Period</Th>
                <Th num>Decision messages</Th>
                <Th>Decision sets</Th>
              </>
            }
          >
            {s.decisionDays.map((d) => (
              <tr key={d.period}>
                <td className="nowrap">
                  {d.period} <span className="muted small">{periodDate(d.period)}</span>
                </td>
                <Num>{d.individual}</Num>
                <td className="small wrap-anywhere">
                  {d.sets.length === 0
                    ? "none"
                    : d.sets.map(({ sequence, message: m }) => (
                        <span key={sequence}>
                          seq {sequence}: {m.count} decisions, {m.algo}, root <code>{m.root}</code>
                          <br />
                        </span>
                      ))}
                </td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {s.moves.length > 0 && (
        <>
          <h2>Moves executed</h2>
          <Table
            caption="Moves executed"
            head={
              <>
                <Th num>Seq</Th>
                <Th num>Period</Th>
                <Th>Holder</Th>
                <Th>Node</Th>
                <Th>Holder&apos;s transaction</Th>
                <Th>Decision</Th>
              </>
            }
          >
            {s.moves.map(({ sequence, message: m }) => (
              <tr key={sequence}>
                <Num>{sequence}</Num>
                <Num>{m.pd}</Num>
                <td>
                  <Holder c={m.c} />
                </td>
                <td className="nowrap">
                  {m.from} → {m.to}
                </td>
                <td className="small">{txText(m.c, m.tx)}</td>
                <td className="small">{m.dec}</td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {s.payoutTriggers.length > 0 && (
        <>
          <h2>Payout triggers</h2>
          <Table
            caption="Payout triggers"
            head={
              <>
                <Th num>Seq</Th>
                <Th num>Period</Th>
                <Th>Holder</Th>
                <Th>Reason</Th>
                <Th>Transaction</Th>
              </>
            }
          >
            {s.payoutTriggers.map(({ sequence, message: m }) => (
              <tr key={sequence}>
                <Num>{sequence}</Num>
                <Num>{m.pd}</Num>
                <td>
                  <Holder c={m.c} />
                </td>
                <td>{PAYOUT_REASON[m.reason] ?? m.reason}</td>
                <td className="small">{m.tx}</td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {s.allowances.length > 0 && (
        <>
          <h2>Allowances</h2>
          <p className="muted small">
            The HBAR allowance each holder gave Restaker, after each change. A cap is a limit, not money
            moved, so it is never in the books.
          </p>
          <Table
            caption="Allowance changes"
            head={
              <>
                <Th num>Seq</Th>
                <Th num>Period</Th>
                <Th>Holder</Th>
                <Th>Change</Th>
                <Th num>Cap (HBAR)</Th>
              </>
            }
          >
            {s.allowances.map(({ sequence, message: m }) => (
              <tr key={sequence}>
                <Num>{sequence}</Num>
                <Num>{m.pd}</Num>
                <td>
                  <Holder c={m.c} />
                </td>
                <td>{m.state}</td>
                <Num>{hbarExact(BigInt(m.cap))}</Num>
              </tr>
            ))}
          </Table>
        </>
      )}

      {(r.gaps.length > 0 || r.warnings.length > 0 || r.rejected.length > 0) && (
        <>
          <h2>Checks</h2>
          {r.gaps.length > 0 && (
            <p className="error">
              Missing sequence numbers:{" "}
              {r.gaps.map((g) => (g.from === g.to ? `${g.from}` : `${g.from}–${g.to}`)).join(", ")}. The
              mirror did not return them, so the books above may be incomplete.
            </p>
          )}
          {r.rejected.length > 0 && (
            <Table
              caption="Rejected messages"
              head={
                <>
                  <Th num>Seq</Th>
                  <Th>Rejected because</Th>
                  <Th>Content</Th>
                </>
              }
            >
              {r.rejected.map((x, i) => (
                <tr key={`${x.sequence ?? "none"}-${i}`} className="warn">
                  <Num>
                    {x.consensusTimestamp ? (
                      <a href={hashscanTransactionUrl(x.consensusTimestamp)} target="_blank" rel="noreferrer">
                        {x.sequence ?? "?"}
                      </a>
                    ) : (
                      (x.sequence ?? "?")
                    )}
                  </Num>
                  <td>{x.reason}</td>
                  <td className="small">
                    <code>{x.text ?? ""}</code>
                  </td>
                </tr>
              ))}
            </Table>
          )}
          {r.warnings.length > 0 && (
            <ul>
              {r.warnings.map((w, i) => (
                <li key={`${w.sequence}-${i}`}>
                  Sequence {w.sequence}: {w.text}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <h2>Messages</h2>
      {r.entries.length === 0 ? (
        <p className="muted">The topic has no valid ledger messages yet.</p>
      ) : (
        <Table
          caption="Every valid message on the topic"
          head={
            <>
              <Th num>Seq</Th>
              <Th>Consensus time (UTC)</Th>
              <Th>Type</Th>
              <Th num>Period</Th>
              <Th>Content</Th>
            </>
          }
        >
          {r.entries.map((e) => (
            <tr key={e.sequence} className={e.duplicateOf === null ? undefined : "warn"}>
              <Num>{e.sequence}</Num>
              <td className="nowrap">
                <a href={hashscanTransactionUrl(e.consensusTimestamp)} target="_blank" rel="noreferrer">
                  {consensusTime(e.consensusTimestamp)}
                </a>
              </td>
              <td>{e.message.t}</td>
              <Num>{e.message.pd}</Num>
              <td className="small">
                {describeLedgerMessage(e.message)}
                <span className="muted"> · id {e.message.id}</span>
                {e.duplicateOf !== null && (
                  <span className="muted"> · repeat of {e.duplicateOf}, not counted</span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
