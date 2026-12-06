import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AccountSchema,
  allocateWfV1,
  buildDecisionFacts,
  buildSnapshot,
  checkAccount,
  type CheckResult,
  type DecisionFacts,
  DEFAULT_STAKING_CONFIG,
  NOT_ADVICE,
  nodeHealth,
  parseMirrorJson,
  periodDate,
  templateExplanation,
  toWire,
  WF_V1_ALGO_VERSION,
  WF_V1_PARAMS,
} from "@restaker/core";
import Check from "../app/check/page.tsx";
import { MoveStep } from "../app/onboarding/move-step.tsx";
import Onboarding from "../app/onboarding/page.tsx";
import Home from "../app/page.tsx";

// The pages render here without Next's app router; Connect Wallet only needs a router to navigate on click.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
import {
  apiGet,
  type CheckResponse,
  type NodesResponse,
  type SegmentsResponse,
  type SnapshotMeta,
} from "./api.ts";

/**
 * Golden UI numbers (build plan Phase 3 test plan): every number the checker and the node-health page
 * show equals the engine's output for the same stored snapshot. The snapshot is the real archived
 * mainnet period 20792 (packages/core/test/fixtures). The API responses are built exactly as
 * apps/api/src/checker.ts builds them (engine → toWire → JSON); only `fetch` under `apiGet` is stubbed.
 * Expected strings are formatted here, independently of lib/format.ts, from the engine's bigints.
 */

const DIR = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const read = (f: string) => readFileSync(join(DIR, f), "utf8");
const nodePageFiles = readdirSync(DIR)
  .filter((f) => /^network-nodes-\d+\.json$/.test(f))
  .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
const manifest = JSON.parse(read("manifest.json")) as { files: { file: string; fetched_at: string }[] };

const snapshot = buildSnapshot(read("network-stake.json"), nodePageFiles.map(read));
const health = nodeHealth(snapshot);
const account = (id: string) => AccountSchema.parse(parseMirrorJson(read(`account-${id}.json`)));

const fetchedAt = manifest.files.find((f) => f.file === "network-stake.json")?.fetched_at ?? "";
const meta: SnapshotMeta = {
  network: "mainnet",
  period: snapshot.period,
  date: periodDate(snapshot.period),
  // Not displayed. Content address over the archived files, like snapshotDigest in @restaker/hedera.
  sha256: createHash("sha256")
    .update(["network-stake.json", ...nodePageFiles].map((f) => `${f}:${sha(read(f))}\n`).join(""))
    .digest("hex"),
  fetchedAt: new Date(fetchedAt).toISOString(),
  current: true,
};
function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// --- the API, as JSON over HTTP --------------------------------------------------------------------
const nodesBody: NodesResponse = { snapshot: meta, ...toWire(health) };
const checks = new Map<string, CheckResult>(
  ["0.0.10223690", "0.0.10928850", "0.0.800"].map((id) => [id, checkAccount(account(id), snapshot)]),
);

/**
 * GET /v1/mainnet/segments is served only when the API has a database: by default it answers 404, as the
 * local API does. A test sets this to answer with a crawl.
 */
let segmentsBody: SegmentsResponse | undefined;

beforeAll(() => {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/mainnet/nodes") return Response.json(nodesBody);
    if (path === "/v1/mainnet/segments")
      return segmentsBody === undefined
        ? Response.json(
            { error: "not_found", message: "no account crawl has been stored yet" },
            { status: 404 },
          )
        : Response.json(segmentsBody);
    const id = /^\/v1\/mainnet\/accounts\/([^/]+)\/check$/.exec(path)?.[1];
    const result = id === undefined ? undefined : checks.get(id);
    if (result === undefined) return Response.json({ error: "not_found" }, { status: 404 });
    const body: CheckResponse = { snapshot: meta, result: toWire(result) };
    return Response.json(body);
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

// --- independent formatting of engine values ---------------------------------------------------------
const TINYBAR = 100_000_000n;
const grouped = (n: bigint) => n.toLocaleString("en-US");
const hbarText = (tinybar: bigint) => grouped(tinybar / TINYBAR);
const bpsText = (bps: bigint) => `${bps / 100n}.${String(bps % 100n).padStart(2, "0")}%`;
const aprText = (rate: bigint) => bpsText((rate * 365n * 10_000n) / TINYBAR);

// --- reading the rendered HTML -----------------------------------------------------------------------
function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Body rows of the n-th table, each as its cells' text. */
function tableRows(html: string, n = 0): string[][] {
  const table = html.split("<table")[n + 1]?.split("</table>")[0] ?? "";
  const body = table.split("<tbody>")[1]?.split("</tbody>")[0] ?? "";
  return body
    .split("</tr>")
    .filter((r) => r.includes("<td"))
    .map((r) =>
      r
        .split("</td>")
        .filter((c) => c.includes("<td"))
        .map((c) => text(c.slice(c.indexOf("<td")))),
    );
}

function tableCount(html: string): number {
  return html.split("<table").length - 1;
}

/** dt → dd pairs of every description list on the page. */
function definitions(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/gs))
    out.set(text(m[1] ?? ""), text(m[2] ?? ""));
  return out;
}

/**
 * Every number-like token in the page's <main>. Each must be an engine value (or copied from the
 * snapshot, like node descriptions) or one of the page's fixed figures; anything else is a number the
 * engine did not produce. The snapshot hash and the algo version ("wf-v1"), which the explanation's
 * disclaimer prints, are identifiers, not numbers: they are cut out before the scan.
 */
function numbers(html: string): string[] {
  const main = html.split("<main")[1]?.split("</main>")[0] ?? "";
  return numberTokens(`<main${main}`);
}

function numberTokens(fragment: string): string[] {
  // Close each block-level element with a space, so text from adjacent cells does not run together.
  const blocks = fragment.replace(/<\/(td|th|dt|dd|p|li|h\d|caption|label|button|div|section|strong)>/g, " ");
  const shown = text(blocks).split(meta.sha256).join(" ").split(WF_V1_ALGO_VERSION).join(" ");
  return (shown.match(/\d[\d,.]*%?/g) ?? []).map((t) => t.replace(/[.,]$/, ""));
}

/** The "Why this node" section, or undefined when the page has none. */
function whySection(html: string): string | undefined {
  const start = html.indexOf('<section class="why"');
  if (start < 0) return undefined;
  const end = html.indexOf("</section>", start);
  return end < 0 ? undefined : html.slice(start, end + "</section>".length);
}

async function render(page: Promise<ReactElement>): Promise<string> {
  return renderToString(await page);
}
const checkPage = (account: string) => render(Check({ searchParams: Promise.resolve({ account }) }));

/**
 * Figures written into the pages' copy: the 450M HBAR max_stake and the 10% buffer β. They are checked
 * against the engine's configuration here, so a config change fails this test until the copy follows.
 */
const FIXED_COPY = ["450", "10%"];
it("the figures in the page copy match the engine configuration", () => {
  expect(DEFAULT_STAKING_CONFIG.maxStake).toBe(450_000_000n * TINYBAR);
  expect(WF_V1_PARAMS.bufferBps).toBe(1_000n);
});

/** Snapshot note: period, date and the fetch time the API reported. */
const snapshotNoteText = `Mainnet staking period ${meta.period} (${meta.date}), read from the public mirror node at ${meta.fetchedAt.slice(11, 16)} UTC.`;

describe("golden UI numbers: node health on / (mainnet period 20792)", () => {
  const FLAG: Record<string, string> = { "over-cap": "over cap", "near-cap": "near cap" };

  it("shows R and its APR as the engine computes them", async () => {
    const html = await render(Home());
    expect(health.networkRate).toBe(4967n); // the archived period's R (packages/core golden tests)
    expect(text(html)).toContain(
      `Full rate this period: ${health.networkRate} tinybar per HBAR per day (${aprText(health.networkRate)} a year).`,
    );
    expect(aprText(health.networkRate)).toBe("1.81%");
    expect(text(html)).toContain(snapshotNoteText);
  });

  it("has one row per live node, in engine order, and every cell equals the engine value", async () => {
    const html = await render(Home());
    const rows = tableRows(html);
    expect(rows).toHaveLength(health.rows.length);
    expect(health.rows.length).toBeGreaterThan(25); // both mirror pages are in the snapshot
    rows.forEach((cells, i) => {
      const r = health.rows[i];
      if (!r) throw new Error(`no engine row ${i}`);
      expect(cells).toEqual([
        r.description ? `${r.nodeId} ${r.description}` : `${r.nodeId}`,
        r.accountId,
        `${r.rate} (${aprText(r.rate)})`,
        hbarText(r.stakeRewarded),
        bpsText(r.fillBps),
        hbarText(r.room),
        r.flags.map((f) => FLAG[f] ?? f).join(", "),
      ]);
    });
    // The archive has nodes over their cap; the page must mark exactly those rows.
    const over = health.rows.filter((r) => r.flags.includes("over-cap")).length;
    expect(over).toBeGreaterThan(0);
    expect(html.match(/<tr class="warn">/g)?.length ?? 0).toBe(over);
  });

  it("shows no number the engine did not produce", async () => {
    const html = await render(Home());
    const allowed = new Set<string>([
      ...FIXED_COPY,
      String(meta.period),
      ...meta.date.split("-"),
      meta.fetchedAt.slice(11, 13),
      meta.fetchedAt.slice(14, 16),
      String(health.networkRate),
      aprText(health.networkRate),
      // The bento's two counts, recomputed from the engine rows (see the bento test below).
      String(withRoom),
      String(health.rows.length),
    ]);
    for (const r of health.rows) {
      for (const v of [String(r.nodeId), r.accountId, String(r.rate), aprText(r.rate)]) allowed.add(v);
      for (const v of [hbarText(r.stakeRewarded), bpsText(r.fillBps), hbarText(r.room)]) allowed.add(v);
      for (const v of (r.description ?? "").match(/\d[\d,.]*%?/g) ?? []) allowed.add(v.replace(/[.,]$/, ""));
    }
    const shown = numbers(html);
    expect(shown.length).toBeGreaterThan(health.rows.length * 5); // the scan does see the table
    expect(shown.filter((n) => !allowed.has(n))).toEqual([]);
  });
});

/** The bento's readings, computed here from the engine's bigints, independently of lib/bento.ts. */
const withRoom = health.rows.filter((r) => r.room > 0n).length;
const mostRoom = [...health.rows]
  .filter((r) => r.room > 0n)
  .sort((a, b) => (a.room === b.room ? a.nodeId - b.nodeId : a.room > b.room ? -1 : 1))[0];
const fullestOver = [...health.rows]
  .filter((r) => r.flags.includes("over-cap"))
  .sort((a, b) => (a.fillBps === b.fillBps ? a.nodeId - b.nodeId : a.fillBps > b.fillBps ? -1 : 1))[0];

describe("golden UI numbers: the home bento (mainnet period 20792)", () => {
  it("shows the full rate, the nodes with room, the node with most room and the fullest over-cap node", async () => {
    const html = await render(Home());
    const shown = text(html);
    if (!mostRoom || !fullestOver)
      throw new Error("the archive has nodes with room and nodes over their cap");
    expect(shown).toContain(`Full rate${aprText(health.networkRate)}`);
    expect(shown).toContain(`Nodes with room${withRoom} of ${health.rows.length}`);
    expect(withRoom).toBe(
      health.rows.filter((r) => !r.flags.includes("over-cap") && !r.flags.includes("near-cap")).length,
    );
    expect(shown).toContain(
      `Node ${mostRoom.nodeId}Most room right now${mostRoom.accountId} · ${hbarText(mostRoom.room)} HBAR of room · ${bpsText(mostRoom.fillBps)} full`,
    );
    expect(shown).toContain(
      `Node ${fullestOver.nodeId} is over its cap (${bpsText(fullestOver.fillBps)} full) and pays ${aprText(fullestOver.rate)}. Nodes with room pay the full ${aprText(health.networkRate)}.`,
    );
    // The ledger card shows the message types only: there is no topic yet, so no rows, IDs or times.
    expect(shown).toContain("Publishing starts when the agent account goes live.");
    // Without a crawl (the segments endpoint answers 404) there is no crawl reading.
    expect(shown).not.toContain("Earning nothing");
    expect(shown).not.toContain("crawl of");
  });

  it("with an account crawl, shows its removed-node stake and counts exactly as the API sent them", async () => {
    // The crawl of 2026-12-06 (accounts of at least 10,000 HBAR), as the coordinator reported it.
    const removedStake = 338_918_424n * TINYBAR;
    const overCapStake = 2_325_499_581n * TINYBAR;
    // The crawl's stored losses for that scan (lossPerYearTinybar, 9e6772b).
    const removedLoss = 614_936_023_236_060n;
    const overCapLoss = 993_344_861_880_375n;
    segmentsBody = {
      scanId: "1764987200",
      period: 20793,
      scannedAt: "2026-12-06T02:13:20.000Z",
      segments: [
        {
          segment: "removed",
          accounts: 2962,
          stakeTinybar: removedStake.toString(),
          lossPerYearTinybar: removedLoss.toString(),
        },
        {
          segment: "over-cap",
          accounts: 5497,
          stakeTinybar: overCapStake.toString(),
          lossPerYearTinybar: overCapLoss.toString(),
        },
      ],
      totals: {
        accounts: 2962 + 5497,
        stakeTinybar: (removedStake + overCapStake).toString(),
        lossPerYearTinybar: (removedLoss + overCapLoss).toString(),
      },
    };
    try {
      const html = await render(Home());
      const shown = text(html);
      expect(shown).toContain(`Earning nothing${hbarText(removedStake)} HBAR`);
      expect(hbarText(removedStake)).toBe("338,918,424");
      expect(shown).toContain(
        `2,962 accounts are staked to removed nodes and 5,497 to nodes over their cap. Together they miss ${hbarText(removedLoss + overCapLoss)} HBAR of rewards a year. Accounts ≥ 10,000 HBAR, crawl of 2026-12-06.`,
      );
      expect(hbarText(removedLoss + overCapLoss)).toBe("16,082,808");
      expect(shown).not.toContain(`Nodes with room${withRoom} of`);

      const allowed = new Set<string>([
        ...FIXED_COPY,
        "10,000", // the crawl's minimum balance, named in the label
        String(meta.period),
        ...meta.date.split("-"),
        meta.fetchedAt.slice(11, 13),
        meta.fetchedAt.slice(14, 16),
        String(health.networkRate),
        aprText(health.networkRate),
        hbarText(removedStake),
        hbarText(removedLoss + overCapLoss),
        grouped(2962n),
        grouped(5497n),
        ..."2026-12-06".split("-"),
      ]);
      for (const r of health.rows) {
        for (const v of [String(r.nodeId), r.accountId, String(r.rate), aprText(r.rate)]) allowed.add(v);
        for (const v of [hbarText(r.stakeRewarded), bpsText(r.fillBps), hbarText(r.room)]) allowed.add(v);
        for (const v of (r.description ?? "").match(/\d[\d,.]*%?/g) ?? [])
          allowed.add(v.replace(/[.,]$/, ""));
      }
      expect(numbers(html).filter((n) => !allowed.has(n))).toEqual([]);
    } finally {
      segmentsBody = undefined;
    }
  });
});

describe("golden UI numbers: the checker on /check (real mainnet accounts, period 20792)", () => {
  function expectedDefinitions(r: CheckResult): [string, string][] {
    const staked =
      r.stakedNodeId === null
        ? "No node"
        : `Node ${r.stakedNodeId}${r.nodeAccountId ? ` (account ${r.nodeAccountId})` : " (removed from the network)"}`;
    const rows: [string, string][] = [
      ["Staked to", staked],
      ["Stake", `${grouped(r.stakeHbar)} HBAR`],
      [
        "Rate now",
        `${r.currentRate} tinybar per HBAR per day (${aprText(r.currentRate)} a year), against the full ${r.networkRate} (${aprText(r.networkRate)})`,
      ],
      [
        "Missed reward",
        r.lossPerYear > 0n
          ? `${hbarText(r.lossPerDay)} HBAR a day, ${hbarText(r.lossPerYear)} HBAR a year`
          : "None",
      ],
    ];
    if (r.unpaidDays !== undefined) rows.push(["Days since rewards were last paid", String(r.unpaidDays)]);
    if (r.verdict === "move") {
      rows.push([
        "Switch-day cost",
        r.switchCost === 0n
          ? "Nothing: the current node pays nothing for the day of the move"
          : `${hbarText(r.switchCost)} HBAR (the day of the move earns nothing)`,
      ]);
      rows.push(["Break-even", r.breakevenDays === undefined ? "Never" : `${r.breakevenDays} day(s)`]);
    }
    return rows;
  }

  function engine(id: string): CheckResult {
    const r = checks.get(id);
    if (!r) throw new Error(`no engine result for ${id}`);
    return r;
  }

  it("0.0.10223690 on removed node 27: every figure and every target row equals the engine", async () => {
    const r = engine("0.0.10223690");
    const html = await checkPage(r.accountId);
    // Anchors from the engine's own golden test, so a shared mistake in both formatters still fails.
    expect(r.stakeHbar).toBe(1_074_882n);
    expect(hbarText(r.lossPerYear)).toBe("19,487");

    expect([...definitions(html)]).toEqual(expectedDefinitions(r));
    expect(text(html)).toContain("Staked to a node that no longer exists: earning nothing.");
    expect(text(html)).toContain(
      'The "pending reward" your wallet may show for this node will never be paid.',
    );

    const rows = tableRows(html);
    const shown = r.targets.slice(0, 10);
    expect(shown.length).toBeGreaterThan(0);
    expect(rows).toEqual(
      shown.map((t) => [
        t.description ? `${t.nodeId} ${t.description}` : `${t.nodeId}`,
        t.accountId,
        bpsText(t.fillBps),
        hbarText(t.room),
      ]),
    );
    expect(text(html)).toContain(snapshotNoteText);
  });

  it("0.0.10928850 over its cap on 0.0.23: diluted rate, and no node has room (split needed)", async () => {
    const r = engine("0.0.10928850");
    const html = await checkPage(r.accountId);
    expect(r.currentRate).toBe(2401n);
    expect([...definitions(html)]).toEqual(expectedDefinitions(r));
    expect(r.targets).toEqual([]);
    expect(tableCount(html)).toBe(0);
    expect(text(html)).toContain("No single node has room for the whole stake under the 10% buffer.");
  });

  it("0.0.800 is not staked to a node: no loss, no move", async () => {
    const r = engine("0.0.800");
    const html = await checkPage(r.accountId);
    expect([...definitions(html)]).toEqual(expectedDefinitions(r));
    expect(text(html)).toContain("Not staked to a node.");
    expect(text(html)).not.toContain("Moving");
  });

  it("shows no number the engine did not produce", async () => {
    for (const id of checks.keys()) {
      const r = engine(id);
      const html = await checkPage(id);
      const allowed = new Set<string>([
        ...FIXED_COPY,
        "0.0002", // the network fee in dollars, fixed copy
        String(meta.period),
        ...meta.date.split("-"),
        meta.fetchedAt.slice(11, 13),
        meta.fetchedAt.slice(14, 16),
        r.accountId,
        grouped(r.stakeHbar),
        String(r.currentRate),
        aprText(r.currentRate),
        String(r.networkRate),
        aprText(r.networkRate),
        hbarText(r.lossPerDay),
        hbarText(r.lossPerYear),
        hbarText(r.switchCost),
        String(r.breakevenDays ?? ""),
        String(r.unpaidDays ?? ""),
        ...(r.stakedNodeId === null ? [] : [String(r.stakedNodeId)]),
        ...(r.nodeAccountId ? [r.nodeAccountId] : []),
      ]);
      for (const t of r.targets.slice(0, 10)) {
        for (const v of [String(t.nodeId), t.accountId, bpsText(t.fillBps), hbarText(t.room)]) allowed.add(v);
        for (const v of (t.description ?? "").match(/\d[\d,.]*%?/g) ?? [])
          allowed.add(v.replace(/[.,]$/, ""));
      }
      expect({ id, stray: numbers(html).filter((n) => !allowed.has(n)) }).toEqual({ id, stray: [] });
    }
  });
});

describe("golden UI numbers: step 1 of /onboarding", () => {
  it("repeats the checker's figures for the same account", async () => {
    const r = checks.get("0.0.10223690");
    if (!r) throw new Error("no engine result");
    const html = await render(Onboarding({ searchParams: Promise.resolve({ account: r.accountId }) }));
    const d = definitions(html);
    expect(d.get("Stake")).toBe(`${grouped(r.stakeHbar)} HBAR`);
    expect(d.get("Missed reward")).toBe(
      `${hbarText(r.lossPerDay)} HBAR a day, ${hbarText(r.lossPerYear)} HBAR a year`,
    );
    expect(d.get("Rate now")).toBe(
      `${r.currentRate} tinybar per HBAR per day (${aprText(r.currentRate)} a year), against the full ${r.networkRate} (${aprText(r.networkRate)})`,
    );
    expect(text(html)).toContain(snapshotNoteText);
  });
});

describe('golden UI numbers: "Why this node" (template explanation of the rule\'s pick)', () => {
  const ID = /\b\d+\.\d+\.\d+\b/g;

  /**
   * The engine's own decision for the account: its check plus the wf-v1 allocator's proposal, with the
   * API's snapshot hash. The web builds its facts from the check's wire form instead (lib/explain.ts);
   * the rendered text must equal the template for these facts.
   */
  function engineFacts(id: string): DecisionFacts {
    const a = account(id);
    const check = checks.get(id);
    if (!check) throw new Error(`no engine result for ${id}`);
    const alloc = allocateWfV1({
      snapshot,
      snapshotHash: meta.sha256,
      clients: [
        {
          clientId: a.account,
          accountId: a.account,
          stakedNodeId: a.staked_node_id,
          stake: a.balance.balance,
          declineReward: a.decline_reward,
        },
      ],
    });
    const proposal = alloc.proposals[0];
    if (!proposal) throw new Error(`the allocator made no proposal for ${id}`);
    return buildDecisionFacts({ check, proposal, snapshotHash: meta.sha256, checkerPick: true });
  }

  /** The facts' number tokens: display strings and node IDs, not account IDs, the date or the hash. */
  function factNumbers(f: DecisionFacts): Set<string> {
    const out = new Set<string>();
    const walk = (v: unknown): void => {
      if (typeof v === "number") out.add(String(v));
      else if (typeof v === "string") {
        if ([f.snapshotHash, f.date, f.algoVersion].includes(v) || /^\d+\.\d+\.\d+$/.test(v)) return;
        for (const t of v.match(/\d[\d,.]*%?/g) ?? []) out.add(t);
      } else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(f);
    return out;
  }

  /** Number tokens of rendered explanation text, without account IDs and the snapshot date. */
  function explanationNumbers(fragment: string): string[] {
    const cut = fragment.replace(ID, " ").split(meta.date).join(" ");
    return numberTokens(cut);
  }

  /** Every figure in the facts, formatted here independently from the engine's bigints. */
  function expectFactsMatchEngine(f: DecisionFacts, r: CheckResult): void {
    const pick = r.targets[0];
    if (!pick) throw new Error("no target");
    expect(f).toMatchObject({
      algoVersion: WF_V1_ALGO_VERSION,
      snapshotHash: meta.sha256,
      date: meta.date,
      accountId: r.accountId,
      segment: r.segment,
      verdict: "move",
      outcome: "proposed",
      stakeHbar: grouped(r.stakeHbar),
      networkApr: aprText(r.networkRate),
      currentApr: aprText(r.currentRate),
      currentNodeId: r.stakedNodeId,
      currentNodeAccountId: r.nodeAccountId ?? null,
      lossPerDayHbar: hbarText(r.lossPerDay),
      lossPerYearHbar: hbarText(r.lossPerYear),
      switchCostHbar: hbarText(r.switchCost),
      breakevenDays: r.breakevenDays === undefined ? null : grouped(r.breakevenDays),
      eligibleTargets: String(r.targets.length),
      move: {
        fromNodeId: r.stakedNodeId,
        fromNodeRemoved: r.segment === "removed",
        // The rule's pick on the page is the first target; the allocator picked the same node.
        toNodeId: pick.nodeId,
        toNodeAccountId: pick.accountId,
        stakeHbar: grouped(r.stakeHbar),
        oldApr: aprText(r.currentRate),
        newApr: aprText(r.networkRate),
        dailyGainHbar: hbarText(r.lossPerDay),
        yearlyGainHbar: hbarText(r.lossPerDay * 365n),
        forfeitHbar: hbarText(r.switchCost),
        breakevenDays: r.breakevenDays === undefined ? null : grouped(r.breakevenDays),
      },
    });
  }

  /** The section shows the template for `facts`, and every number in it is one of the facts. */
  function expectSectionExplains(section: string | undefined, f: DecisionFacts): void {
    if (section === undefined) throw new Error('no "Why this node" section');
    const t = templateExplanation(f);
    const blocks = [...section.matchAll(/<(h2|p|li)\b[^>]*>(.*?)<\/\1>/gs)].map((m) => text(m[2] ?? ""));
    expect(blocks).toEqual(["Why this node", t.explanation.summary, ...t.explanation.steps, t.disclaimer]);
    expect(text(section)).toContain(NOT_ADVICE);
    expect(t.disclaimer.startsWith(NOT_ADVICE)).toBe(true);

    const allowed = factNumbers(f);
    const shown = explanationNumbers(section);
    expect(shown.length).toBeGreaterThan(4); // the scan does see the text
    expect(shown.filter((n) => !allowed.has(n))).toEqual([]);
    // numbersUsed lists exactly the numbers the summary and steps write (percent signs aside).
    const written = explanationNumbers(
      [t.explanation.summary, ...t.explanation.steps].map((l) => `<p>${l}</p>`).join(""),
    ).map((n) => n.replace(/%$/, ""));
    expect([...new Set(written)]).toEqual(t.explanation.numbersUsed);
  }

  it("0.0.10223690 on /check: node 49 (0.0.52), every number from the facts, facts equal the engine", async () => {
    const r = checks.get("0.0.10223690");
    if (!r) throw new Error("no engine result");
    const f = engineFacts(r.accountId);
    expectFactsMatchEngine(f, r);
    // Anchors from the engine's own golden test.
    expect(f.move).toMatchObject({ toNodeId: 49, toNodeAccountId: "0.0.52", dailyGainHbar: "53" });
    expect(f).toMatchObject({ stakeHbar: "1,074,882", lossPerYearHbar: "19,487", currentApr: "0.00%" });

    const html = await checkPage(r.accountId);
    const section = whySection(html);
    expectSectionExplains(section, f);
    expect(text(section ?? "")).toContain("The rule's pick: 1,074,882 HBAR from node 27 to node 49 (0.0.52)");
    expect(text(section ?? "")).toContain(`snapshot ${meta.sha256}`);
  });

  it("no section when no node has room (0.0.10928850) or there is no move (0.0.800)", async () => {
    for (const id of ["0.0.10928850", "0.0.800"]) {
      const html = await checkPage(id);
      expect(whySection(html), id).toBeUndefined();
      expect(text(html)).not.toContain("Why this node");
      expect(text(html)).not.toContain(NOT_ADVICE);
    }
  });

  /** Step 3 of /onboarding, as the flow renders it once consent is recorded. */
  async function moveStep(id: string, residence: string): Promise<string> {
    const res = await apiGet<CheckResponse>(`/v1/mainnet/accounts/${id}/check`);
    if (!res.ok) throw new Error(res.message);
    return renderToString(
      createElement(MoveStep, {
        accountId: id,
        check: res.data.result,
        snapshotHash: res.data.snapshot.sha256,
        ledger: "no",
        residence,
      }),
    );
  }

  it("onboarding step 3 explains the rule's pick, the same as /check", async () => {
    const r = checks.get("0.0.10223690");
    if (!r) throw new Error("no engine result");
    const html = await moveStep(r.accountId, "GB");
    expect(text(html)).toContain("(the rule's pick)");
    expectSectionExplains(whySection(html), engineFacts(r.accountId));
    expect(whySection(html)).toBe(whySection(await checkPage(r.accountId)));
  });

  it("onboarding step 3 shows no explanation where recommendations are refused (Nigeria)", async () => {
    const id = "0.0.10223690";
    const t = templateExplanation(engineFacts(id));
    for (const residence of ["NG", ""]) {
      const html = await moveStep(id, residence);
      expect(whySection(html), residence).toBeUndefined();
      const shown = text(html);
      expect(shown).not.toContain("Why this node");
      expect(shown).not.toContain(t.explanation.summary);
      for (const step of t.explanation.steps) expect(shown).not.toContain(step);
      expect(shown).not.toContain(NOT_ADVICE);
      expect(shown).not.toContain(meta.sha256);
      expect(shown).not.toContain("the rule's pick");
    }
    expect(text(await moveStep(id, "NG"))).toContain(
      "Personalised recommendations are not offered to residents of Nigeria",
    );
  });
});
