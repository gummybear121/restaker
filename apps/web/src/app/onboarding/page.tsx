import type { CheckResponse } from "../../lib/api.ts";
import { apiGet } from "../../lib/api.ts";
import { ACCOUNT_ID, apr, hbar, SEGMENT_TEXT } from "../../lib/format.ts";
import { SnapshotNote } from "../snapshot-note.tsx";
import { AccountForm } from "./account-form.tsx";
import { OnboardingFlow } from "./onboarding-flow.tsx";
import { Stepper } from "./stepper.tsx";

export const dynamic = "force-dynamic";
export const metadata = { title: "Get started · Restaker" };

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function Intro() {
  return (
    <>
      <h1>Get started</h1>
      <p className="lede">
        Three steps: check the account, read the disclosures and give consent, then change node in your own
        wallet. Restaker charges nothing today. Paid tier: not available yet.
      </p>
    </>
  );
}

export default async function Onboarding({ searchParams }: Props) {
  const raw = (await searchParams)["account"];
  const id = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";

  if (!ACCOUNT_ID.test(id)) {
    return (
      <main>
        <Intro />
        <Stepper current={0} />
        {id && (
          <p className="error" role="alert">
            Use the 0.0.x form, for example 0.0.1234.
          </p>
        )}
        <section className="panel check-panel" aria-label="Check an account">
          <AccountForm value={id} />
        </section>
      </main>
    );
  }

  const res = await apiGet<CheckResponse>(`/v1/mainnet/accounts/${id}/check`);
  if (!res.ok) {
    return (
      <main>
        <Intro />
        <Stepper current={0} />
        <p className="error" role="alert">
          {res.message}
        </p>
        <section className="panel check-panel" aria-label="Check an account">
          <AccountForm value={id} />
        </section>
      </main>
    );
  }

  const r = res.data.result;
  const seg = SEGMENT_TEXT[r.segment] ?? { title: r.segment, good: true };
  const losing = BigInt(r.lossPerYear) > 0n;
  const summary = (
    <>
      <div className={`result ${seg.good ? "good" : "bad"}`}>
        <strong>
          Account {r.accountId}: {seg.title}.
        </strong>
        {r.pendingRewardPhantom && (
          <p>The &quot;pending reward&quot; your wallet may show for this node will never be paid.</p>
        )}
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
        {r.verdict === "move" && (
          <>
            <dt>Switch-day cost</dt>
            <dd>
              {BigInt(r.switchCost) === 0n
                ? "Nothing: the current node pays nothing for the day of the move"
                : `${hbar(r.switchCost)} HBAR (the day of the move earns nothing)`}
            </dd>
            <dt>Break-even</dt>
            <dd>{r.breakevenDays === undefined ? "Never" : `${r.breakevenDays} day(s)`}</dd>
          </>
        )}
      </dl>
      <SnapshotNote snapshot={res.data.snapshot} />
    </>
  );

  if (r.verdict !== "move" || r.targets.length === 0) {
    const why =
      r.verdict === "move"
        ? "No single node has room for the whole stake under the 10% buffer. Splitting it across accounts would be needed, and only you can do that."
        : r.verdict === "no-gain"
          ? "There is nothing to move: this account is not losing reward to its node."
          : "The gap to the full rate is too small for a move to pay off under Restaker's rule (the day of the move earns nothing), so there is nothing to move.";
    return (
      <main>
        <Intro />
        <Stepper current={0} />
        {summary}
        <p>{why}</p>
        <section className="panel check-panel" aria-label="Check an account">
          <AccountForm value={id} />
        </section>
      </main>
    );
  }

  return (
    <main>
      <Intro />
      <OnboardingFlow accountId={r.accountId} check={r} snapshotHash={res.data.snapshot.sha256}>
        {summary}
        <p className="small">
          <a href="/onboarding">Start again with another account</a>
        </p>
      </OnboardingFlow>
    </main>
  );
}
