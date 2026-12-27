import { createHash } from "node:crypto";

export interface ProxyConfig {
  host: string;
  port: number;
  upstreamUrl: string;
  upstreamHostHeader: string | null;
  upstreamForwardedProto: string;
  upstreamTimeoutMs: number;
  healthcheckPath: string;
  dataDir: string;
  proxyAdminToken: string | null;
  allowedApiKeyHashes: Set<string>;
  autoLearnValidKeys: boolean;
  autoFlushIntervalSec: number;
  flushBatchDelayMs: number;
  maxBodyBytes: number;
  maxBufferedRequests: number;
}

const parsePositiveInt = (raw: string | undefined, fallback: number, allowZero = false): number => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`Invalid integer value: ${raw}`);
  }
  return parsed;
};

const parseBoolean = (raw: string | undefined, fallback: boolean): boolean => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`Invalid boolean value: ${raw}`);
};

const parseList = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): ProxyConfig => {
  const upstreamRaw = env.UPSTREAM_URL?.trim();
  if (!upstreamRaw) {
    throw new Error("UPSTREAM_URL environment variable is required");
  }
  const upstreamUrl = upstreamRaw.replace(/\/+$/, "");

  const allowedApiKeyHashes = new Set<string>();
  for (const hash of parseList(env.ALLOWED_API_KEY_SHA256)) {
    const normalized = hash.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalized)) {
      throw new Error(`Invalid SHA-256 hex hash in ALLOWED_API_KEY_SHA256: ${hash}`);
    }
    allowedApiKeyHashes.add(normalized);
  }
  for (const key of parseList(env.ALLOWED_API_KEYS)) {
    allowedApiKeyHashes.add(sha256Hex(key));
  }

  const healthcheckPathRaw = env.HEALTHCHECK_PATH?.trim() || "/api/v1/health";
  const healthcheckPath = healthcheckPathRaw.startsWith("/") ? healthcheckPathRaw : `/${healthcheckPathRaw}`;

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port: parsePositiveInt(env.PORT, 3011),
    upstreamUrl,
    upstreamHostHeader: env.UPSTREAM_HOST_HEADER?.trim() || null,
    upstreamForwardedProto: env.UPSTREAM_FORWARDED_PROTO?.trim() || "https",
    upstreamTimeoutMs: parsePositiveInt(env.UPSTREAM_TIMEOUT_MS, 5000),
    healthcheckPath,
    dataDir: env.DATA_DIR?.trim() || "/data",
    proxyAdminToken: env.PROXY_ADMIN_TOKEN?.trim() || null,
    allowedApiKeyHashes,
    autoLearnValidKeys: parseBoolean(env.AUTO_LEARN_VALID_KEYS, true),
    autoFlushIntervalSec: parsePositiveInt(env.AUTO_FLUSH_INTERVAL_SEC, 30, true),
    flushBatchDelayMs: parsePositiveInt(env.FLUSH_BATCH_DELAY_MS, 50, true),
    maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 2 * 1024 * 1024),
    maxBufferedRequests: parsePositiveInt(env.MAX_BUFFERED_REQUESTS, 100_000),
  };
};
