/**
 * AGM Online Owner Dashboard — database layer (v3).
 *
 * Rules:
 *  - ONE database: Neon (PRIMARY_DATABASE_URL / DATABASE_URL / POSTGRES_URL).
 *  - The shop desktop app OWNS the shared schema (bills, garments, expenses ...). This dashboard never
 *    creates or alters shared tables; it only creates its own small tables (see DASHBOARD_SCHEMA_SQL).
 *  - TLS certificates are verified.
 */
const { Pool, types: pgTypes } = require("pg");

// The shop PC saves times as India time without a zone. Vercel runs on UTC, so without this a bill made after
// 6:30 pm would be shown on the next day.
const TIMESTAMP_NO_ZONE = 1114;
const shopTypes = {
    getTypeParser(oid, format) {
        if (oid === TIMESTAMP_NO_ZONE && format !== "binary") return (v) => new Date(`${v.replace(" ", "T")}+05:30`);
        return pgTypes.getTypeParser(oid, format);
    },
};

let attachDatabasePool = null;
try {
    ({ attachDatabasePool } = require("@vercel/functions"));
} catch (_) {}

let pool = null;
let schemaPromise = null;

function getDatabaseUrl() {
    return String(process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL || "").trim();
}

function buildPool(connStr) {
    const isLocal = /(^|@|\/\/)(127\.0\.0\.1|localhost)(:|\/)/.test(connStr);
    let clean = connStr;
    if (!isLocal) {
        try {
            const u = new URL(connStr);
            // ssl options are passed explicitly below; drop libpq params that pg would reinterpret.
            u.searchParams.delete("sslmode");
            u.searchParams.delete("uselibpqcompat");
            u.searchParams.delete("channel_binding");
            clean = u.toString();
        } catch (_) {}
    }
    const p = new Pool({
        connectionString: clean,
        types: shopTypes,
        ssl: isLocal ? false : { rejectUnauthorized: true },
        max: 5,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 10000,
        statement_timeout: 15000,
        query_timeout: 20000,
    });
    p.on("error", (err) => console.error("[db] idle client error:", err.message));
    if (attachDatabasePool && process.env.VERCEL === "1") {
        try { attachDatabasePool(p); } catch (_) {}
    }
    return p;
}

function getPool() {
    const url = getDatabaseUrl();
    if (!url) throw new Error("No database configured. Set PRIMARY_DATABASE_URL in Vercel Environment Variables.");
    if (!pool) pool = buildPool(url);
    return pool;
}

// Tables owned by the dashboard only. The desktop never syncs these, so nothing here is overwritten.
// owner_action_requests is read (and status-updated) by the desktop request processor.
const DASHBOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dashboard_auth (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    password_hash TEXT NOT NULL DEFAULT '',
    session_secret TEXT NOT NULL DEFAULT '',
    session_version INTEGER NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE dashboard_auth ADD COLUMN IF NOT EXISTS session_secret TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS dashboard_login_attempts (
    id BIGSERIAL PRIMARY KEY,
    ip TEXT NOT NULL,
    success BOOLEAN NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dash_login_ip_time ON dashboard_login_attempts (ip, attempted_at DESC);
CREATE INDEX IF NOT EXISTS idx_dash_login_time ON dashboard_login_attempts (attempted_at DESC);
CREATE TABLE IF NOT EXISTS owner_action_requests (
    id UUID PRIMARY KEY,
    action VARCHAR(60) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    applied_at TIMESTAMPTZ,
    error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_owner_action_status ON owner_action_requests (status, requested_at);
`;

async function ensureDashboardSchema() {
    if (!schemaPromise) {
        schemaPromise = getPool()
            .query(DASHBOARD_SCHEMA_SQL)
            .catch((err) => {
                schemaPromise = null; // retry on next request
                throw err;
            });
    }
    return schemaPromise;
}

async function queryRead(sql, params = []) {
    const res = await getPool().query(sql, params);
    res._source = "primary";
    return res;
}

async function queryWrite(sql, params = []) {
    await ensureDashboardSchema();
    return getPool().query(sql, params);
}

/** Runs fn(client) inside BEGIN/COMMIT; rolls back on any error. */
async function runTx(fn) {
    await ensureDashboardSchema();
    const client = await getPool().connect();
    try {
        await client.query("BEGIN");
        const out = await fn(client);
        await client.query("COMMIT");
        return out;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

async function getDbStatus() {
    const started = Date.now();
    try {
        await getPool().query("SELECT 1");
        return { online: true, latency_ms: Date.now() - started };
    } catch (err) {
        return { online: false, error: err.message };
    }
}

module.exports = {
    getPool,
    ensureDashboardSchema,
    queryRead,
    queryWrite,
    runTx,
    getDbStatus,
};
