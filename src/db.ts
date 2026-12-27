import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface BufferedRequestRow {
  id: number;
  method: string;
  path: string;
  query: string;
  content_type: string | null;
  auth_header: string | null;
  host_header: string | null;
  forwarded_proto: string | null;
  body: Uint8Array;
  point_count: number;
  received_at: number;
  attempts: number;
  last_error: string | null;
}

export interface DeadLetterRow {
  id: number;
  original_id: number | null;
  method: string;
  path: string;
  query: string;
  content_type: string | null;
  auth_header: string | null;
  host_header: string | null;
  forwarded_proto: string | null;
  body: Uint8Array;
  point_count: number;
  received_at: number;
  failed_at: number;
  status_code: number | null;
  error_body: string | null;
}

export interface EnqueueInput {
  method: string;
  path: string;
  query: string;
  contentType: string | null;
  authHeader: string | null;
  hostHeader: string | null;
  forwardedProto: string | null;
  body: Buffer;
  pointCount: number;
}

export interface DbStats {
  bufferedBatches: number;
  bufferedPoints: number;
  deadLetterCount: number;
  knownKeysCount: number;
  oldestBufferedAt: number | null;
}

export class BufferDatabase {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "buffer.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS buffered_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        query TEXT NOT NULL,
        content_type TEXT,
        auth_header TEXT,
        host_header TEXT,
        forwarded_proto TEXT,
        body BLOB NOT NULL,
        point_count INTEGER NOT NULL DEFAULT 1,
        received_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS dead_letter_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_id INTEGER,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        query TEXT NOT NULL,
        content_type TEXT,
        auth_header TEXT,
        host_header TEXT,
        forwarded_proto TEXT,
        body BLOB NOT NULL,
        point_count INTEGER NOT NULL DEFAULT 1,
        received_at INTEGER NOT NULL,
        failed_at INTEGER NOT NULL,
        status_code INTEGER,
        error_body TEXT
      );

      CREATE TABLE IF NOT EXISTS known_api_key_hashes (
        sha256 TEXT PRIMARY KEY,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
    `);
  }

  getBufferedCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM buffered_requests").get() as { cnt: number };
    return Number(row.cnt);
  }

  enqueue(input: EnqueueInput, maxBufferedRequests: number): number | null {
    if (this.getBufferedCount() >= maxBufferedRequests) {
      return null;
    }
    const stmt = this.db.prepare(`
      INSERT INTO buffered_requests
        (method, path, query, content_type, auth_header, host_header, forwarded_proto, body, point_count, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      input.method,
      input.path,
      input.query,
      input.contentType,
      input.authHeader,
      input.hostHeader,
      input.forwardedProto,
      input.body,
      input.pointCount,
      Date.now(),
    );
    return Number(result.lastInsertRowid);
  }

  peekOldest(limit = 20): BufferedRequestRow[] {
    return this.db
      .prepare("SELECT * FROM buffered_requests ORDER BY id ASC LIMIT ?")
      .all(limit) as unknown as BufferedRequestRow[];
  }

  deleteBuffered(id: number): void {
    this.db.prepare("DELETE FROM buffered_requests WHERE id = ?").run(id);
  }

  recordAttemptFailure(id: number, errorMessage: string): void {
    this.db
      .prepare("UPDATE buffered_requests SET attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(errorMessage.slice(0, 500), id);
  }

  moveToDeadLetter(row: BufferedRequestRow, statusCode: number, errorBody: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`
          INSERT INTO dead_letter_requests
            (original_id, method, path, query, content_type, auth_header, host_header, forwarded_proto, body, point_count, received_at, failed_at, status_code, error_body)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          row.id,
          row.method,
          row.path,
          row.query,
          row.content_type,
          row.auth_header,
          row.host_header,
          row.forwarded_proto,
          row.body,
          row.point_count,
          row.received_at,
          Date.now(),
          statusCode,
          errorBody.slice(0, 1000),
        );
      this.db.prepare("DELETE FROM buffered_requests WHERE id = ?").run(row.id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listDeadLetters(limit = 50): Array<{
    id: number;
    originalId: number | null;
    method: string;
    path: string;
    pointCount: number;
    receivedAt: number;
    failedAt: number;
    statusCode: number | null;
    errorBody: string | null;
  }> {
    const rows = this.db
      .prepare(
        "SELECT id, original_id, method, path, point_count, received_at, failed_at, status_code, error_body FROM dead_letter_requests ORDER BY id DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map(r => ({
      id: Number(r.id),
      originalId: r.original_id === null ? null : Number(r.original_id),
      method: String(r.method),
      path: String(r.path),
      pointCount: Number(r.point_count),
      receivedAt: Number(r.received_at),
      failedAt: Number(r.failed_at),
      statusCode: r.status_code === null ? null : Number(r.status_code),
      errorBody: r.error_body === null ? null : String(r.error_body),
    }));
  }

  replayDeadLetters(): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare("SELECT * FROM dead_letter_requests ORDER BY id ASC")
        .all() as unknown as DeadLetterRow[];
      const insertStmt = this.db.prepare(`
        INSERT INTO buffered_requests
          (method, path, query, content_type, auth_header, host_header, forwarded_proto, body, point_count, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        insertStmt.run(
          row.method,
          row.path,
          row.query,
          row.content_type,
          row.auth_header,
          row.host_header,
          row.forwarded_proto,
          row.body,
          row.point_count,
          row.received_at,
        );
      }
      this.db.prepare("DELETE FROM dead_letter_requests").run();
      this.db.exec("COMMIT");
      return rows.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  rememberApiKeyHash(sha256: string): void {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO known_api_key_hashes (sha256, first_seen_at, last_seen_at)
        VALUES (?, ?, ?)
        ON CONFLICT(sha256) DO UPDATE SET last_seen_at = excluded.last_seen_at
      `)
      .run(sha256, now, now);
  }

  hasKnownApiKeyHash(sha256: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM known_api_key_hashes WHERE sha256 = ? LIMIT 1")
      .get(sha256);
    return row !== undefined;
  }

  getStats(): DbStats {
    const buf = this.db
      .prepare(
        "SELECT COUNT(*) AS batches, COALESCE(SUM(point_count), 0) AS points, MIN(received_at) AS oldest FROM buffered_requests",
      )
      .get() as { batches: number; points: number; oldest: number | null };
    const dl = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM dead_letter_requests")
      .get() as { cnt: number };
    const kk = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM known_api_key_hashes")
      .get() as { cnt: number };

    return {
      bufferedBatches: Number(buf.batches),
      bufferedPoints: Number(buf.points),
      deadLetterCount: Number(dl.cnt),
      knownKeysCount: Number(kk.cnt),
      oldestBufferedAt: buf.oldest === null ? null : Number(buf.oldest),
    };
  }

  close(): void {
    this.db.close();
  }
}
