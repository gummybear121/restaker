/**
 * V13 (b): a controlled request-rate ramp against one mirror source, to find where it starts
 * answering 429. Open loop: request i of a step is sent at stepStart + i / rps, so the offered
 * rate does not depend on latency. At the first 429 the ramp stops sending new requests, waits
 * out Retry-After, and reports the rate it was at. Never exceeds the last step's rate.
 */
import type { MirrorSource } from "@restaker/hedera";

export interface RampOptions {
  source: MirrorSource;
  /**
   * Path to request, e.g. /api/v1/network/stake. `{i}` is replaced by a counter (from `firstIndex`) so
   * every request has its own URL and cannot be answered from the CDN cache.
   */
  path: string;
  firstIndex?: number;
  /** Offered rates in requests per second, ascending. */
  steps: readonly number[];
  stepSeconds: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface RampSample {
  step: number;
  rps: number;
  sentAtMs: number;
  status: number;
  latencyMs: number;
  retryAfter: string | null;
  rateLimitHeaders: Record<string, string>;
}

export interface RampStepSummary {
  rps: number;
  sent: number;
  statuses: Record<string, number>;
  p50Ms: number;
  p95Ms: number;
  /** Achieved send rate (requests / elapsed seconds of the step). */
  achievedRps: number;
}

export interface RampResult {
  source: string;
  url: string;
  startedAt: string;
  finishedAt: string;
  steps: RampStepSummary[];
  first429: { rps: number; afterMs: number; retryAfter: string | null } | null;
  samples: RampSample[];
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i] ?? 0;
}

export function summarizeStep(
  rps: number,
  samples: readonly RampSample[],
  elapsedMs: number,
): RampStepSummary {
  const statuses: Record<string, number> = {};
  for (const s of samples) statuses[String(s.status)] = (statuses[String(s.status)] ?? 0) + 1;
  const lat = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
  return {
    rps,
    sent: samples.length,
    statuses,
    p50Ms: percentile(lat, 50),
    p95Ms: percentile(lat, 95),
    achievedRps: elapsedMs > 0 ? Number(((samples.length * 1000) / elapsedMs).toFixed(1)) : 0,
  };
}

/** Retry-After as milliseconds (seconds or an HTTP date); 1 s when absent or unreadable. */
export function retryAfterMs(value: string | null, nowMs: number): number {
  if (!value) return 1_000;
  const s = Number(value);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? 1_000 : Math.max(0, at - nowMs);
}

export async function runRamp(o: RampOptions): Promise<RampResult> {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? sleepMs;
  const url = `${o.source.baseUrl.replace(/\/$/, "")}${o.path}`;
  let index = o.firstIndex ?? 0;
  const startedAt = new Date(now()).toISOString();
  const t0 = now();
  const samples: RampSample[] = [];
  const steps: RampStepSummary[] = [];
  let first429: RampResult["first429"] = null;

  for (const [step, rps] of o.steps.entries()) {
    const stepStart = now();
    const count = Math.floor(rps * o.stepSeconds);
    const inflight: Promise<void>[] = [];
    const stepSamples: RampSample[] = [];
    for (let i = 0; i < count && !first429; i++) {
      const due = stepStart + (i * 1000) / rps;
      const wait = due - now();
      if (wait > 0) await sleep(wait);
      if (first429) break;
      const sentAt = now();
      const requestUrl = url.replaceAll("{i}", String(index++));
      inflight.push(
        (async () => {
          let status: number;
          let retryAfter: string | null = null;
          const rateLimitHeaders: Record<string, string> = {};
          try {
            const res = await doFetch(requestUrl, {
              headers: { accept: "application/json", ...o.source.headers },
              signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
            });
            status = res.status;
            retryAfter = res.headers.get("retry-after");
            res.headers.forEach((v, k) => {
              if (/ratelimit|rate-limit|retry-after/i.test(k)) rateLimitHeaders[k] = v;
            });
            await res.arrayBuffer();
          } catch {
            status = -1; // network error or timeout
          }
          const sample = {
            step,
            rps,
            sentAtMs: sentAt - t0,
            status,
            latencyMs: now() - sentAt,
            retryAfter,
            rateLimitHeaders,
          };
          stepSamples.push(sample);
          if (status === 429 && !first429) first429 = { rps, afterMs: sentAt - t0, retryAfter };
        })(),
      );
    }
    await Promise.all(inflight);
    samples.push(...stepSamples);
    steps.push(summarizeStep(rps, stepSamples, now() - stepStart));
    if (first429) {
      await sleep(retryAfterMs((first429 as { retryAfter: string | null }).retryAfter, now()));
      break;
    }
  }
  return {
    source: o.source.name,
    url,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    steps,
    first429,
    samples,
  };
}
