/**
 * AGM Online Owner Dashboard — database layer (v3.2).
 *
 * Rules:
 *  - Neon is the shop's data (PRIMARY_DATABASE_URL / DATABASE_URL / POSTGRES_URL). Sign-in, passwords and owner
 *    requests use Neon only.
 *  - Supabase (SUPABASE_DATABASE_URL, optional) is the second copy the shop PC writes. It is only ever READ, inside
 *    READ ONLY transactions, and only while Neon cannot be reached. One answer never mixes the two (consistentRead).
 *  - The shop desktop app OWNS the shared schema (bills, garments, expenses ...). This dashboard never
 *    creates or alters shared tables; it only creates its own small tables (see DASHBOARD_SCHEMA_SQL).
 *  - TLS certificates are verified.
 */
const { AsyncLocalStorage } = require("async_hooks");
const { Pool, types: pgTypes } = require("pg");
const SUPABASE_CA = require("./supabase_ca");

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
let copyPool = null;
let neonDownUntil = 0;
const NEON_RETRY_MS = 30 * 1000;
const readScope = new AsyncLocalStorage();
let schemaPromise = null;

function getDatabaseUrl() {
    return String(process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL || "").trim();
}

function getCopyUrl() {
    const url = String(process.env.SUPABASE_DATABASE_URL || process.env.SECONDARY_DATABASE_URL || "").trim();
    return /^postgres(ql)?:\/\//i.test(url) && url !== getDatabaseUrl() ? url : "";
}

function buildPool(connStr, { copy = false } = {}) {
    const isLocal = /(^|@|\/\/)(127\.0\.0\.1|localhost)(:|\/)/.test(connStr);
    let clean = connStr;
    let ca;
    if (!isLocal) {
        try {
            const u = new URL(connStr);
            // ssl options are passed explicitly below; drop libpq params that pg would reinterpret.
            u.searchParams.delete("sslmode");
            u.searchParams.delete("uselibpqcompat");
            u.searchParams.delete("channel_binding");
            clean = u.toString();
            if (/\.supabase\.(co|com)$/i.test(u.hostname)) ca = SUPABASE_CA;
        } catch (_) {}
    }
    const p = new Pool({
        connectionString: clean,
        types: shopTypes,
        ssl: isLocal ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
        max: copy ? 3 : 5,
        idleTimeoutMillis: 20000,
        // With a second copy to turn to, do not keep the owner waiting as long for Neon.
        connectionTimeoutMillis: !copy && getCopyUrl() ? 6000 : 10000,
        ...(copy ? {} : { statement_timeout: 15000 }), // the copy sets it per transaction: poolers may refuse it here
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

/** The database could not be reached or is shut (not: a wrong password, a missing table or a bad query). */
function isUnreachable(err) {
    if (!err) return false;
    if (err.neonDown) return true;
    const code = String(err.code || "");
    const text = String(err.message || "");
    if (["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"].includes(code)) return true;
    if (/^08|^57P0[123]$|^53[34]00$/.test(code)) return true;
    if (/timeout exceeded when trying to connect|connection terminated|query read timeout/i.test(text)) return true;
    return /quota|endpoint (is|has been) (disabled|suspended)/i.test(text); // Neon's plan limit used up
}

/** Neon only. After a failed try the next 30 seconds fail at once instead of waiting again (when there is a copy). */
async function onNeon(fn) {
    if (getCopyUrl() && Date.now() < neonDownUntil) throw Object.assign(new Error("The main database (Neon) cannot be reached."), { neonDown: true });
    try {
        const out = await fn();
        neonDownUntil = 0;
        return out;
    } catch (err) {
        if (isUnreachable(err)) neonDownUntil = Date.now() + NEON_RETRY_MS;
        throw err;
    }
}

const queryPrimary = (sql, params = []) => onNeon(() => getPool().query(sql, params));

/** One read from the second copy. The transaction is READ ONLY, so nothing sent here can change it. */
async function queryCopy(sql, params = []) {
    if (!getCopyUrl()) throw new Error("No second copy is connected.");
    if (!copyPool) copyPool = buildPool(getCopyUrl(), { copy: true });
    const client = await copyPool.connect();
    let broken;
    try {
        await client.query("BEGIN READ ONLY");
        await client.query("SET LOCAL statement_timeout = 15000");
        return await client.query(sql, params);
    } catch (err) {
        broken = isUnreachable(err) ? err : undefined;
        throw err;
    } finally {
        if (!broken) await client.query("ROLLBACK").catch((e) => { broken = e; });
        client.release(broken);
    }
}

async function queryRead(sql, params = []) {
    const scope = readScope.getStore();
    return scope && scope.source === "backup" ? queryCopy(sql, params) : queryPrimary(sql, params);
}

/** Where the answer being built comes from: "primary" (Neon) or "backup" (Supabase). */
const readSource = () => (readScope.getStore() || { source: "primary" }).source;

/**
 * Runs a whole answer against Neon. If Neon cannot be reached, runs all of it again against the second copy,
 * so the figures of one page always come from one database. fn must only read, and must not reply before it is done.
 */
async function consistentRead(fn) {
    try {
        return await readScope.run({ source: "primary" }, fn);
    } catch (err) {
        if (!getCopyUrl() || !isUnreachable(err)) throw err;
        console.error("[db] Neon not reachable, reading the second copy:", err.code || err.message);
        return readScope.run({ source: "backup" }, fn);
    }
}

async function queryWrite(sql, params = []) {
    return onNeon(async () => {
        await ensureDashboardSchema();
        return getPool().query(sql, params);
    });
}

async function getDbStatus() {
    const started = Date.now();
    try {
        await queryPrimary("SELECT 1");
        return { online: true, latency_ms: Date.now() - started };
    } catch (err) {
        return { online: false, error: err.message };
    }
}

const COPY_FACTS = `SELECT (SELECT COUNT(*) FROM bills WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED'))::int AS bills,
    (SELECT MAX(created_at) FROM bills WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')) AS last_bill_at`;

/** What each database holds, for the owner: { connected, online, bills, last_bill_at, saved_at }. */
async function describeDatabase(query) {
    try {
        const facts = (await query(COPY_FACTS)).rows[0];
        const saved = await query("SELECT last_ok_at FROM sync_state WHERE id = 1").catch(() => ({ rows: [] }));
        return { connected: true, online: true, ...facts, saved_at: (saved.rows[0] && saved.rows[0].last_ok_at) || null };
    } catch (err) {
        console.error("[db] database check:", err.code || "", err.message);
        const reason = err.code === "28P01" ? "The password in the link is wrong."
            : err.code === "42P01" ? "It is connected, but the shop's data is not in it yet."
                : isUnreachable(err) ? "It cannot be reached." : "It answered with an error. See the Vercel log.";
        return { connected: true, online: false, reason };
    }
}

async function getCopies() {
    const [neon, supabase] = await Promise.all([
        describeDatabase(queryPrimary),
        getCopyUrl() ? describeDatabase(queryCopy) : { connected: false, online: false },
    ]);
    return { neon, supabase };
}

module.exports = {
    getPool,
    ensureDashboardSchema,
    queryPrimary,
    queryRead,
    queryWrite,
    consistentRead,
    readSource,
    isUnreachable,
    hasCopy: () => Boolean(getCopyUrl()),
    getCopies,
    getDbStatus,
    _resetForTests: async () => {
        const open = [pool, copyPool].filter(Boolean);
        pool = copyPool = schemaPromise = null;
        neonDownUntil = 0;
        await Promise.all(open.map((p) => p.end().catch(() => {})));
    },
};
