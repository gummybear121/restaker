import {
  metrics,
  trace,
  SpanStatusCode,
  type Attributes,
  type Counter,
  type Gauge,
  type Histogram,
  type Tracer,
} from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader, type MetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";

/**
 * OpenTelemetry metrics and traces (build plan Phase 1 task G, Section 4 row 18). Opt-in: nothing starts
 * unless OTEL_EXPORTER_OTLP_ENDPOINT is set, so the launchd daemon and every CLI command behave exactly as
 * before without it. Pino logs and the `health` alerts stay the primary signal; this mirrors them as metrics.
 *
 * Every `record*` helper is a cheap no-op until `startTelemetry` has enabled the providers.
 */

export const SERVICE_NAME = "restaker-agent";
const SCOPE = "@restaker/agent";
const DEFAULT_EXPORT_INTERVAL_MS = 60_000;

export interface TelemetryOptions {
  /** Environment to read the switches from (default `process.env`). The OTLP exporters read `process.env`. */
  env?: Record<string, string | undefined>;
  serviceVersion?: string;
  /** Replaces the OTLP periodic metric reader (tests: an in-memory reader). */
  metricReader?: MetricReader;
  /** Replaces the OTLP batch span processor (tests: an in-memory exporter). */
  spanProcessor?: SpanProcessor;
  /** Told once when telemetry starts, with where it exports. */
  log?: { info: (obj: object, msg: string) => void };
}

export interface TelemetryHandle {
  enabled: boolean;
  traces: boolean;
}

interface Instruments {
  snapshotCaptures: Counter;
  snapshotDuration: Histogram;
  snapshotLastPeriod: Gauge;
  mirrorRequests: Counter;
  mirrorRetries: Counter;
  mirrorFailovers: Counter;
  healthCheck: Gauge;
  outboxPending: Gauge;
  agentBalance: Gauge;
}

interface State {
  meterProvider: MeterProvider;
  tracerProvider: TracerProvider | undefined;
  tracer: Tracer | undefined;
  instruments: Instruments;
}

let state: State | undefined;

function exportIntervalMs(env: Record<string, string | undefined>): number {
  const n = Number(env["OTEL_METRIC_EXPORT_INTERVAL"]);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EXPORT_INTERVAL_MS;
}

/**
 * Starts metrics (and traces unless OTEL_TRACES_EXPORTER=none) when OTEL_EXPORTER_OTLP_ENDPOINT is set and
 * OTEL_SDK_DISABLED is not "true". Idempotent. Endpoint, headers and timeouts follow the standard OTEL_*
 * variables, read by the OTLP HTTP exporters (`/v1/metrics` and `/v1/traces` are appended to the endpoint).
 */
export function startTelemetry(opts: TelemetryOptions = {}): TelemetryHandle {
  if (state) return { enabled: true, traces: state.tracerProvider !== undefined };
  const env = opts.env ?? process.env;
  const endpoint = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!endpoint || env["OTEL_SDK_DISABLED"]?.toLowerCase() === "true")
    return { enabled: false, traces: false };

  // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES (env detector) override the defaults.
  const resource = defaultResource()
    .merge(
      resourceFromAttributes({
        "service.name": SERVICE_NAME,
        ...(opts.serviceVersion ? { "service.version": opts.serviceVersion } : {}),
      }),
    )
    .merge(detectResources({ detectors: [envDetector] }));

  const reader =
    opts.metricReader ??
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      exportIntervalMillis: exportIntervalMs(env),
    });
  const meterProvider = new MeterProvider({ resource, readers: [reader] });
  metrics.setGlobalMeterProvider(meterProvider);

  let tracerProvider: TracerProvider | undefined;
  if (env["OTEL_TRACES_EXPORTER"]?.toLowerCase() !== "none") {
    tracerProvider = new TracerProvider({
      resource,
      spanProcessors: [opts.spanProcessor ?? new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
    });
    trace.setGlobalTracerProvider(tracerProvider);
  }

  const meter = meterProvider.getMeter(SCOPE);
  state = {
    meterProvider,
    tracerProvider,
    tracer: tracerProvider?.getTracer(SCOPE),
    instruments: {
      snapshotCaptures: meter.createCounter("restaker.snapshot.captures", {
        description: "Snapshot capture attempts, by outcome",
      }),
      snapshotDuration: meter.createHistogram("restaker.snapshot.duration", {
        description: "Snapshot capture duration",
        unit: "s",
      }),
      snapshotLastPeriod: meter.createGauge("restaker.snapshot.last_period", {
        description: "Newest period captured successfully (days since epoch, UTC)",
      }),
      mirrorRequests: meter.createCounter("restaker.mirror.requests", {
        description: "Mirror node requests, by source and status class",
      }),
      mirrorRetries: meter.createCounter("restaker.mirror.retries", {
        description: "Mirror node request retries, by status class of the failed attempt",
      }),
      mirrorFailovers: meter.createCounter("restaker.mirror.failovers", {
        description: "Mirror source failovers, by failed source and next source",
      }),
      healthCheck: meter.createGauge("restaker.health.check", {
        description: "Health check status: 1 ok, 0 alert, -1 skipped",
      }),
      outboxPending: meter.createGauge("restaker.outbox.pending", {
        description: "Pending HCS ledger outbox messages",
        unit: "{message}",
      }),
      agentBalance: meter.createGauge("restaker.agent.balance", {
        description: "Agent account HBAR balance",
        unit: "{tinybar}",
      }),
    },
  };
  opts.log?.info({ endpoint, traces: tracerProvider !== undefined }, "OpenTelemetry export enabled");
  return { enabled: true, traces: tracerProvider !== undefined };
}

/** Flushes pending metrics and spans and stops the providers. Safe to call when telemetry never started. */
export async function shutdownTelemetry(): Promise<void> {
  const s = state;
  if (!s) return;
  state = undefined;
  try {
    await Promise.all([s.meterProvider.shutdown(), s.tracerProvider?.shutdown()]);
  } finally {
    metrics.disable();
    trace.disable();
  }
}

export function telemetryEnabled(): boolean {
  return state !== undefined;
}

/** "2xx", "3xx", "4xx", "429", "5xx" from an HTTP status; "error" when there is none (network, parse). */
export function statusClass(status: number | undefined): string {
  if (status === undefined || !Number.isInteger(status) || status < 100) return "error";
  if (status === 429) return "429";
  return `${Math.floor(status / 100)}xx`;
}

/** The HTTP status carried by an error (MirrorHttpError has `status`), if any. */
function errorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const s = (error as { status: unknown }).status;
    if (typeof s === "number") return s;
  }
  return undefined;
}

export interface SnapshotRecord {
  period: number;
  durationMs: number;
  ok: boolean;
}

/** One snapshot capture attempt. A success also moves `restaker.snapshot.last_period`. */
export function recordSnapshot(r: SnapshotRecord): void {
  if (!state) return;
  const outcome = { outcome: r.ok ? "success" : "failure" };
  state.instruments.snapshotCaptures.add(1, outcome);
  state.instruments.snapshotDuration.record(r.durationMs / 1000, outcome);
  if (r.ok) state.instruments.snapshotLastPeriod.record(r.period);
}

/** One mirror request outcome: give the response status, or the error it failed with. */
export function recordMirrorRequest(r: { source: string; status?: number; error?: unknown }): void {
  if (!state) return;
  const status = r.status ?? errorStatus(r.error);
  state.instruments.mirrorRequests.add(1, { source: r.source, status_class: statusClass(status) });
}

/** Matches `RetryOptions.onRetry` (packages/hedera mirror/retry.ts). */
export function recordMirrorRetry(info: { error: unknown }): void {
  if (!state) return;
  state.instruments.mirrorRetries.add(1, { status_class: statusClass(errorStatus(info.error)) });
}

/** Matches `MirrorOptions.onFailover` (packages/hedera mirror/failover.ts); `to` is "none" after the last source. */
export function recordMirrorFailover(info: { from: string; to: string | undefined; error: unknown }): void {
  if (!state) return;
  state.instruments.mirrorFailovers.add(1, {
    from: info.from,
    to: info.to ?? "none",
    status_class: statusClass(errorStatus(info.error)),
  });
}

const HEALTH_VALUE = { ok: 1, alert: 0, skipped: -1 } as const;

/** One gauge point per check, attribute `check` = the check name. */
export function recordHealth(checks: readonly { name: string; status: keyof typeof HEALTH_VALUE }[]): void {
  if (!state) return;
  for (const c of checks) state.instruments.healthCheck.record(HEALTH_VALUE[c.status], { check: c.name });
}

export function recordOutboxBacklog(pending: number): void {
  state?.instruments.outboxPending.record(pending);
}

/** Tinybar. Exact for balances below 2^53 tinybar (~90 million HBAR). */
export function recordAgentBalance(tinybar: bigint | number): void {
  state?.instruments.agentBalance.record(Number(tinybar));
}

/**
 * Runs `fn` inside a span named `name` when tracing is on; otherwise just runs it. The span records an
 * exception and an error status when `fn` throws. No context manager is registered, so spans started inside
 * `fn` are not parented to this one: use it for job-level spans.
 */
export async function withSpan<T>(name: string, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  const tracer = state?.tracer;
  if (!tracer) return fn();
  const span = tracer.startSpan(name, { attributes });
  try {
    return await fn();
  } catch (err) {
    span.recordException(err instanceof Error ? err : String(err));
    span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
    throw err;
  } finally {
    span.end();
  }
}
