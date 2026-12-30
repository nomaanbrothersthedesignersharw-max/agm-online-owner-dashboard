/**
 * The second copy (Supabase) and the reports, against two REAL local databases: TEST_DATABASE_URL plays Neon,
 * TEST_COPY_DATABASE_URL plays Supabase. "Neon is down" = its address stops answering. Never point these at real data.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const crypto = require("crypto");
const { Client } = require("pg");

const DB = process.env.TEST_DATABASE_URL;
const COPY = process.env.TEST_COPY_DATABASE_URL;
for (const url of [DB, COPY]) {
    if (url && !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("These tests only run on local throwaway databases.");
}
const skip = (!DB || !COPY || DB === COPY) && "TEST_DATABASE_URL and TEST_COPY_DATABASE_URL not set";

const mockReq = ({ method = "GET", query = {}, body, cookie = "" } = {}) => ({ method, query, body, headers: { cookie, host: "dash.test", "x-real-ip": "10.1.0.1" }, socket: {} });
async function call(handler, opts) {
    const r = { statusCode: 200, headers: {}, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
    await handler(mockReq(opts), r);
    return r;
}

const SCHEMA = `
    DROP VIEW IF EXISTS agm_sales_adjustments;
    DROP FUNCTION IF EXISTS agm_bill_cost(numeric, numeric, numeric, bigint);
    DROP TABLE IF EXISTS shop_status, shop_messages, dashboard_auth, dashboard_login_attempts, owner_action_requests, bills, bill_items, shop_expenses, garments, sync_state, customers, store_settings, staff_members, returns, return_items CASCADE;
    CREATE TABLE customers (id BIGSERIAL PRIMARY KEY, full_name TEXT);
    CREATE TABLE bills (id BIGSERIAL PRIMARY KEY, bill_no TEXT UNIQUE, printed_bill_no TEXT, customer_id BIGINT, customer_name TEXT, customer_phone TEXT, payment_mode TEXT, subtotal NUMERIC DEFAULT 0, discount_amount NUMERIC DEFAULT 0,
        grand_total NUMERIC DEFAULT 0, total_gst NUMERIC DEFAULT 0, cgst_amount NUMERIC DEFAULT 0, sgst_amount NUMERIC DEFAULT 0, total_cost NUMERIC DEFAULT 0, credit_note_amount NUMERIC DEFAULT 0, profit_method TEXT DEFAULT '', status TEXT DEFAULT 'COMPLETED',
        created_at TIMESTAMP DEFAULT (now() AT TIME ZONE 'Asia/Kolkata'));
    CREATE TABLE bill_items (id BIGSERIAL PRIMARY KEY, bill_id BIGINT, garment_id BIGINT, garment_name TEXT, category TEXT, item_type TEXT, uom TEXT, qty NUMERIC DEFAULT 1, unit_cost NUMERIC DEFAULT 0, line_total NUMERIC DEFAULT 0, taxable_value NUMERIC DEFAULT 0, line_discount NUMERIC DEFAULT 0);
    CREATE TABLE garments (id BIGSERIAL PRIMARY KEY, sku TEXT, name TEXT, colour TEXT, category TEXT, item_type TEXT, uom TEXT, rack_location TEXT, stock_qty NUMERIC DEFAULT 0, min_stock_alert NUMERIC DEFAULT 0, cost_price NUMERIC DEFAULT 0, selling_price NUMERIC DEFAULT 0, active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT now(), updated_at TIMESTAMP DEFAULT now());
    CREATE TABLE shop_expenses (id BIGSERIAL PRIMARY KEY, amount NUMERIC);
    CREATE TABLE store_settings (id INT PRIMARY KEY, store_name TEXT, owner_pin_hash TEXT, shop_cost_cipher TEXT);
    CREATE TABLE staff_members (id BIGSERIAL PRIMARY KEY, full_name TEXT, active BOOLEAN DEFAULT TRUE);
    CREATE TABLE returns (id BIGSERIAL PRIMARY KEY, original_bill_id BIGINT, created_at TIMESTAMP DEFAULT now());
    CREATE TABLE return_items (id BIGSERIAL PRIMARY KEY, return_id BIGINT, garment_id BIGINT, refund_line_total NUMERIC);
    CREATE TABLE sync_state (id SMALLINT PRIMARY KEY, last_ok_at TIMESTAMPTZ, last_error TEXT, pending INT DEFAULT 0);
    INSERT INTO store_settings VALUES (1, 'Test Shop', 'aa:bb', 'SECRETCODE');
    INSERT INTO sync_state VALUES (1, now(), '', 0);`;

/** A door in front of the "Neon" test database that can be shut. */
function makeDoor(target) {
    const to = new URL(target);
    const open = new Set();
    let shut = false;
    const server = net.createServer((a) => {
        if (shut) return a.destroy();
        const b = net.connect(Number(to.port || 5432), to.hostname);
        for (const s of [a, b]) { open.add(s); s.on("error", () => {}); s.on("close", () => { a.destroy(); b.destroy(); open.delete(s); }); }
        a.pipe(b); b.pipe(a);
    });
    return { server, listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))), shut: () => { shut = true; for (const s of open) s.destroy(); }, reopen: () => { shut = false; } };
}

let neon, copy, door, api, lib, cookie;
const saved = { ...process.env };

test.before(async () => {
    if (skip) return;
    neon = new Client(DB); copy = new Client(COPY);
    await neon.connect(); await copy.connect();
    await neon.query(SCHEMA); await copy.query(SCHEMA);
    for (const c of [neon, copy]) await c.query("INSERT INTO customers (full_name) VALUES ('Asha'); INSERT INTO bills (bill_no, customer_id, subtotal, discount_amount, grand_total, total_cost) VALUES ('INV-1', 1, 1000, 100, 900, 500)");
    await neon.query("INSERT INTO bills (bill_no, customer_name, subtotal, discount_amount, grand_total, total_gst, total_cost) VALUES ('INV-2', 'Walk-in Customer', 2000, 600, 1470, 70, 1000)");
    door = makeDoor(DB);
    const u = new URL(DB); u.hostname = "127.0.0.1"; u.port = String(await door.listen());
    Object.assign(process.env, { PRIMARY_DATABASE_URL: u.toString(), SUPABASE_DATABASE_URL: COPY, SESSION_SECRET: crypto.randomBytes(32).toString("hex"), DASHBOARD_PASSWORD: "correct-horse-1" });
    lib = require("../lib/db");
    api = Object.fromEntries(["auth", "finance", "bootstrap", "bills", "reports", "health", "status", "messages"].map((n) => [n, require(`../api/${n}`)]));
    const r = await call(api.auth, { method: "POST", query: { action: "login" }, body: { password: "correct-horse-1" } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    cookie = String(r.headers["set-cookie"]).split(";")[0];
});
test.after(async () => {
    if (skip) return;
    await lib._resetForTests();
    door.shut(); door.server.close();
    const clean = SCHEMA.slice(0, SCHEMA.indexOf("CREATE TABLE")); // the other tests use the same database
    await neon.query(clean); await copy.query(clean);
    await neon.end(); await copy.end();
    for (const k of ["PRIMARY_DATABASE_URL", "SUPABASE_DATABASE_URL", "SESSION_SECRET", "DASHBOARD_PASSWORD"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

test("reports: profit % by day and customer follow the shop's rules", { skip }, async () => {
    const r = await call(api.reports, { query: { period: "all" }, cookie });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const { total, days, customers } = r.body.profit;
    assert.deepEqual([total.bills, total.sales, total.cost, total.profit, total.margin, total.discount_pct], [2, 2300, 1500, 800, 34.8, 23.3]);
    assert.equal(days.length, 1);
    assert.deepEqual(customers.map((c) => [c.name, c.profit]), [["Asha", 400], ["Walk-in customers", 400]]);
    assert.equal(r.body.people, null, "no salesperson columns yet: says so instead of showing zeros");
    const s = await call(api.finance, { query: { action: "summary" }, cookie });
    assert.equal(s.body.summary.gross_profit_total, total.profit);
    assert.equal((await call(api.reports, {})).statusCode, 401);
});

test("reports: salespeople and cloth codes appear once the shop PC sends them", { skip }, async () => {
    await neon.query(`ALTER TABLE bill_items ADD COLUMN sales_code TEXT, ADD COLUMN sales_name TEXT; ALTER TABLE staff_members ADD COLUMN staff_code TEXT; ALTER TABLE garments ADD COLUMN tag_code TEXT;
        INSERT INTO staff_members (full_name, staff_code) VALUES ('Person One', '01'), ('Person Two', '02');
        INSERT INTO bill_items (bill_id, garment_id, garment_name, uom, qty, unit_cost, line_total, taxable_value, line_discount, sales_code, sales_name)
            VALUES (1, 1, 'Linen', 'Meters', 2.5, 200, 900, 900, 100, '01', 'Person One'), (2, 2, 'Cotton', 'Meters', 4, 250, 1470, 1400, 600, NULL, NULL);
        INSERT INTO returns (original_bill_id) VALUES (1); INSERT INTO return_items (return_id, garment_id, refund_line_total) VALUES (1, 1, 300);
        INSERT INTO garments (sku, tag_code, name, uom, rack_location, stock_qty, min_stock_alert, created_at) VALUES
            ('A', '10001', 'Finished cloth', 'Meters', 'R1', 0, 0, now()), ('B', '10002', 'Low cloth', 'Meters', 'R1', 3, 0, now()), ('C', '10003', 'Old cloth', 'Meters', 'R1', 50, 5, now() - interval '90 days'),
            ('D', NULL, 'Typed on a bill', 'Meters', 'CUSTOM', 0, 0, now()), ('E', '10004', 'Plenty', 'Meters', 'R1', 40, 5, now())`);
    require("../lib/shop_rules")._resetFeatures();
    const r = await call(api.reports, { query: { period: "today" }, cookie });
    assert.deepEqual(r.body.people.map((p) => [p.code, p.name, p.bills, p.metres, p.sales, p.returned, p.net]), [["01", "Person One", 1, 2.5, 900, 300, 600], ["02", "Person Two", 0, 0, 0, 0, 0], ["", "General (no salesperson)", 1, 4, 1400, 0, 1400]]);
    const { finished, low, old } = r.body.stock;
    assert.deepEqual([finished, low, old].map((l) => l.map((g) => g.code)), [["10001"], ["10002"], ["10003"]]);
    const boot = await call(api.bootstrap, { cookie });
    assert.equal(boot.body.kpis.low_stock_count, 2, "a cloth typed on one bill is not finished stock");
});

test("the settings answer never carries the PIN hash or the cost code", { skip }, async () => {
    const r = await call(api.finance, { query: { action: "businessSettings" }, cookie });
    assert.equal(r.body.settings.store_name, "Test Shop");
    assert.doesNotMatch(JSON.stringify(r.body), /aa:bb|SECRETCODE/);
});

test("a bill cannot be sent from the dashboard: the shop program does not take one", { skip }, async () => {
    assert.equal((await call(api.finance, { method: "POST", query: { action: "addManualBill" }, body: { grand_total: 5 }, cookie })).statusCode, 410);
});

test("the owner sees what each database holds", { skip }, async () => {
    const { copies } = (await call(api.health, { cookie })).body;
    assert.deepEqual([copies.neon.online, copies.neon.bills, copies.supabase.online, copies.supabase.bills], [true, 2, true, 1]);
});

test("a broken query is an error, not a reason to show the second copy", { skip }, async () => {
    await assert.rejects(lib.consistentRead(() => lib.queryRead("SELECT * FROM no_such_table")), { code: "42P01" });
    assert.equal(lib.isUnreachable({ code: "28P01", message: "password authentication failed" }), false);
});

test("is everything working: real shop status, and sign-in is needed", { skip }, async () => {
    assert.equal((await call(api.status, {})).statusCode, 401);
    const card = (r, id) => r.body.cards.find((c) => c.id === id);
    let r = await call(api.status, { cookie });
    assert.deepEqual([r.statusCode, r.body.state, card(r, "neon").state, card(r, "pc").state], [200, "wait", "good", "wait"], "no shop_status table yet");
    assert.equal((await call(api.finance, { query: { action: "pulse" }, cookie })).body.sync.heard_at, null);
    await neon.query("CREATE TABLE shop_status (id SMALLINT PRIMARY KEY, info JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await neon.query("INSERT INTO shop_status VALUES (1, $1)", [JSON.stringify({ checks: [{ id: "database", state: "good", text: "Working. 2 bills." }], whatsapp: { days: [], not_sent: [], not_sent_total: 0, last_sent_at: null }, sync: { pending: 0 } })]);
    r = await call(api.status, { cookie });
    assert.deepEqual([card(r, "pc").badge, card(r, "database").text, card(r, "whatsapp").numbers.today.sent], ["Connected", "Working. 2 bills.", 0]);
    assert.ok((await call(api.finance, { query: { action: "pulse" }, cookie })).body.sync.heard_at);
});

test("messages: the days add up to the bills, days before the record are not called unsent, and nothing private is sent", { skip }, async () => {
    assert.equal((await call(api.messages, {})).statusCode, 401);
    assert.equal((await call(api.messages, { cookie })).body.ready, false, "the shop PC does not send them yet");
    await neon.query(`CREATE TABLE shop_messages (id BIGINT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', bill_no TEXT NOT NULL DEFAULT '', to_last4 TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, no_file BOOLEAN NOT NULL DEFAULT FALSE,
            tries INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
        CREATE TEMP TABLE keep AS SELECT id FROM bills; UPDATE bills SET created_at = created_at - interval '400 days';
        INSERT INTO bills (bill_no, customer_name, customer_phone, status, created_at) VALUES ('M-1', 'Asha', '9812345671', 'COMPLETED', '2026-11-20 12:00'), ('M-2', 'Bilal', '+91 98123 45672', 'COMPLETED', '2026-11-20 23:50'), ('M-3', 'Chand', '9812345673', 'COMPLETED', '2026-11-20 13:00'),
            ('M-4', 'Walk-in', '', 'COMPLETED', '2026-11-20 14:00'), ('M-5', 'Dev', '9812345675', 'VOID', '2026-11-20 15:00'), ('M-0', 'Old', '9812345670', 'COMPLETED', '2026-11-02 12:00');
        INSERT INTO shop_messages (id, kind, title, bill_no, to_last4, state, created_at, sent_at) VALUES (1, 'BILL', 'Bill', 'M-1', '5671', 'sent', '2026-11-20 12:01+05:30', '2026-11-20 12:02+05:30'), (2, 'BILL', 'Bill', 'M-1', '5671', 'sent', '2026-11-20 12:05+05:30', '2026-11-20 12:05+05:30'),
            (3, 'BILL', 'Bill', 'M-2', '5672', 'waiting', '2026-11-20 23:51+05:30', NULL), (4, 'OWNER', 'Daily report', '', '0001', 'sent', '2026-11-20 22:30+05:30', '2026-11-20 22:30+05:30'), (5, 'OWNER', 'Daily report', '', '0001', 'sent', '2026-11-20 22:40+05:30', '2026-11-20 22:40+05:30'),
            (6, 'SAVE_NUMBER', 'x', '', '5671', 'sent', '2026-11-20 12:07+05:30', '2026-11-20 12:07+05:30')`);
    await neon.query("UPDATE shop_status SET info = jsonb_set(info, '{whatsapp,record_from}', '\"2026-11-10\"')");
    const r = (await call(api.messages, { query: { month: "2026-11" }, cookie })).body;
    assert.deepEqual(r.days, [{ day: "2026-11-20", bills: 4, sent: 1, waiting: 1, missed: 1, nonumber: 1, known: true }, { day: "2026-11-02", bills: 1, sent: 0, waiting: 0, missed: 1, nonumber: 0, known: false }]);
    assert.deepEqual([r.owner.length, r.owner[0].sent, r.owner[0].to_last4, r.others], [1, 2, "0001", { SAVE_NUMBER: 1 }]);
    const d = (await call(api.messages, { query: { day: "2026-11-20" }, cookie })).body;
    assert.deepEqual(d.bills.map((b) => [b.bill_no, b.state, b.times]), [["M-2", "waiting", 0], ["M-4", "nonumber", 0], ["M-3", "none", 0], ["M-1", "sent", 2]]);
    assert.doesNotMatch(JSON.stringify([r, d]), /98123/, "no mobile number leaves the server");
    for (const bad of [{ month: "2026-13" }, { day: "2026-11-20'; --" }]) assert.equal((await call(api.messages, { query: bad, cookie })).statusCode, 400);
    assert.equal((await call(api.messages, { method: "POST", cookie })).statusCode, 405);
    await neon.query("DELETE FROM bills WHERE bill_no LIKE 'M-%'; UPDATE bills SET created_at = created_at + interval '400 days'; DROP TABLE keep");
});

test("Neon down: every page is read from Supabase, marked as the copy, and nothing can be changed", { skip }, async () => {
    // Half way through one answer Neon goes away: the whole answer must come from the copy, not a mix.
    let runs = 0;
    const mixed = await lib.consistentRead(async () => {
        runs++;
        const a = (await lib.queryRead("SELECT COUNT(*)::int AS n FROM bills")).rows[0].n;
        if (runs === 1) door.shut();
        const b = (await lib.queryRead("SELECT COUNT(*)::int AS n FROM bills")).rows[0].n;
        return { a, b, source: lib.readSource() };
    });
    assert.deepEqual(mixed, { a: 1, b: 1, source: "backup" });

    require("../lib/auth")._resetVersionCache(); // a fresh server that has never seen Neon
    for (const [name, query] of [["bootstrap", {}], ["finance", {}], ["finance", { action: "pulse" }], ["finance", { action: "biAnalytics" }], ["reports", { period: "all" }]]) {
        const r = await call(api[name], { query, cookie });
        assert.equal(r.statusCode, 200, name + JSON.stringify(r.body));
        assert.equal(r.body.db_source, "backup", name);
    }
    assert.equal((await call(api.bootstrap, { cookie })).body.recent_bills.length, 1);
    assert.equal((await call(api.bills, { query: { id: "1" }, cookie })).body.bill.bill_no, "INV-1");
    assert.equal((await call(api.auth, { cookie })).body.authenticated, true);

    const forged = cookie.slice(0, -3) + "abc";
    assert.equal((await call(api.bootstrap, { cookie: forged })).statusCode, 401);
    assert.notEqual((await call(api.bootstrap, {})).statusCode, 200);
    assert.equal((await call(api.auth, { method: "POST", query: { action: "login" }, body: { password: "correct-horse-1" } })).statusCode, 503);
    assert.equal((await call(api.finance, { method: "POST", query: { action: "markExpensePaid" }, body: { id: 1 }, cookie })).statusCode, 503);
    const health = (await call(api.status, { cookie })).body;
    assert.equal(health.state, "bad");
    assert.deepEqual(health.cards.filter((c) => ["neon", "supabase", "pc"].includes(c.id)).map((c) => c.state), ["wait", "bad", "good"]);
});

test("the second copy cannot be written to", { skip }, async () => {
    await assert.rejects(lib.consistentRead(() => lib.queryRead("DELETE FROM bills")), { code: "25006" });
    assert.equal((await copy.query("SELECT COUNT(*)::int AS n FROM bills")).rows[0].n, 1);
    const own = await copy.query("SELECT to_regclass('dashboard_auth') AS a, to_regclass('owner_action_requests') AS b");
    assert.deepEqual(own.rows[0], { a: null, b: null }, "the dashboard makes no tables there");
});

test("Neon back: the page returns to it by itself", { skip }, async () => {
    door.reopen();
    const now = Date.now;
    Date.now = () => now() + 31000; // the 30 second pause is over
    try {
        const r = await call(api.finance, { query: { action: "pulse" }, cookie });
        assert.equal(r.statusCode, 200, JSON.stringify(r.body));
        assert.equal(r.body.db_source, "primary");
        assert.equal(r.body.pulse.bills, 2);
    } finally { Date.now = now; }
});

test("Supabase is checked against its own certificate; without a link there is no copy", { skip }, async () => {
    const { X509Certificate } = require("crypto");
    assert.match(new X509Certificate(require("../lib/supabase_ca")).subject, /Supabase Root 2021 CA/);
    const link = process.env.SUPABASE_DATABASE_URL;
    delete process.env.SUPABASE_DATABASE_URL;
    try {
        assert.equal(lib.hasCopy(), false);
        const down = Object.assign(new Error("x"), { code: "ECONNREFUSED" });
        await assert.rejects(lib.consistentRead(() => Promise.reject(down)), { code: "ECONNREFUSED" });
    } finally { process.env.SUPABASE_DATABASE_URL = link; }
});
