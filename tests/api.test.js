/**
 * Behaviour tests for the dashboard API against a REAL PostgreSQL.
 * Run: TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/dbname npm test
 * (Skipped when TEST_DATABASE_URL is not set. Never point this at production — it creates tables.)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const DB = process.env.TEST_DATABASE_URL;
// These tests DROP and recreate bills, garments, shop_expenses... Never let them near the shop's real cloud database:
// only a database on this machine, unless ALLOW_REMOTE_TEST_DB=1 is set on purpose for a throwaway cloud branch.
function isLocalDb(url) {
    try { return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname); } catch (_) { return false; }
}
if (DB && !isLocalDb(DB) && process.env.ALLOW_REMOTE_TEST_DB !== "1") {
    throw new Error("TEST_DATABASE_URL must point at a local throwaway database: these tests drop the bills/garments tables.");
}
const skip = !DB && "TEST_DATABASE_URL not set";

function mockReq({ method = "GET", query = {}, body = undefined, cookie = "", ip = "10.0.0.1", host = "dash.test", origin } = {}) {
    return { method, query, body, headers: { cookie, host, "x-real-ip": ip, ...(origin ? { origin } : {}) }, socket: {} };
}
function mockRes() {
    const r = { statusCode: 200, headers: {}, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.send = (b) => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
    return r;
}
const cookieFrom = (res) => String(res.headers["set-cookie"] || "").split(";")[0];

let auth, finance, bills, health, pool;

test.before(async () => {
    if (skip) return;
    process.env.PRIMARY_DATABASE_URL = DB;
    process.env.PGOPTIONS = "-c timezone=GMT"; // the cloud database runs on GMT
    process.env.SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    process.env.DASHBOARD_PASSWORD = "correct-horse-1";
    const db = require("../lib/db");
    pool = db.getPool();
    await pool.query(`
        DROP TABLE IF EXISTS dashboard_auth, dashboard_login_attempts, owner_action_requests, bills, bill_items, shop_expenses, garments, sync_state CASCADE;
        CREATE TABLE bills (id BIGSERIAL PRIMARY KEY, bill_no TEXT UNIQUE, grand_total NUMERIC DEFAULT 0, total_gst NUMERIC DEFAULT 0,
            total_cost NUMERIC DEFAULT 0, profit_method TEXT DEFAULT '', status TEXT DEFAULT 'COMPLETED', created_at TIMESTAMP DEFAULT now());
        CREATE TABLE bill_items (id BIGSERIAL PRIMARY KEY, bill_id BIGINT, unit_cost NUMERIC DEFAULT 0, qty NUMERIC DEFAULT 1);
        CREATE TABLE shop_expenses (id BIGSERIAL PRIMARY KEY, amount NUMERIC);
        CREATE TABLE garments (id BIGSERIAL PRIMARY KEY, updated_at TIMESTAMP DEFAULT now());
    `);
    auth = require("../api/auth");
    finance = require("../api/finance");
    bills = require("../api/bills");
    health = require("../api/health");
});

test.after(async () => { if (pool) await pool.end(); });

async function login(password = "correct-horse-1", ip = "10.0.0.1") {
    const res = mockRes();
    await auth(mockReq({ method: "POST", query: { action: "login" }, body: { password }, ip }), res);
    return res;
}

test("finance API rejects requests without a session", { skip }, async () => {
    const res = mockRes();
    await finance(mockReq({ query: { action: "summary" } }), res);
    assert.equal(res.statusCode, 401);
    const del = mockRes();
    await finance(mockReq({ method: "POST", query: { action: "deleteExpense" }, body: { id: 1 } }), del);
    assert.equal(del.statusCode, 401);
});

test("bills API rejects requests without a session and never accepts POST", { skip }, async () => {
    const res = mockRes();
    await bills(mockReq({ query: { id: 1 } }), res);
    assert.equal(res.statusCode, 401);
    const ok = await login();
    const post = mockRes();
    await bills(mockReq({ method: "POST", cookie: cookieFrom(ok), body: { action: "return" } }), post);
    assert.equal(post.statusCode, 405);
});

test("login seeds from env, issues a cookie that works, wrong password fails", { skip }, async () => {
    const bad = await login("nope", "10.0.0.9");
    assert.equal(bad.statusCode, 401);
    const ok = await login();
    assert.equal(ok.statusCode, 200);
    const res = mockRes();
    await finance(mockReq({ query: { action: "pulse" }, cookie: cookieFrom(ok) }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
});

test("forged or tampered cookies are rejected", { skip }, async () => {
    const forgedData = Buffer.from(JSON.stringify({ role: "owner", v: 1, exp: Date.now() / 1000 + 9999 })).toString("base64url");
    const oldSecretSig = crypto.createHmac("sha256", "agm-grooms-gallery-owner-suite-secret-v70").update(forgedData).digest("base64url");
    const res = mockRes();
    await finance(mockReq({ query: { action: "summary" }, cookie: `agm_owner_session=${forgedData}.${oldSecretSig}` }), res);
    assert.equal(res.statusCode, 401);
});

test("brute force is locked out after 5 failures per IP", { skip }, async () => {
    for (let i = 0; i < 5; i++) await login("wrong-" + i, "10.9.9.9");
    const blocked = await login("correct-horse-1", "10.9.9.9");
    assert.equal(blocked.statusCode, 429);
});

test("many tries at the same moment do not get past the limit", { skip }, async () => {
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => login("guess-" + i, "10.8.8.8")));
    assert.ok(all.filter((r) => r.statusCode === 401).length <= 5);
    assert.ok(all.filter((r) => r.statusCode === 429).length >= 25);
    assert.equal((await login("correct-horse-1", "10.8.8.7")).statusCode, 200, "another place can still sign in");
});

test("a new password needs 8 characters; a wrong custom date is not an error", { skip }, async () => {
    const c = cookieFrom(await login("correct-horse-1", "10.0.0.4"));
    const r = mockRes();
    await auth(mockReq({ method: "POST", query: { action: "changePassword" }, body: { currentPassword: "correct-horse-1", newPassword: "short12" }, cookie: c, ip: "10.0.0.4" }), r);
    assert.equal(r.statusCode, 400);
    const { getPeriodBounds } = require("../lib/dates");
    assert.equal(getPeriodBounds("custom", "2026-02-31", "").label, "All Time");
    assert.equal(getPeriodBounds("custom", "2026-12-01", "2026-12-05").end, "2026-12-05");
});

test("customer receipt page: needs a signed link, says when a bill is cancelled, never shows a technical error", { skip }, async () => {
    process.env.RECEIPT_SIGN_SECRET = "r".repeat(40);
    delete require.cache[require.resolve("../api/receipt")];
    const receipt = require("../api/receipt");
    const sig = (n) => crypto.createHmac("sha256", "r".repeat(40)).update(n).digest("hex").slice(0, 24);
    const open = async (bill, s) => { const r = mockRes(); await receipt(mockReq({ query: { bill, sig: s } }), r); return r; };
    assert.equal((await open("INV-77", "0".repeat(24))).statusCode, 403);
    const broken = await open("INV-77", sig("INV-77")); // store_settings does not exist here
    assert.equal(broken.statusCode, 500);
    assert.doesNotMatch(String(broken.body), /relation|store_settings/);
    await pool.query("CREATE TABLE IF NOT EXISTS store_settings (id INT PRIMARY KEY, store_name TEXT)");
    await pool.query("INSERT INTO bills (bill_no, grand_total, status) VALUES ('INV-77', 100, 'CANCELLED') ON CONFLICT DO NOTHING");
    assert.match((await open("INV-77", sig("INV-77"))).body, /This bill was cancelled/);
    await pool.query("DELETE FROM bills WHERE bill_no = 'INV-77'; DROP TABLE store_settings");
});

test("destructive actions are refused; allowed owner actions are queued, not applied", { skip }, async () => {
    const c = cookieFrom(await login());
    for (const action of ["deleteExpense", "deleteStaff", "deletePayable", "editExpense", "addExpense"]) {
        const r = mockRes();
        await finance(mockReq({ method: "POST", query: { action }, body: { id: 1 }, cookie: c }), r);
        assert.equal(r.statusCode, 410, action);
    }
    const q = mockRes();
    await finance(mockReq({ method: "POST", query: { action: "paySalary" }, body: { staff_id: 3, month: "2026-12", amount: 12000 }, cookie: c }), q);
    assert.equal(q.statusCode, 202);
    const row = await pool.query("SELECT action, payload, status FROM owner_action_requests WHERE id = $1", [q.body.request_id]);
    assert.equal(row.rows[0].status, "PENDING");
    assert.equal(row.rows[0].payload.amount, 12000);
    const badAmt = mockRes();
    await finance(mockReq({ method: "POST", query: { action: "paySalary" }, body: { staff_id: 3, month: "2026-12", amount: -5 }, cookie: c }), badAmt);
    assert.equal(badAmt.statusCode, 400);
});

test("cross-site POST is refused", { skip }, async () => {
    const c = cookieFrom(await login());
    const r = mockRes();
    await finance(mockReq({ method: "POST", query: { action: "markExpensePaid" }, body: { id: 1 }, cookie: c, origin: "https://evil.example" }), r);
    assert.equal(r.statusCode, 403);
});

test("changing the password signs out other sessions", { skip }, async () => {
    const other = cookieFrom(await login("correct-horse-1", "10.0.0.2"));
    const mine = cookieFrom(await login("correct-horse-1", "10.0.0.3"));
    const ch = mockRes();
    await auth(mockReq({ method: "POST", query: { action: "changePassword" }, body: { currentPassword: "correct-horse-1", newPassword: "new-password-22" }, cookie: mine, ip: "10.0.0.3" }), ch);
    assert.equal(ch.statusCode, 200, JSON.stringify(ch.body));
    require("../lib/auth")._resetVersionCache();
    const r = mockRes();
    await finance(mockReq({ query: { action: "pulse" }, cookie: other }), r);
    assert.equal(r.statusCode, 401);
    const r2 = mockRes();
    await finance(mockReq({ query: { action: "pulse" }, cookie: cookieFrom(ch) }), r2);
    assert.equal(r2.statusCode, 200);
});

test("public health shows only up/down", { skip }, async () => {
    const r = mockRes();
    await health(mockReq(), r);
    assert.deepEqual(Object.keys(r.body), ["ok"]);
});

test("profit uses the bill's snapshotted cost, not today's catalogue cost", { skip }, async () => {
    const c = cookieFrom(await login("new-password-22", "10.0.0.4"));
    await pool.query("INSERT INTO bills (bill_no, grand_total, total_gst, total_cost, profit_method) VALUES ('T1', 1050, 50, 600, 'EXACT_COGS'), ('T2', 525, 25, 0, 'FLOOR_25')");
    await pool.query("INSERT INTO bill_items (bill_id, unit_cost, qty) SELECT id, 375, 1 FROM bills WHERE bill_no='T2'");
    const r = mockRes();
    await finance(mockReq({ query: { action: "summary", period: "all" }, cookie: c }), r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.summary.total_cost_lines, 975);
    assert.equal(r.body.summary.estimated_cost_revenue, 525);
});

test("a bill made just after midnight in India counts as today", { skip }, async () => {
    const c = cookieFrom(await login("new-password-22", "10.0.0.5"));
    const today = async () => {
        const r = mockRes();
        await finance(mockReq({ query: { action: "summary", period: "all" }, cookie: c }), r);
        assert.equal(r.statusCode, 200, JSON.stringify(r.body));
        return r.body.summary;
    };
    await pool.query("ALTER TABLE bills ADD COLUMN IF NOT EXISTS customer_phone TEXT, ADD COLUMN IF NOT EXISTS customer_name TEXT, ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0");
    const before = await today();
    await pool.query("INSERT INTO bills (bill_no, grand_total, total_cost, created_at) VALUES ('T3', 1000, 600, (now() AT TIME ZONE 'Asia/Kolkata')::date + time '00:30')");
    const after = await today();
    assert.equal(after.today_bills - before.today_bills, 1);
    assert.equal(after.today_revenue - before.today_revenue, 1000);
});

test("no built-in PIN: sign-in stays closed until a password is set", { skip }, async () => {
    const lib = require("../lib/auth");
    const saved = { ...process.env };
    const reset = async () => { await pool.query("DELETE FROM dashboard_auth"); lib._resetVersionCache(); };
    try {
        delete process.env.SESSION_SECRET;
        delete process.env.DASHBOARD_PASSWORD;
        delete process.env.OWNER_PIN;
        await reset();
        assert.equal((await login("12340", "10.0.0.6")).statusCode, 503);
        process.env.OWNER_PIN = "12340"; // the published PIN is refused even when set on purpose
        await reset();
        assert.equal((await login("12340", "10.0.0.6")).statusCode, 503);
        const closed = mockRes();
        await finance(mockReq({ query: { action: "pulse" } }), closed);
        assert.equal(closed.statusCode, 401);

        process.env.DASHBOARD_PASSWORD = "strong-password-33";
        await reset();
        assert.equal((await login("12340", "10.0.0.6")).statusCode, 401);
        const ok = await login("strong-password-33", "10.0.0.6");
        assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
        const open = mockRes();
        await finance(mockReq({ query: { action: "pulse" }, cookie: cookieFrom(ok) }), open);
        assert.equal(open.statusCode, 200);
        const back = mockRes();
        await auth(mockReq({ method: "POST", query: { action: "changePassword" }, body: { currentPassword: "strong-password-33", newPassword: "12340" }, cookie: cookieFrom(ok), ip: "10.0.0.6" }), back);
        assert.equal(back.statusCode, 400);
    } finally {
        for (const k of ["SESSION_SECRET", "DASHBOARD_PASSWORD", "OWNER_PIN"]) {
            if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
        }
    }
});
