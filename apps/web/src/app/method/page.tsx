import {
  DEFAULT_FEE_TERMS,
  DEFAULT_STAKING_CONFIG,
  moveEconomics,
  moveVerdict,
  WF_V1_ALGO_VERSION,
  WF_V1_LIMITS,
  WF_V1_PARAMS,
} from "@restaker/core";
import { apr, hbar, percentBps } from "../../lib/format.ts";

export const metadata = { title: "Method · Restaker" };

const P = WF_V1_PARAMS;
const L = WF_V1_LIMITS;
const MAX_STAKE = DEFAULT_STAKING_CONFIG.maxStake;
const USABLE = (MAX_STAKE * (10_000n - P.bufferBps)) / 10_000n;

/** Mainnet on 2026-12-05 (period 20792): R = 4967 and the source rates in ADR-0012. */
const R = 4967n;
const EXAMPLES: { label: string; rate: bigint }[] = [
  { label: "A removed node (node 27)", rate: 0n },
  { label: "0.0.23, at 207% of its cap", rate: 2401n },
  { label: "0.0.8, at 113% of its cap", rate: 4412n },
  { label: "0.0.34, at 103% of its cap", rate: 4842n },
];
const VERDICT_TEXT: Record<string, string> = {
  move: "move",
  "below-min-gain": "stay: the gain over the horizon is too small",
  "below-hysteresis": "stay: the gap is under the hysteresis threshold",
  "no-gain": "stay: already at the full rate",
};
const ONE_MILLION_HBAR = 1_000_000n * 100_000_000n;

export default function Method() {
  return (
    <main>
      <h1>Method</h1>
      <p className="lede">
        How Restaker decides which node a stake should move to, and what the paid tier would charge. The rule
        is public, versioned and deterministic: the same snapshot gives the same answer for everyone. Every
        number on this page is computed by the same code that runs the checker.
      </p>

      <h2>Why rates differ between nodes</h2>
      <p>
        Each day the network sets one full rate <em>R</em>. A node pays its stakers <em>R</em> until its
        rewarded stake passes <code>max_stake</code> ({hbar(MAX_STAKE.toString())} HBAR). Above that every
        staker on the node shares a diluted rate, <code>R × max_stake ÷ stake</code>. A node that was removed
        from the network pays nothing, even though wallets may still show a pending reward for it. Rewards
        count whole HBAR, and the day you change node earns nothing at the old node&apos;s rate.
      </p>

      <h2>The allocation rule ({WF_V1_ALGO_VERSION})</h2>
      <ol>
        <li>
          <strong>Eligible target nodes.</strong> Live in today&apos;s snapshot; not created, updated or
          deleted in the last {L.historyPeriods} days; no day-over-day swing in rewarded stake above{" "}
          {percentBps(L.swingBps)} of <code>max_stake</code> in that window; and still under{" "}
          <code>max_stake × (1 − β)</code> after the move.
        </li>
        <li>
          <strong>Room.</strong>{" "}
          <code>room = max(0, max_stake × (1 − β) − rewarded stake − already assigned)</code>, with β ={" "}
          {percentBps(P.bufferBps)}. A node can take at most {hbar(USABLE.toString())} HBAR.
        </li>
        <li>
          <strong>Who moves.</strong> Stake on a removed node, or on a node paying less than <em>R</em>, moves
          only if the gap clears both tests:
          <ul>
            <li>
              hysteresis: <code>R − rate_old ≥ δ</code>, with δ = {percentBps(P.hysteresisBps)} of <em>R</em>;
            </li>
            <li>
              minimum gain: <code>(R − rate_old) × H ≥ {P.minGainMultiple.toString()} × rate_old</code>, with
              H = {P.horizonDays.toString()} days. The gain over H days must be at least{" "}
              {P.minGainMultiple.toString()} times the day the move forfeits.
            </li>
          </ul>
        </li>
        <li>
          <strong>Where to.</strong> Largest stake first, each to the eligible node with the lowest fill that
          has room for the whole stake. Stakes are never split. After each assignment the source node&apos;s
          rate is recomputed, because stake leaving a crowded node raises what the rest earn there.
        </li>
        <li>
          <strong>Limits.</strong> One move per account per {L.minPeriodsBetweenMoves} days; at most{" "}
          {percentBps(L.maxCapacityShareBps)} of a node&apos;s room filled in one day; no move offered after
          23:45 UTC, so a move cannot slip into the next day and forfeit a second one.
        </li>
      </ol>
      <p>
        You see the recommended node and every other eligible node, and you can pick any of them. Restaker
        never moves anything: you sign every change in your own wallet.
      </p>

      <h3>The rule on real rates</h3>
      <p className="muted small">
        Mainnet, 2026-12-05: <em>R</em> = {R.toString()} tinybar per HBAR per day ({apr(R.toString())} a
        year). Gain and cost for 1,000,000 HBAR.
      </p>
      <div className="table-wrap">
        <table>
          <caption className="visually-hidden">
            What the rule says for 1,000,000 HBAR staked to each example node
          </caption>
          <thead>
            <tr>
              <th scope="col">Staked to</th>
              <th scope="col" className="num">
                Rate (APR)
              </th>
              <th scope="col" className="num">
                Gain per day
              </th>
              <th scope="col" className="num">
                Switch-day cost
              </th>
              <th scope="col" className="num">
                Break-even
              </th>
              <th scope="col">Rule says</th>
            </tr>
          </thead>
          <tbody>
            {EXAMPLES.map((e) => {
              const econ = moveEconomics(ONE_MILLION_HBAR, e.rate, R);
              return (
                <tr key={e.label}>
                  <td>{e.label}</td>
                  <td className="num">
                    {e.rate.toString()} ({apr(e.rate.toString())})
                  </td>
                  <td className="num">{hbar(econ.dailyGain.toString())} HBAR</td>
                  <td className="num">{hbar(econ.forfeit.toString())} HBAR</td>
                  <td className="num">
                    {econ.breakevenDays === undefined ? "never" : `${econ.breakevenDays.toString()} day(s)`}
                  </td>
                  <td>{VERDICT_TEXT[moveVerdict(R, e.rate)]}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        The forfeited day is {P.forfeitDays.toString()} day, read from the network&apos;s code; a live test on
        mainnet (V8) confirms it. Whether H = {P.horizonDays.toString()} is too strict for nodes just over
        their cap is an open decision (ADR-0012). Any change ships as a new published rule version.
      </p>

      <h2>The paid tier (not live)</h2>
      <p>
        <strong>Restaker charges nothing today.</strong> The checker, the move button and alerts are free. A
        paid tier waits for legal opinions; if it launches, it works like this:
      </p>
      <ul>
        <li>
          The fee is {percentBps(DEFAULT_FEE_TERMS.feeBps)} of the <em>extra</em> reward only, for{" "}
          {DEFAULT_FEE_TERMS.horizonDays} days after the move.
        </li>
        <li>
          Extra reward = Σ over rewarded days of <code>whole HBAR staked × (rate_new − rate_old)</code>, using
          the rates each node actually published that day, from Restaker&apos;s own archived snapshots. For a
          removed node, rate_old is 0. The first month subtracts the day the move forfeited.
        </li>
        <li>
          If the gap closes, for example because a large staker leaves the old node, the extra reward and the
          fee fall to 0 by themselves. The fee is never negative and rounds down in your favour.
        </li>
        <li>
          It is collected monthly through a capped HBAR allowance you approve once and can revoke at any time;
          never more than assessed, and at most one pull per 30 days. Every assessment and collection is
          published on Hedera.
        </li>
      </ul>

      <p className="muted small">
        This is general information about how Restaker works. It is not investment advice. Staking rates are
        set by the Hedera protocol and can fall.
      </p>
    </main>
  );
}
