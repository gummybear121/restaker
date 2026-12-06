import { metrics, trace } from "@opentelemetry/api";
import { DataPointType, MetricReader, type DataPoint, type MetricData } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import {
  recordAgentBalance,
  recordHealth,
  recordMirrorFailover,
  recordMirrorRequest,
  recordMirrorRetry,
  recordOutboxBacklog,
  recordSnapshot,
  SERVICE_NAME,
  shutdownTelemetry,
  startTelemetry,
  statusClass,
  telemetryEnabled,
  withSpan,
} from "./telemetry.ts";

/** Pull-only reader: the test collects on demand, nothing is exported anywhere. */
class MemoryReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" };

async function collect(reader: MemoryReader): Promise<Map<string, MetricData>> {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  const out = new Map<string, MetricData>();
  for (const sm of resourceMetrics.scopeMetrics) for (const m of sm.metrics) out.set(m.descriptor.name, m);
  return out;
}

function points(m: MetricData | undefined): { attrs: Record<string, unknown>; value: unknown }[] {
  if (!m) throw new Error("metric missing");
  return (m.dataPoints as DataPoint<unknown>[]).map((p) => ({ attrs: { ...p.attributes }, value: p.value }));
}

afterEach(async () => {
  await shutdownTelemetry();
});

describe("startTelemetry without an endpoint", () => {
  it("is a no-op: nothing registered, helpers do nothing", async () => {
    const reader = new MemoryReader();
    const handle = startTelemetry({ env: {}, metricReader: reader });
    expect(handle).toEqual({ enabled: false, traces: false });
    expect(telemetryEnabled()).toBe(false);

    recordSnapshot({ period: 20792, durationMs: 1200, ok: true });
    recordMirrorRequest({ source: "public", status: 200 });
    recordHealth([{ name: "mirror-lag", status: "ok" }]);
    recordOutboxBacklog(3);
    recordAgentBalance(5n);
    expect(await withSpan("x", {}, async () => 7)).toBe(7);

    // The reader was never attached to a provider; the global API still serves no-op providers.
    await expect(reader.collect()).rejects.toThrow();
    expect(metrics.getMeterProvider().constructor.name).not.toBe("MeterProvider");
    expect(trace.getTracerProvider().getTracer("t").startSpan("s").isRecording()).toBe(false);
    await shutdownTelemetry();
  });

  it("treats a blank endpoint or OTEL_SDK_DISABLED=true as off", () => {
    expect(startTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "  " } }).enabled).toBe(false);
    expect(startTelemetry({ env: { ...ENV, OTEL_SDK_DISABLED: "true" } }).enabled).toBe(false);
  });
});

describe("startTelemetry with an endpoint", () => {
  it("records snapshot captures, duration and the last captured period", async () => {
    const reader = new MemoryReader();
    expect(startTelemetry({ env: ENV, metricReader: reader }).enabled).toBe(true);
    recordSnapshot({ period: 20791, durationMs: 1500, ok: true });
    recordSnapshot({ period: 20792, durationMs: 500, ok: false });
    recordSnapshot({ period: 20792, durationMs: 2500, ok: true });

    const m = await collect(reader);
    expect(points(m.get("restaker.snapshot.captures"))).toEqual(
      expect.arrayContaining([
        { attrs: { outcome: "success" }, value: 2 },
        { attrs: { outcome: "failure" }, value: 1 },
      ]),
    );
    const dur = m.get("restaker.snapshot.duration");
    expect(dur?.dataPointType).toBe(DataPointType.HISTOGRAM);
    expect(dur?.descriptor.unit).toBe("s");
    const success = points(dur).find((p) => p.attrs["outcome"] === "success")?.value as {
      count: number;
      sum: number;
    };
    expect(success.count).toBe(2);
    expect(success.sum).toBeCloseTo(4);
    expect(points(m.get("restaker.snapshot.last_period"))).toEqual([{ attrs: {}, value: 20792 }]);

    const resource = (await reader.collect()).resourceMetrics.resource;
    expect(resource.attributes["service.name"]).toBe(SERVICE_NAME);
  });

  it("records mirror requests, retries and failovers by status class", async () => {
    const reader = new MemoryReader();
    startTelemetry({ env: ENV, metricReader: reader });
    const http503 = Object.assign(new Error("GET → 503"), { status: 503 });
    const http429 = Object.assign(new Error("GET → 429"), { status: 429 });

    recordMirrorRequest({ source: "hgraph", status: 200 });
    recordMirrorRequest({ source: "hgraph", status: 200 });
    recordMirrorRequest({ source: "hgraph", error: http503 });
    recordMirrorRequest({ source: "public", error: new TypeError("fetch failed") });
    recordMirrorRetry({ error: http429 });
    recordMirrorRetry({ error: http429 });
    recordMirrorRetry({ error: new TypeError("fetch failed") });
    recordMirrorFailover({ from: "hgraph", to: "public", error: http503 });
    recordMirrorFailover({ from: "public", to: undefined, error: new TypeError("fetch failed") });

    const m = await collect(reader);
    expect(points(m.get("restaker.mirror.requests"))).toEqual(
      expect.arrayContaining([
        { attrs: { source: "hgraph", status_class: "2xx" }, value: 2 },
        { attrs: { source: "hgraph", status_class: "5xx" }, value: 1 },
        { attrs: { source: "public", status_class: "error" }, value: 1 },
      ]),
    );
    expect(points(m.get("restaker.mirror.retries"))).toEqual(
      expect.arrayContaining([
        { attrs: { status_class: "429" }, value: 2 },
        { attrs: { status_class: "error" }, value: 1 },
      ]),
    );
    expect(points(m.get("restaker.mirror.failovers"))).toEqual(
      expect.arrayContaining([
        { attrs: { from: "hgraph", to: "public", status_class: "5xx" }, value: 1 },
        { attrs: { from: "public", to: "none", status_class: "error" }, value: 1 },
      ]),
    );
  });

  it("records one health gauge per check (1 ok, 0 alert, -1 skipped), keeping the latest value", async () => {
    const reader = new MemoryReader();
    startTelemetry({ env: ENV, metricReader: reader });
    recordHealth([
      { name: "period-captured", status: "alert" },
      { name: "mirror-lag", status: "ok" },
      { name: "agent-balance", status: "skipped" },
    ]);
    recordHealth([{ name: "period-captured", status: "ok" }]);

    const m = await collect(reader);
    const health = m.get("restaker.health.check");
    expect(health?.dataPointType).toBe(DataPointType.GAUGE);
    expect(points(health)).toHaveLength(3);
    expect(points(health)).toEqual(
      expect.arrayContaining([
        { attrs: { check: "period-captured" }, value: 1 },
        { attrs: { check: "mirror-lag" }, value: 1 },
        { attrs: { check: "agent-balance" }, value: -1 },
      ]),
    );
  });

  it("records the outbox backlog and the agent balance as gauges", async () => {
    const reader = new MemoryReader();
    startTelemetry({ env: ENV, metricReader: reader });
    recordOutboxBacklog(25);
    recordOutboxBacklog(4);
    recordAgentBalance(50n * 100_000_000n);

    const m = await collect(reader);
    expect(points(m.get("restaker.outbox.pending"))).toEqual([{ attrs: {}, value: 4 }]);
    expect(points(m.get("restaker.agent.balance"))).toEqual([{ attrs: {}, value: 5_000_000_000 }]);
    expect(m.get("restaker.agent.balance")?.descriptor.unit).toBe("{tinybar}");
  });

  it("is idempotent and stops recording after shutdown", async () => {
    const reader = new MemoryReader();
    startTelemetry({ env: ENV, metricReader: reader });
    expect(startTelemetry({ env: ENV, metricReader: new MemoryReader() }).enabled).toBe(true);
    recordOutboxBacklog(1);
    expect(points((await collect(reader)).get("restaker.outbox.pending"))).toEqual([{ attrs: {}, value: 1 }]);
    await shutdownTelemetry();
    expect(telemetryEnabled()).toBe(false);
    recordOutboxBacklog(9); // no throw, no effect
    await shutdownTelemetry(); // second call is a no-op
  });

  it("exports job spans, marking a thrown job as an error; OTEL_TRACES_EXPORTER=none turns traces off", async () => {
    const spans = new InMemorySpanExporter();
    const handle = startTelemetry({
      env: ENV,
      metricReader: new MemoryReader(),
      spanProcessor: new SimpleSpanProcessor({ exporter: spans }),
    });
    expect(handle.traces).toBe(true);
    expect(await withSpan("snapshot", { period: 20792 }, async () => "ok")).toBe("ok");
    await expect(
      withSpan("health", {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const done = spans.getFinishedSpans();
    expect(done.map((s) => s.name)).toEqual(["snapshot", "health"]);
    expect(done[0]?.attributes).toEqual({ period: 20792 });
    expect(done[1]?.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(done[1]?.events.map((e) => e.name)).toEqual(["exception"]);
    await shutdownTelemetry();

    expect(
      startTelemetry({ env: { ...ENV, OTEL_TRACES_EXPORTER: "none" }, metricReader: new MemoryReader() })
        .traces,
    ).toBe(false);
  });
});

describe("statusClass", () => {
  it("groups HTTP statuses and treats a missing status as an error", () => {
    expect([200, 304, 404, 429, 500, 503, undefined].map(statusClass)).toEqual([
      "2xx",
      "3xx",
      "4xx",
      "429",
      "5xx",
      "5xx",
      "error",
    ]);
  });
});
