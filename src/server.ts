import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extractApiKey, isAuthorizedForOfflineBuffer, verifyAdminToken } from "./auth.js";
import { sha256Hex, type ProxyConfig } from "./config.js";
import type { BufferDatabase } from "./db.js";
import type { BufferFlusher } from "./flusher.js";
import { estimatePointCount, matchIngestRoute } from "./ingest.js";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

class PayloadTooLargeError extends Error {}

const readBodyWithLimit = (req: IncomingMessage, maxBytes: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new PayloadTooLargeError("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
};

const sendOfflineHtml = (res: ServerResponse, bufferedBatches: number, bufferedPoints: number): void => {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Dawarich Offline — Proxy Active</title>
  <style>
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:#0b1220; color:#f8fafc; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px; }
    .card { background:#162033; border:1px solid #26334d; border-radius:16px; max-width:460px; width:100%; padding:28px; }
    h1 { margin:0 0 10px; font-size:22px; color:#f59e0b; }
    p { margin:8px 0; color:#cbd5e1; line-height:1.5; }
    .stats { margin-top:16px; padding-top:16px; border-top:1px solid #26334d; font-size:14px; color:#94a3b8; }
    strong { color:#f8fafc; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Dawarich is currently offline</h1>
    <p>The upstream Dawarich server is powered down or unreachable. GPS tracking ingestion remains active and points are safely buffered in SQLite.</p>
    <div class="stats">
      Buffered batches: <strong>${bufferedBatches}</strong><br>
      Buffered points (est.): <strong>${bufferedPoints}</strong>
    </div>
  </div>
</body>
</html>`;
  res.writeHead(503, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
};

const buildUpstreamHeaders = (req: IncomingMessage, config: ProxyConfig): Headers => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value || HOP_BY_HOP_HEADERS.has(key.toLowerCase()) || key.toLowerCase() === "content-length") {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  if (config.upstreamHostHeader) {
    headers.set("Host", config.upstreamHostHeader);
  }
  headers.set("X-Forwarded-Proto", config.upstreamForwardedProto || "https");
  return headers;
};

const writeUpstreamResponse = async (upstreamRes: Response, res: ServerResponse): Promise<void> => {
  const outHeaders: Record<string, string | string[]> = {};
  upstreamRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "content-encoding" || lower === "content-length") {
      return;
    }
    if (lower === "set-cookie") {
      return;
    }
    outHeaders[key] = value;
  });

  const setCookies = typeof upstreamRes.headers.getSetCookie === "function"
    ? upstreamRes.headers.getSetCookie()
    : [];
  if (setCookies.length > 0) {
    outHeaders["set-cookie"] = setCookies;
  }

  const body = Buffer.from(await upstreamRes.arrayBuffer());
  outHeaders["content-length"] = String(body.length);
  res.writeHead(upstreamRes.status, upstreamRes.statusText, outHeaders);
  res.end(body);
};

const checkAdminAuth = (req: IncomingMessage, res: ServerResponse, config: ProxyConfig): boolean => {
  const auth = verifyAdminToken(req.headers, config.proxyAdminToken);
  if (auth === "unconfigured") {
    sendJson(res, 503, { error: "PROXY_ADMIN_TOKEN is not configured" });
    return false;
  }
  if (auth === "unauthorized") {
    sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }
  return true;
};

export const createProxyServer = (
  config: ProxyConfig,
  db: BufferDatabase,
  flusher: BufferFlusher,
  fetchImpl: typeof fetch = fetch,
): Server =>
  createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const rawUrl = req.url ?? "/";
      const parsedUrl = new URL(rawUrl, "http://proxy.local");
      const { pathname, search, searchParams } = parsedUrl;

      // Internal proxy endpoints
      if (pathname === "/_proxy/health" && (method === "GET" || method === "HEAD")) {
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (pathname === "/_proxy/status" && method === "GET") {
        if (!checkAdminAuth(req, res, config)) return;
        const stats = db.getStats();
        const flusherState = flusher.getState();
        sendJson(res, 200, {
          ...stats,
          ...flusherState,
          autoFlushIntervalSec: config.autoFlushIntervalSec,
        });
        return;
      }

      if (pathname === "/_proxy/flush" && method === "POST") {
        if (!checkAdminAuth(req, res, config)) return;
        const result = await flusher.flushNow();
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/_proxy/dead-letters" && method === "GET") {
        if (!checkAdminAuth(req, res, config)) return;
        sendJson(res, 200, { items: db.listDeadLetters(100) });
        return;
      }

      if (pathname === "/_proxy/dead-letters/replay" && method === "POST") {
        if (!checkAdminAuth(req, res, config)) return;
        const replayed = db.replayDeadLetters();
        const flushResult = replayed > 0 ? await flusher.flushNow() : null;
        sendJson(res, 200, { replayed, flushResult });
        return;
      }

      // Dawarich GPS ingestion routes (pass-through when UP & empty buffer; buffer when DOWN or non-empty FIFO)
      const ingestRoute = matchIngestRoute(method, pathname);
      if (ingestRoute) {
        let body: Buffer;
        try {
          body = await readBodyWithLimit(req, config.maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "Payload too large" });
            return;
          }
          throw err;
        }

        const apiKey = extractApiKey(req.headers, searchParams);
        const pointCount = estimatePointCount(ingestRoute.protocol, body);
        const contentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : null;
        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : null;
        const hostHeader = typeof req.headers.host === "string" ? req.headers.host : null;

        const enqueueOffline = (): void => {
          if (!isAuthorizedForOfflineBuffer(apiKey, config, db)) {
            sendJson(res, 401, { error: "Unauthorized" });
            return;
          }
          const insertedId = db.enqueue(
            {
              method,
              path: pathname,
              query: search,
              contentType,
              authHeader,
              hostHeader,
              forwardedProto: config.upstreamForwardedProto,
              body,
              pointCount,
            },
            config.maxBufferedRequests,
          );
          if (insertedId === null) {
            sendJson(res, 507, { error: "Proxy buffer is full" });
            return;
          }
          res.writeHead(ingestRoute.offlineStatus, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Dawarich-Proxy": "buffered",
            "Content-Length": Buffer.byteLength(ingestRoute.offlineBody),
          });
          res.end(ingestRoute.offlineBody);
        };

        // Preserve strict chronological FIFO ordering when backlog exists
        if (db.getBufferedCount() > 0) {
          enqueueOffline();
          flusher.triggerBackgroundFlush();
          return;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
        try {
          const upstreamHeaders = buildUpstreamHeaders(req, config);
          const upstreamRes = await fetchImpl(`${config.upstreamUrl}${pathname}${search}`, {
            method,
            headers: upstreamHeaders,
            body: Uint8Array.from(body),
            signal: controller.signal,
            redirect: "manual",
          });

          if (upstreamRes.status === 502 || upstreamRes.status === 503 || upstreamRes.status === 504) {
            enqueueOffline();
            return;
          }

          if (upstreamRes.status >= 200 && upstreamRes.status < 300 && apiKey && config.autoLearnValidKeys) {
            db.rememberApiKeyHash(sha256Hex(apiKey));
          }

          await writeUpstreamResponse(upstreamRes, res);
          return;
        } catch {
          enqueueOffline();
          return;
        } finally {
          clearTimeout(timer);
        }
      }

      // All other requests (Web UI, /api/v1/auth/*, /api/v1/users/me, static assets)
      const hasBody = method !== "GET" && method !== "HEAD";
      let body: Buffer | undefined;
      if (hasBody) {
        try {
          body = await readBodyWithLimit(req, Math.max(config.maxBodyBytes, 10 * 1024 * 1024));
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "Payload too large" });
            return;
          }
          throw err;
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
      try {
        const upstreamHeaders = buildUpstreamHeaders(req, config);
        const upstreamRes = await fetchImpl(`${config.upstreamUrl}${pathname}${search}`, {
          method,
          headers: upstreamHeaders,
          body: body ? Uint8Array.from(body) : undefined,
          signal: controller.signal,
          redirect: "manual",
        });
        await writeUpstreamResponse(upstreamRes, res);
      } catch {
        const stats = db.getStats();
        const accept = String(req.headers.accept ?? "");
        if (pathname.startsWith("/api/") || accept.includes("application/json")) {
          sendJson(res, 503, {
            error: "Upstream Dawarich server is offline",
            bufferedBatches: stats.bufferedBatches,
            bufferedPoints: stats.bufferedPoints,
          });
        } else {
          sendOfflineHtml(res, stats.bufferedBatches, stats.bufferedPoints);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal proxy error", detail: msg });
      } else {
        res.end();
      }
    }
  });
