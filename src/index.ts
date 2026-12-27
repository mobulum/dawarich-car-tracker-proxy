import { loadConfig } from "./config.js";
import { BufferDatabase } from "./db.js";
import { BufferFlusher } from "./flusher.js";
import { createProxyServer } from "./server.js";

const config = loadConfig();
const db = new BufferDatabase(config.dataDir);
const flusher = new BufferFlusher(config, db);
const server = createProxyServer(config, db, flusher);

flusher.startAutoFlush();

server.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      msg: "dawarich-car-tracker-proxy listening",
      host: config.host,
      port: config.port,
      upstreamUrl: config.upstreamUrl,
      dataDir: config.dataDir,
      autoFlushIntervalSec: config.autoFlushIntervalSec,
      autoLearnValidKeys: config.autoLearnValidKeys,
      configuredKeyHashes: config.allowedApiKeyHashes.size,
      adminTokenConfigured: config.proxyAdminToken !== null,
    }),
  );
});

const shutdown = (signal: string): void => {
  console.log(JSON.stringify({ msg: "shutting down", signal }));
  flusher.stopAutoFlush();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
