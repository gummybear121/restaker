"use client";

import { use, useEffect, useState } from "react";
import { type LedgerReplay, replayLedger } from "@restaker/core";
import {
  checkFeeBases,
  chooseTopic,
  fetchTopicMessages,
  hashscanTopicUrl,
  LEDGER_NETWORK,
} from "../../lib/ledger.ts";
import { type BasisState, LedgerReport } from "./report.tsx";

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
        This page reads that topic straight from the public {LEDGER_NETWORK} mirror node, in your browser,
        checks every message against the published schema, recomputes the books and rebuilds every fee&apos;s
        snapshot basis. Nothing here comes from Restaker&apos;s own servers.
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
        <form action="/ledger" method="get" className="inline-form">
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

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function Replay({ topicId }: { topicId: string }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [basis, setBasis] = useState<BasisState>({ state: "checking" });

  useEffect(() => {
    const abort = new AbortController();
    fetchTopicMessages(topicId, { signal: abort.signal }).then(
      (out) => {
        if (abort.signal.aborted) return;
        const replay = replayLedger(out.records);
        setLoad({
          state: "done",
          replay,
          pages: out.pages,
          truncated: out.truncated,
          readAt: new Date().toISOString(),
        });
        checkFeeBases(replay.entries).then(
          (checks) => {
            if (!abort.signal.aborted) setBasis({ state: "done", checks });
          },
          (e: unknown) => {
            if (abort.signal.aborted) return;
            setBasis({ state: "error", message: `The fee basis check could not run: ${errorText(e)}.` });
          },
        );
      },
      (e: unknown) => {
        if (abort.signal.aborted) return;
        setLoad({
          state: "error",
          message: `Could not read the topic from the mirror node: ${errorText(e)}.`,
        });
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
        Reading topic {topicLink} from the {LEDGER_NETWORK} mirror…
      </p>
    );
  if (load.state === "error")
    return (
      <p className="error" role="alert">
        {load.message}
      </p>
    );

  const r = load.replay;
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
      <LedgerReport replay={r} basis={basis} />
    </>
  );
}
