#!/usr/bin/env node
/**
 * Keeps the Appwrite Cloud project awake.
 *
 * Appwrite pauses a free-tier project after 7 days without detected activity,
 * and a read does not count — it has to be a write. So this creates one row in
 * the `keepalive` table (see scripts/setup-appwrite.mjs) and then prunes rows
 * older than 30 days, so the table never grows unbounded.
 *
 * Run on a schedule by .github/workflows/appwrite-keepalive.yml. Uses only
 * Node's built-in fetch, so the workflow needs no `npm ci` step.
 *
 *   APPWRITE_ENDPOINT=... APPWRITE_PROJECT_ID=... APPWRITE_API_KEY=... \
 *   APPWRITE_DATABASE_ID=delibero APPWRITE_COLLECTION_ID=keepalive \
 *   node scripts/appwrite-keepalive.mjs
 */

// In CI the values arrive as secrets and there are no node_modules, so dotenv
// is loaded only if it happens to be installed — that is the local case, where
// .env.local already holds the same variables the other scripts use.
try {
  const dotenv = await import("dotenv");
  dotenv.default.config({ path: [".env.local", ".env"] });
} catch {
  /* not installed: running in CI on secrets alone */
}

const endpoint = (process.env.APPWRITE_ENDPOINT ?? "").replace(/\/+$/, "");
const projectId = process.env.APPWRITE_PROJECT_ID;
const apiKey = process.env.APPWRITE_API_KEY;
const databaseId = process.env.APPWRITE_DATABASE_ID ?? "delibero";
const tableId = process.env.APPWRITE_COLLECTION_ID ?? "keepalive";
const runId = process.env.GITHUB_RUN_ID ?? "local";

const missing = ["APPWRITE_ENDPOINT", "APPWRITE_PROJECT_ID", "APPWRITE_API_KEY"].filter(
  (k) => !process.env[k],
);
if (missing.length) {
  console.error(`Missing required secret(s): ${missing.join(", ")}`);
  process.exit(1);
}

/** Days after which a keepalive row is deleted. */
const RETENTION_DAYS = 30;

const headers = {
  "Content-Type": "application/json",
  "X-Appwrite-Project": projectId,
  "X-Appwrite-Key": apiKey,
};

/**
 * Appwrite renamed collections/documents to tables/rows; Cloud serves both, but
 * which one a project answers on depends on its API version. Try the current
 * path, fall back to the legacy one on a 404 route error, and remember which
 * one worked so the rest of the run does not re-probe.
 */
const ROUTES = [
  { rows: `/databases/${databaseId}/tables/${tableId}/rows`, idKey: "rowId" },
  { rows: `/databases/${databaseId}/collections/${tableId}/documents`, idKey: "documentId" },
];
let route = null;

async function call(method, path, body) {
  const res = await fetch(`${endpoint}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const err = new Error(json.message ?? `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.type = json.type;
    throw err;
  }
  return json;
}

/** Write the keepalive row, resolving which route this project speaks. */
async function writeRow(data) {
  const candidates = route ? [route] : ROUTES;
  let lastErr;
  for (const candidate of candidates) {
    try {
      const row = await call("POST", candidate.rows, { [candidate.idKey]: "unique()", data });
      route = candidate;
      return row;
    } catch (err) {
      lastErr = err;
      // Only a missing *route* justifies trying the other spelling. A 404 for a
      // missing database or table is a real error and must surface.
      if (err.status !== 404 || err.type === "database_not_found" || err.type === "table_not_found" || err.type === "collection_not_found") {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function main() {
  const timestamp = new Date().toISOString();

  const row = await writeRow({ source: "github-actions", timestamp, runId });
  console.log(`Wrote keepalive row ${row.$id} at ${timestamp}`);

  // Prune. The table holds only a handful of rows, so listing one page and
  // filtering here is cheaper than depending on a query index over $createdAt.
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const query = encodeURIComponent(JSON.stringify({ method: "limit", values: [100] }));
  const { rows = [], documents = [] } = await call("GET", `${route.rows}?queries[]=${query}`);
  const all = rows.length ? rows : documents;

  const stale = all.filter((r) => Date.parse(r.$createdAt) < cutoff);
  for (const r of stale) {
    await call("DELETE", `${route.rows}/${r.$id}`);
  }
  console.log(
    stale.length
      ? `Pruned ${stale.length} row(s) older than ${RETENTION_DAYS} days.`
      : `Nothing to prune (${all.length} row(s) within ${RETENTION_DAYS} days).`,
  );
}

main().catch((err) => {
  console.error(`Keepalive failed: ${err.message}`);
  process.exit(1);
});
