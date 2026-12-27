export interface IngestRouteSpec {
  path: string;
  protocol: "overland" | "owntracks" | "traccar" | "points";
  offlineStatus: number;
  offlineBody: string;
}

const INGEST_ROUTES: readonly IngestRouteSpec[] = [
  {
    path: "/api/v1/overland/batches",
    protocol: "overland",
    offlineStatus: 201,
    offlineBody: JSON.stringify({ result: "ok", buffered: true }),
  },
  {
    path: "/api/v1/owntracks/points",
    protocol: "owntracks",
    offlineStatus: 200,
    offlineBody: "[]",
  },
  {
    path: "/api/v1/traccar/points",
    protocol: "traccar",
    offlineStatus: 200,
    offlineBody: "[]",
  },
  {
    path: "/api/v1/points",
    protocol: "points",
    offlineStatus: 201,
    offlineBody: JSON.stringify({ result: "ok", buffered: true }),
  },
];

export const matchIngestRoute = (method: string, pathname: string): IngestRouteSpec | null => {
  if (method.toUpperCase() !== "POST") return null;
  return INGEST_ROUTES.find(route => route.path === pathname) ?? null;
};

export const estimatePointCount = (protocol: IngestRouteSpec["protocol"], body: Buffer): number => {
  if (protocol === "owntracks" || protocol === "traccar") {
    return 1;
  }
  try {
    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    if (protocol === "overland" && Array.isArray(parsed.locations)) {
      return Math.max(1, parsed.locations.length);
    }
    if (protocol === "points") {
      if (Array.isArray(parsed)) return Math.max(1, parsed.length);
      if (Array.isArray(parsed.points)) return Math.max(1, parsed.points.length);
    }
  } catch {
    // Non-JSON or malformed payload still counts as 1 buffered request.
  }
  return 1;
};
