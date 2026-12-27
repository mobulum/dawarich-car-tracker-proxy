import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { sha256Hex, type ProxyConfig } from "./config.js";
import type { BufferDatabase } from "./db.js";

const BEARER_RE = /^Bearer\s+(\S+)$/i;

const safeEqualHex = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

export const extractApiKey = (
  headers: IncomingHttpHeaders,
  searchParams: URLSearchParams,
): string | null => {
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const match = auth.trim().match(BEARER_RE);
    if (match?.[1]) return match[1];
  }
  const queryKey = searchParams.get("api_key")?.trim();
  return queryKey ? queryKey : null;
};

export const isAuthorizedForOfflineBuffer = (
  apiKey: string | null,
  config: ProxyConfig,
  db: BufferDatabase,
): boolean => {
  if (!apiKey) return false;
  const candidateHash = sha256Hex(apiKey);

  for (const allowedHash of config.allowedApiKeyHashes) {
    if (safeEqualHex(candidateHash, allowedHash)) {
      return true;
    }
  }

  if (config.autoLearnValidKeys && db.hasKnownApiKeyHash(candidateHash)) {
    return true;
  }

  return false;
};

export const verifyAdminToken = (
  headers: IncomingHttpHeaders,
  adminToken: string | null,
): "ok" | "unconfigured" | "unauthorized" => {
  if (!adminToken) return "unconfigured";
  const auth = headers.authorization;
  if (typeof auth !== "string") return "unauthorized";
  const match = auth.trim().match(BEARER_RE);
  if (!match?.[1]) return "unauthorized";

  const expectedHash = sha256Hex(adminToken);
  const actualHash = sha256Hex(match[1]);
  return safeEqualHex(expectedHash, actualHash) ? "ok" : "unauthorized";
};
