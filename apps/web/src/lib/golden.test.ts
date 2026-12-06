import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AccountSchema,
  buildSnapshot,
  checkAccount,
  type CheckResult,
  DEFAULT_STAKING_CONFIG,
  nodeHealth,
  parseMirrorJson,
  periodDate,
  toWire,
  WF_V1_PARAMS,
} from "@restaker/core";
import Check from "../app/check/page.tsx";
import Onboarding from "../app/onboarding/page.tsx";
import Home from "../app/page.tsx";
import type { CheckResponse, NodesResponse, SnapshotMeta } from "./api.ts";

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

beforeAll(() => {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/mainnet/nodes") return Response.json(nodesBody);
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
 * engine did not produce.
 */
function numbers(html: string): string[] {
  const main = html.split("<main")[1]?.split("</main>")[0] ?? "";
  // Close each block-level element with a space, so text from adjacent cells does not run together.
  const blocks = `<main${main}`.replace(
    /<\/(td|th|dt|dd|p|li|h\d|caption|label|button|div|section|strong)>/g,
    " ",
  );
  return (text(blocks).match(/\d[\d,.]*%?/g) ?? []).map((t) => t.replace(/[.,]$/, ""));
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
