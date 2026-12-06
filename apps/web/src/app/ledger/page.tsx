"use client";

import { use, useEffect, useState } from "react";
import { type LedgerCostAmount, type LedgerCostKind, type LedgerReplay, replayLedger } from "@restaker/core";
import {
  chooseTopic,
  consensusTime,
  describeLedgerMessage,
  fetchTopicMessages,
  hashscanTopicUrl,
  hashscanTransactionUrl,
  hbarExact,
  usdMicros,
} from "../../lib/ledger.ts";

const ENV_TOPIC = process.env["NEXT_PUBLIC_LEDGER_TOPIC_ID"];

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default function LedgerPage({ searchParams }: Props) {
  const raw = use(searchParams)["topic"];
  const choice = chooseTopic(Array.isArray(raw) ? raw[0] : raw, ENV_TOPIC);

  return (
    <main>
      <h1>Ledger replay</h1>
      <p className="lede">
        Restaker writes every snapshot, decision, fee and cost to a public Hedera Consensus Service topic.
        This page reads that topic straight from the public mainnet mirror node, in your browser, checks every
        message against the published schema and recomputes the books. Nothing here comes from Restaker&apos;s
        own servers.
      </p>

      {choice.kind === "none" && (
        <section className="panel">
          <p>
            <strong>The ledger topic is not created yet.</strong> It waits for Restaker&apos;s agent account,
            whose keys are held in AWS KMS, and that account is not created yet either. Until then there is
            nothing to replay. When the topic exists its ID will be published here and in the README.
          </p>
          <p className="muted small">
            You can replay any topic that uses the same schema by entering its ID below.
          </p>
        </section>
      )}
      {choice.kind === "invalid" && (
        <p className="error" role="alert">
          &quot;{choice.value}&quot; is not a topic ID. Use the 0.0.x form, for example 0.0.1234.
        </p>
      )}

      {choice.kind === "topic" && <Replay key={choice.topicId} topicId={choice.topicId} />}

      <section className="panel">
        <form action="/ledger" method="get" className="row">
          <label>
            Ledger topic ID
            <input
              name="topic"
              defaultValue={choice.kind === "topic" ? choice.topicId : ""}
              placeholder="0.0.1234"
              autoComplete="off"
              spellCheck={false}
              title="The 0.0.x form, for example 0.0.1234"
              required
              pattern="0\.0\.[1-9][0-9]{0,18}"
            />
          </label>
          <button type="submit">Replay</button>
        </form>
      </section>
    </main>
  );
}

type Load =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "done"; replay: LedgerReplay; pages: number; truncated: boolean; readAt: string };

function Replay({ topicId }: { topicId: string }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });

  useEffect(() => {
    const abort = new AbortController();
    fetchTopicMessages(topicId, { signal: abort.signal }).then(
      (out) =>
        setLoad({
          state: "done",
          replay: replayLedger(out.records),
          pages: out.pages,
          truncated: out.truncated,
          readAt: new Date().toISOString(),
        }),
      (e: unknown) => {
        if (abort.signal.aborted) return;
        const detail = e instanceof Error ? e.message : String(e);
        setLoad({ state: "error", message: `Could not read the topic from the mirror node: ${detail}.` });
      },
    );
    return () => abort.abort();
  }, [topicId]);

  const topicLink = (
    <a href={hashscanTopicUrl(topicId)} target="_blank" rel="noreferrer">
      {topicId}
    </a>
  );

  if (load.state === "loading")
    return (
      <p className="muted" role="status">
        Reading topic {topicLink} from the mainnet mirror…
      </p>
    );
  if (load.state === "error")
    return (
      <p className="error" role="alert">
        {load.message}
      </p>
    );

  const r = load.replay;
  const t = r.total;
  const counted = r.entries.filter((e) => e.duplicateOf === null).length;
  const kinds = Object.entries(t.costs.byKind) as [LedgerCostKind, LedgerCostAmount][];
  const clean = r.rejected.length === 0 && r.gaps.length === 0 && r.warnings.length === 0;

  return (
    <>
      <p className="muted small">
        Topic {topicLink}: {r.entries.length + r.rejected.length} message(s) over {load.pages} mirror page(s),
        last sequence number {r.lastSequence ?? "none"}, read at {load.readAt}.
      </p>
      {load.truncated && (
        <p className="error">
          The page limit stopped the read before the end of the topic. The figures are partial.
        </p>
      )}

      <section className={`result ${clean ? "good" : "bad"}`}>
        {clean ? (
          <strong>Every message is valid, the sequence has no gaps and nothing needs a second look.</strong>
        ) : (
          <strong>
            {r.rejected.length} rejected message(s), {r.gaps.length} sequence gap(s), {r.warnings.length}{" "}
            warning(s). Details are below.
          </strong>
        )}
      </section>

      <h2>Books, recomputed</h2>
      <dl>
        <dt>Fees collected (revenue)</dt>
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
        {counted} message(s) counted. A message repeated under the same ID is counted once.
      </p>

      {kinds.length > 0 && (
        <>
          <h2>Costs by kind</h2>
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">On-chain and off-chain costs by kind</caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col" className="num">
                    HBAR
                  </th>
                  <th scope="col" className="num">
                    USD (off-chain)
                  </th>
                </tr>
              </thead>
              <tbody>
                {kinds.map(([kind, c]) => (
                  <tr key={kind}>
                    <td>{kind}</td>
                    <td className="num">{hbarExact(c.tinybar)}</td>
                    <td className="num">{usdMicros(c.usdMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {r.periods.length > 0 && (
        <>
          <h2>By staking period</h2>
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">Books by staking period</caption>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col" className="num">
                    Capital in
                  </th>
                  <th scope="col" className="num">
                    Costs (HBAR)
                  </th>
                  <th scope="col" className="num">
                    Costs (USD)
                  </th>
                  <th scope="col" className="num">
                    Fees assessed
                  </th>
                  <th scope="col" className="num">
                    Fees collected
                  </th>
                  <th scope="col" className="num">
                    Net
                  </th>
                  <th scope="col" className="num">
                    Net to date
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.periods.map((p) => (
                  <tr key={p.period}>
                    <td className="nowrap">
                      {p.period} <span className="muted small">{periodDate(p.period)}</span>
                    </td>
                    <td className="num">{hbarExact(p.capitalIn)}</td>
                    <td className="num">{hbarExact(p.costs.tinybar)}</td>
                    <td className="num">{usdMicros(p.costs.usdMicros)}</td>
                    <td className="num">{hbarExact(p.feesAssessed)}</td>
                    <td className="num">{hbarExact(p.feesCollected)}</td>
                    <td className="num">{hbarExact(p.net)}</td>
                    <td className="num">{hbarExact(p.cumulative.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">Amounts in HBAR unless marked. A period is a UTC day.</p>
        </>
      )}

      {r.pnlChecks.length > 0 && (
        <>
          <h2>Published daily P&amp;L against the replay</h2>
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">Published daily P&amp;L against the replay</caption>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col" className="num">
                    Seq
                  </th>
                  <th scope="col" className="num">
                    Revenue, published
                  </th>
                  <th scope="col" className="num">
                    Revenue, replay
                  </th>
                  <th scope="col" className="num">
                    Cost, published
                  </th>
                  <th scope="col" className="num">
                    Cost, replay
                  </th>
                  <th scope="col">Check</th>
                </tr>
              </thead>
              <tbody>
                {r.pnlChecks.map((c) => (
                  <tr key={c.sequence} className={c.differs.length > 0 ? "warn" : undefined}>
                    <td>{c.period}</td>
                    <td className="num">{c.sequence}</td>
                    <td className="num">{hbarExact(c.reported.rev)}</td>
                    <td className="num">{hbarExact(c.recomputed.rev)}</td>
                    <td className="num">{hbarExact(c.reported.cost)}</td>
                    <td className="num">{hbarExact(c.recomputed.cost)}</td>
                    <td>{c.differs.length === 0 ? "Matches" : `Differs: ${c.differs.join(", ")}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
            <div className="table-wrap">
              <table>
                <caption className="visually-hidden">Rejected messages</caption>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Seq
                    </th>
                    <th scope="col">Rejected because</th>
                    <th scope="col">Content</th>
                  </tr>
                </thead>
                <tbody>
                  {r.rejected.map((x, i) => (
                    <tr key={`${x.sequence ?? "none"}-${i}`} className="warn">
                      <td className="num">
                        {x.consensusTimestamp ? (
                          <a
                            href={hashscanTransactionUrl(x.consensusTimestamp)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {x.sequence ?? "?"}
                          </a>
                        ) : (
                          (x.sequence ?? "?")
                        )}
                      </td>
                      <td>{x.reason}</td>
                      <td className="small">
                        <code>{x.text ?? ""}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Every valid message on the topic</caption>
            <thead>
              <tr>
                <th scope="col" className="num">
                  Seq
                </th>
                <th scope="col">Consensus time (UTC)</th>
                <th scope="col">Type</th>
                <th scope="col" className="num">
                  Period
                </th>
                <th scope="col">Content</th>
              </tr>
            </thead>
            <tbody>
              {r.entries.map((e) => (
                <tr key={e.sequence} className={e.duplicateOf === null ? undefined : "warn"}>
                  <td className="num">{e.sequence}</td>
                  <td className="nowrap">
                    <a href={hashscanTransactionUrl(e.consensusTimestamp)} target="_blank" rel="noreferrer">
                      {consensusTime(e.consensusTimestamp)}
                    </a>
                  </td>
                  <td>{e.message.t}</td>
                  <td className="num">{e.message.pd}</td>
                  <td className="small">
                    {describeLedgerMessage(e.message)}
                    <span className="muted"> · id {e.message.id}</span>
                    {e.duplicateOf !== null && (
                      <span className="muted"> · repeat of {e.duplicateOf}, not counted</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function periodDate(period: number): string {
  return new Date(period * 86_400_000).toISOString().slice(0, 10);
}
