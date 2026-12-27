import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, sha256Hex } from "../src/config.js";
import { BufferDatabase } from "../src/db.js";
import { BufferFlusher } from "../src/flusher.js";
import { createProxyServer } from "../src/server.js";

const listenServer = (server: Server): Promise<string> =>
  new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

const closeServer = (server: Server): Promise<void> =>
  new Promise(resolve => server.close(() => resolve()));

describe("dawarich-car-tracker-proxy", () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];
  const dbs: BufferDatabase[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await closeServer(s);
    }
    for (const db of dbs.splice(0)) {
      db.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const setup = async (opts: {
    upstreamUrl: string;
    allowedHashes?: string[];
    autoLearn?: boolean;
    adminToken?: string;
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "dawarich-proxy-test-"));
    tempDirs.push(dir);

    const config = loadConfig({
      UPSTREAM_URL: opts.upstreamUrl,
      DATA_DIR: dir,
      PROXY_ADMIN_TOKEN: opts.adminToken ?? "admin-secret",
      ALLOWED_API_KEY_SHA256: (opts.allowedHashes ?? []).join(","),
      AUTO_LEARN_VALID_KEYS: String(opts.autoLearn ?? true),
      AUTO_FLUSH_INTERVAL_SEC: "0",
      FLUSH_BATCH_DELAY_MS: "0",
      UPSTREAM_TIMEOUT_MS: "1000",
    });
    const db = new BufferDatabase(config.dataDir);
    dbs.push(db);
    const flusher = new BufferFlusher(config, db);
    const proxy = createProxyServer(config, db, flusher);
    servers.push(proxy);
    const proxyUrl = await listenServer(proxy);
    return { proxyUrl, db, flusher };
  };

  it("proxies live traffic, preserves redirects, and auto-learns API keys for offline buffering", async () => {
    const receivedPaths: string[] = [];
    let upstreamOnline = true;

    const upstream = createServer((req, res) => {
      if (!upstreamOnline) {
        req.socket.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        receivedPaths.push(`${req.method} ${req.url} ${body}`);
        if (req.url === "/api/v1/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        if (req.url === "/users/sign_in") {
          res.writeHead(302, { Location: "/setup/new" });
          res.end();
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: "ok" }));
      });
    });
    servers.push(upstream);
    const upstreamUrl = await listenServer(upstream);
    const { proxyUrl, db } = await setup({ upstreamUrl, autoLearn: true });

    // Live redirect preserved (not followed by proxy)
    const signIn = await fetch(`${proxyUrl}/users/sign_in`, { redirect: "manual" });
    expect(signIn.status).toBe(302);
    expect(signIn.headers.get("location")).toBe("/setup/new");

    // Live ingest succeeds and auto-learns the API key hash
    const live = await fetch(`${proxyUrl}/api/v1/overland/batches`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-live-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ locations: [{ seq: 1 }, { seq: 2 }] }),
    });
    expect(live.status).toBe(201);
    expect(live.headers.get("x-dawarich-proxy")).toBeNull();
    expect(db.hasKnownApiKeyHash(sha256Hex("valid-live-key"))).toBe(true);

    // Take upstream offline
    upstreamOnline = false;

    // Unknown API key rejected while offline
    const unauth = await fetch(`${proxyUrl}/api/v1/overland/batches`, {
      method: "POST",
      headers: { Authorization: "Bearer attacker-key", "Content-Type": "application/json" },
      body: JSON.stringify({ locations: [{ seq: 99 }] }),
    });
    expect(unauth.status).toBe(401);
    expect(db.getBufferedCount()).toBe(0);

    // Known auto-learned key buffers cleanly in FIFO order
    const b1 = await fetch(`${proxyUrl}/api/v1/overland/batches`, {
      method: "POST",
      headers: { Authorization: "Bearer valid-live-key", "Content-Type": "application/json" },
      body: JSON.stringify({ locations: [{ seq: 3 }, { seq: 4 }] }),
    });
    expect(b1.status).toBe(201);
    expect(b1.headers.get("x-dawarich-proxy")).toBe("buffered");

    // OwnTracks + Traccar also buffer cleanly
    const ot = await fetch(`${proxyUrl}/api/v1/owntracks/points?api_key=valid-live-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ _type: "location", lat: 52.2, lon: 21.0 }),
    });
    expect(ot.status).toBe(200);

    const tr = await fetch(`${proxyUrl}/api/v1/traccar/points?api_key=valid-live-key`, {
      method: "POST",
      body: JSON.stringify({ lat: 52.2, lon: 21.0 }),
    });
    expect(tr.status).toBe(200);

    // Browser UI gets 503 HTML, API gets 503 JSON
    const uiOffline = await fetch(`${proxyUrl}/`, { headers: { Accept: "text/html" } });
    expect(uiOffline.status).toBe(503);
    expect(await uiOffline.text()).toContain("Dawarich is currently offline");

    const apiOffline = await fetch(`${proxyUrl}/api/v1/users/me`, {
      headers: { Authorization: "Bearer valid-live-key" },
    });
    expect(apiOffline.status).toBe(503);

    // Admin endpoints require Bearer PROXY_ADMIN_TOKEN
    expect((await fetch(`${proxyUrl}/_proxy/status`)).status).toBe(401);

    const statusRes = await fetch(`${proxyUrl}/_proxy/status`, {
      headers: { Authorization: "Bearer admin-secret" },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { bufferedBatches: number; bufferedPoints: number };
    expect(statusJson.bufferedBatches).toBe(3);
    expect(statusJson.bufferedPoints).toBe(4);

    // Bring upstream back online and trigger flush
    upstreamOnline = true;
    receivedPaths.length = 0;

    const flushRes = await fetch(`${proxyUrl}/_proxy/flush`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
    });
    expect(flushRes.status).toBe(200);
    const flushJson = (await flushRes.json()) as {
      upstreamHealthy: boolean;
      flushedBatches: number;
      flushedPoints: number;
      remainingBatches: number;
    };
    expect(flushJson.upstreamHealthy).toBe(true);
    expect(flushJson.flushedBatches).toBe(3);
    expect(flushJson.flushedPoints).toBe(4);
    expect(flushJson.remainingBatches).toBe(0);
    expect(db.getBufferedCount()).toBe(0);

    // Verify FIFO order
    expect(receivedPaths[0]).toBe("GET /api/v1/health ");
    expect(receivedPaths[1]).toContain("/api/v1/overland/batches");
    expect(receivedPaths[1]).toContain('"seq":3');
    expect(receivedPaths[2]).toContain("/api/v1/owntracks/points?api_key=valid-live-key");
    expect(receivedPaths[3]).toContain("/api/v1/traccar/points?api_key=valid-live-key");
  });

  it("moves 422 payloads to dead-letter queue without blocking subsequent batches and supports replay", async () => {
    let return422Once = true;
    const upstream = createServer((req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (return422Once && body.includes("bad")) {
          return422Once = false;
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid timestamp" }));
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: "ok" }));
      });
    });
    servers.push(upstream);
    const upstreamUrl = await listenServer(upstream);
    const { proxyUrl, db } = await setup({
      upstreamUrl,
      allowedHashes: [sha256Hex("preconfigured-key")],
      autoLearn: false,
    });

    db.enqueue(
      {
        method: "POST",
        path: "/api/v1/overland/batches",
        query: "",
        contentType: "application/json",
        authHeader: "Bearer preconfigured-key",
        hostHeader: "dawarich.example.com",
        forwardedProto: "https",
        body: Buffer.from(JSON.stringify({ locations: [{ bad: true }] })),
        pointCount: 1,
      },
      100,
    );
    db.enqueue(
      {
        method: "POST",
        path: "/api/v1/overland/batches",
        query: "",
        contentType: "application/json",
        authHeader: "Bearer preconfigured-key",
        hostHeader: "dawarich.example.com",
        forwardedProto: "https",
        body: Buffer.from(JSON.stringify({ locations: [{ good: true }] })),
        pointCount: 1,
      },
      100,
    );

    const flushRes = await fetch(`${proxyUrl}/_proxy/flush`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
    });
    const flushJson = (await flushRes.json()) as {
      flushedBatches: number;
      deadLettered: number;
      remainingBatches: number;
    };
    expect(flushJson.flushedBatches).toBe(1);
    expect(flushJson.deadLettered).toBe(1);
    expect(flushJson.remainingBatches).toBe(0);

    const dlRes = await fetch(`${proxyUrl}/_proxy/dead-letters`, {
      headers: { Authorization: "Bearer admin-secret" },
    });
    const dlJson = (await dlRes.json()) as { items: Array<{ statusCode: number; errorBody: string }> };
    expect(dlJson.items).toHaveLength(1);
    expect(dlJson.items[0].statusCode).toBe(422);

    const replayRes = await fetch(`${proxyUrl}/_proxy/dead-letters/replay`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
    });
    const replayJson = (await replayRes.json()) as { replayed: number; flushResult: { flushedBatches: number } };
    expect(replayJson.replayed).toBe(1);
    expect(replayJson.flushResult.flushedBatches).toBe(1);
    expect(db.getStats().deadLetterCount).toBe(0);
  });

  it("allows preconfigured SHA-256 key when upstream was never online", async () => {
    const key = "offline-first-key";
    const { proxyUrl, db } = await setup({
      upstreamUrl: "http://127.0.0.1:1",
      allowedHashes: [sha256Hex(key)],
      autoLearn: false,
    });

    const res = await fetch(`${proxyUrl}/api/v1/overland/batches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ locations: [{ a: 1 }, { b: 2 }, { c: 3 }] }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-dawarich-proxy")).toBe("buffered");
    expect(db.getStats().bufferedPoints).toBe(3);
  });
});
