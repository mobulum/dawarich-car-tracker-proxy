import type { ProxyConfig } from "./config.js";
import type { BufferDatabase } from "./db.js";

export interface FlushResult {
  upstreamHealthy: boolean;
  flushedBatches: number;
  flushedPoints: number;
  deadLettered: number;
  remainingBatches: number;
  error: string | null;
}

export interface FlusherState {
  upstreamHealthy: boolean | null;
  lastHealthCheckAt: number | null;
  lastFlushAt: number | null;
  lastFlushError: string | null;
  totalFlushedBatches: number;
  totalFlushedPoints: number;
  isFlushing: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class BufferFlusher {
  private readonly config: ProxyConfig;
  private readonly db: BufferDatabase;
  private readonly fetchImpl: typeof fetch;
  private intervalHandle: NodeJS.Timeout | null = null;
  private activeFlush: Promise<FlushResult> | null = null;

  private upstreamHealthy: boolean | null = null;
  private lastHealthCheckAt: number | null = null;
  private lastFlushAt: number | null = null;
  private lastFlushError: string | null = null;
  private totalFlushedBatches = 0;
  private totalFlushedPoints = 0;

  constructor(config: ProxyConfig, db: BufferDatabase, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.db = db;
    this.fetchImpl = fetchImpl;
  }

  getState(): FlusherState {
    return {
      upstreamHealthy: this.upstreamHealthy,
      lastHealthCheckAt: this.lastHealthCheckAt,
      lastFlushAt: this.lastFlushAt,
      lastFlushError: this.lastFlushError,
      totalFlushedBatches: this.totalFlushedBatches,
      totalFlushedPoints: this.totalFlushedPoints,
      isFlushing: this.activeFlush !== null,
    };
  }

  async checkUpstreamHealth(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.upstreamTimeoutMs);
    try {
      const headers: Record<string, string> = {
        "X-Forwarded-Proto": this.config.upstreamForwardedProto,
      };
      if (this.config.upstreamHostHeader) {
        headers.Host = this.config.upstreamHostHeader;
      }
      const res = await this.fetchImpl(`${this.config.upstreamUrl}${this.config.healthcheckPath}`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      this.upstreamHealthy = res.ok;
      this.lastHealthCheckAt = Date.now();
      return res.ok;
    } catch {
      this.upstreamHealthy = false;
      this.lastHealthCheckAt = Date.now();
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  flushNow(): Promise<FlushResult> {
    if (this.activeFlush) return this.activeFlush;
    this.activeFlush = this.runFlush().finally(() => {
      this.activeFlush = null;
    });
    return this.activeFlush;
  }

  triggerBackgroundFlush(): void {
    if (this.activeFlush) return;
    void this.flushNow().catch(() => {
      // Errors are captured in lastFlushError.
    });
  }

  startAutoFlush(): void {
    if (this.config.autoFlushIntervalSec <= 0 || this.intervalHandle) return;
    const intervalMs = this.config.autoFlushIntervalSec * 1000;
    this.intervalHandle = setInterval(() => {
      if (this.db.getBufferedCount() > 0) {
        this.triggerBackgroundFlush();
      } else {
        void this.checkUpstreamHealth();
      }
    }, intervalMs);
    this.intervalHandle.unref();
  }

  stopAutoFlush(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  private async runFlush(): Promise<FlushResult> {
    const healthy = await this.checkUpstreamHealth();
    if (!healthy) {
      const remaining = this.db.getBufferedCount();
      this.lastFlushError = "Upstream is offline";
      return {
        upstreamHealthy: false,
        flushedBatches: 0,
        flushedPoints: 0,
        deadLettered: 0,
        remainingBatches: remaining,
        error: "Upstream is offline",
      };
    }

    let flushedBatches = 0;
    let flushedPoints = 0;
    let deadLettered = 0;
    let error: string | null = null;

    while (true) {
      const rows = this.db.peekOldest(20);
      if (rows.length === 0) break;

      let shouldStop = false;
      for (const row of rows) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.config.upstreamTimeoutMs);
        try {
          const headers = new Headers();
          if (row.content_type) headers.set("Content-Type", row.content_type);
          if (row.auth_header) headers.set("Authorization", row.auth_header);
          const hostHeader = this.config.upstreamHostHeader ?? row.host_header;
          if (hostHeader) headers.set("Host", hostHeader);
          headers.set("X-Forwarded-Proto", this.config.upstreamForwardedProto || row.forwarded_proto || "https");

          const bodyBytes = Uint8Array.from(row.body);
          const res = await this.fetchImpl(`${this.config.upstreamUrl}${row.path}${row.query}`, {
            method: row.method,
            headers,
            body: bodyBytes,
            signal: controller.signal,
            redirect: "manual",
          });

          if (res.status >= 200 && res.status < 300) {
            this.db.deleteBuffered(row.id);
            flushedBatches += 1;
            flushedPoints += row.point_count;
            this.totalFlushedBatches += 1;
            this.totalFlushedPoints += row.point_count;
            if (this.config.flushBatchDelayMs > 0) {
              await sleep(this.config.flushBatchDelayMs);
            }
          } else if (res.status === 400 || res.status === 422) {
            const errText = await res.text().catch(() => "");
            this.db.moveToDeadLetter(row, res.status, errText);
            deadLettered += 1;
          } else {
            const reason = `HTTP ${res.status}`;
            this.db.recordAttemptFailure(row.id, reason);
            error = reason;
            this.upstreamHealthy = res.status < 500;
            shouldStop = true;
            break;
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.db.recordAttemptFailure(row.id, reason);
          error = reason;
          this.upstreamHealthy = false;
          shouldStop = true;
          break;
        } finally {
          clearTimeout(timer);
        }
      }

      if (shouldStop) break;
    }

    this.lastFlushAt = Date.now();
    this.lastFlushError = error;

    return {
      upstreamHealthy: this.upstreamHealthy ?? false,
      flushedBatches,
      flushedPoints,
      deadLettered,
      remainingBatches: this.db.getBufferedCount(),
      error,
    };
  }
}
