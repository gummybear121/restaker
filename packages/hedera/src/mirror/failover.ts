import type { MirrorClientOptions, MirrorResponse, MirrorSource } from "./client.ts";
import { mirrorGet, mirrorGetAllPages } from "./client.ts";
import type { RetryOptions } from "./retry.ts";
import { withRetry } from "./retry.ts";

export interface MirrorOptions extends MirrorClientOptions {
  retry?: RetryOptions;
  onFailover?: (info: { from: string; to: string | undefined; path: string; error: unknown }) => void;
}

export class AllSourcesFailedError extends Error {
  override name = "AllSourcesFailedError";
  readonly errors: { source: string; error: unknown }[];

  constructor(path: string, errors: { source: string; error: unknown }[]) {
    super(
      `all mirror sources failed for ${path}: ${errors.map((e) => `${e.source}: ${String(e.error)}`).join("; ")}`,
    );
    this.errors = errors;
  }
}

/**
 * Mirror access with ordered failover (build plan Section 3.4): Hgraph first, public mirror as
 * fallback, optional third source. Each source gets the full retry budget before the next is tried.
 */
export class Mirror {
  readonly sources: readonly MirrorSource[];
  private readonly opts: MirrorOptions;

  constructor(sources: readonly MirrorSource[], opts: MirrorOptions = {}) {
    if (sources.length === 0) throw new Error("at least one mirror source is required");
    this.sources = sources;
    this.opts = opts;
  }

  async get(path: string): Promise<MirrorResponse> {
    return this.failover(path, (source) => this.getFrom(source, path));
  }

  /** All pages from a single source; on any failure the walk restarts on the next source. */
  async getAllPages(firstPath: string): Promise<MirrorResponse[]> {
    return this.failover(firstPath, (source) => mirrorGetAllPages((p) => this.getFrom(source, p), firstPath));
  }

  private getFrom(source: MirrorSource, path: string): Promise<MirrorResponse> {
    return withRetry(() => mirrorGet(source, path, this.opts), this.opts.retry);
  }

  private async failover<T>(path: string, attempt: (s: MirrorSource) => Promise<T>): Promise<T> {
    const errors: { source: string; error: unknown }[] = [];
    for (const [i, source] of this.sources.entries()) {
      try {
        return await attempt(source);
      } catch (error) {
        errors.push({ source: source.name, error });
        this.opts.onFailover?.({ from: source.name, to: this.sources[i + 1]?.name, path, error });
      }
    }
    throw new AllSourcesFailedError(path, errors);
  }
}
