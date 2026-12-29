/**
 * Read-only reports for the owner, by the same rules as the shop program (its Salespeople, Stock & Sales and
 * Finished cloth pages): sales of each salesperson, profit % by day and by customer, and cloth to buy or move.
 */
const { queryRead, consistentRead, readSource, isUnreachable } = require("../lib/db");
const { requireAuth } = require("../lib/auth");
const { getPeriodBounds, getISTDateString } = require("../lib/dates");
const { LIVE, LOW_LEVEL, ONE_TIME, NOT_SELLING_DAYS, MAX_DISCOUNT_PCT, shopFeatures } = require("../lib/shop_rules");

const paise = (n) => Math.round(Number(n || 0) * 100);
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const MISSING = new Set(["42P01", "42703"]);
const optional = (sql, params) => queryRead(sql, params).then((r) => r.rows, (err) => { if (MISSING.has(err.code)) return []; throw err; });

/** Which person a bill belongs to: their customer record, else the name on the bill, else walk-in. */
function customerKey(r) {
    if (r.customer_id) return { key: `c${r.customer_id}`, name: r.full_name || r.customer_name || "Customer" };
    const name = String(r.customer_name || "").trim().replace(/\s+/g, " ");
    if (!name || /^walk[\s-]?in/i.test(name)) return { key: "walkin", name: "Walk-in customers" };
    return { key: `n${name.toLowerCase()}`, name };
}

const emptySum = () => ({ bills: 0, listed: 0, discount: 0, sales: 0, cost: 0 });
function finish(s) {
    const profit = s.sales - s.cost;
    return { ...s, listed: s.listed / 100, discount: s.discount / 100, sales: s.sales / 100, cost: s.cost / 100, profit: profit / 100, margin: pct(profit, s.sales), discount_pct: pct(s.discount, s.listed) };
}

async function profitReport({ start, end }, has) {
    const who = "b.customer_id, b.customer_name, c.full_name";
    const [bills, returned] = await Promise.all([
        queryRead(
            `SELECT b.created_at::date::text AS day, ${who}, b.subtotal, b.discount_amount,
                    (b.grand_total - COALESCE(b.total_gst, 0) + ${has.credit})::numeric AS net, (${has.cost})::numeric AS cost
               FROM bills b LEFT JOIN customers c ON c.id = b.customer_id
              WHERE ${LIVE} AND b.created_at::date BETWEEN $1::date AND $2::date`, [start, end]).then((r) => r.rows),
        optional(
            `SELECT a.created_at::date::text AS day, a.net, a.cost, ${who}
               FROM agm_sales_adjustments a JOIN bills b ON b.id = a.bill_id LEFT JOIN customers c ON c.id = b.customer_id
              WHERE a.kind = 'RETURN' AND a.created_at::date BETWEEN $1::date AND $2::date`, [start, end]),
    ]);
    const total = emptySum();
    const days = new Map();
    const customers = new Map();
    const pick = (map, key, extra) => map.get(key) || map.set(key, { ...extra, ...emptySum() }).get(key);
    const groups = (r) => {
        const k = customerKey(r);
        const person = pick(customers, k.key, { name: k.name, last_day: r.day });
        if (r.day > person.last_day) person.last_day = r.day;
        return [total, pick(days, r.day, { day: r.day }), person];
    };
    for (const r of bills) {
        const v = { bills: 1, listed: paise(r.subtotal), discount: paise(r.discount_amount), sales: paise(r.net), cost: paise(r.cost) };
        for (const s of groups(r)) for (const f of Object.keys(v)) s[f] += v[f];
    }
    for (const r of returned) for (const s of groups(r)) { s.sales += paise(r.net); s.cost += paise(r.cost); }
    return {
        total: finish(total),
        days: [...days.values()].map(finish).sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 92),
        customers_count: customers.size,
        customers: [...customers.values()].map(finish).sort((a, b) => b.profit - a.profit).slice(0, 100),
    };
}

/** Sales per person: after discount, without GST, returns taken off on the day of the return. null = not recorded yet. */
async function peopleReport({ start, end }, has) {
    if (!has.salespeople) return null;
    const [people, sold, returned] = await Promise.all([
        optional("SELECT staff_code AS code, full_name AS name FROM staff_members WHERE active = TRUE AND staff_code IS NOT NULL"),
        optional(
            `SELECT COALESCE(i.sales_code, '') AS code, MAX(i.sales_name) AS name, COUNT(DISTINCT b.id)::int AS bills,
                    COALESCE(SUM(i.qty) FILTER (WHERE i.item_type = 'fabric' OR i.uom ILIKE 'm%'), 0) AS metres,
                    COALESCE(SUM(i.taxable_value), 0) AS sales, COALESCE(SUM(i.line_discount), 0) AS discount
               FROM bill_items i JOIN bills b ON b.id = i.bill_id
              WHERE ${LIVE} AND b.created_at::date BETWEEN $1::date AND $2::date GROUP BY 1`, [start, end]),
        optional(
            `SELECT COALESCE(s.sales_code, '') AS code, SUM(ri.refund_line_total * CASE WHEN s.line_total > 0 THEN s.taxable_value / s.line_total ELSE 1 END) AS returned
               FROM return_items ri JOIN returns r ON r.id = ri.return_id
               LEFT JOIN LATERAL (SELECT i.sales_code, i.taxable_value, i.line_total FROM bill_items i
                                   WHERE i.bill_id = r.original_bill_id AND i.garment_id = ri.garment_id ORDER BY i.id LIMIT 1) s ON TRUE
              WHERE r.created_at::date BETWEEN $1::date AND $2::date GROUP BY 1`, [start, end]),
    ]);
    const all = new Map(people.map((p) => [p.code, { code: p.code, name: p.name, bills: 0, metres: 0, sales: 0, discount: 0, returned: 0 }]));
    const get = (code, name) => all.get(code) || all.set(code, { code, name: code ? name || `ID ${code}` : "General (no salesperson)", bills: 0, metres: 0, sales: 0, discount: 0, returned: 0 }).get(code);
    for (const r of sold) Object.assign(get(r.code, r.name), { bills: r.bills, metres: Math.round(Number(r.metres) * 100) / 100, sales: paise(r.sales), discount: paise(r.discount) });
    for (const r of returned) get(r.code).returned = paise(r.returned);
    return [...all.values()]
        .map((p) => ({ ...p, sales: p.sales / 100, discount: p.discount / 100, returned: p.returned / 100, net: (p.sales - p.returned) / 100 }))
        .sort((a, b) => (!a.code) - (!b.code) || b.net - a.net);
}

/** Cloth that is finished, nearly finished, or has not sold for 60 days. */
async function stockReport(has) {
    const rows = await optional(
        `SELECT ${has.tagCode ? "COALESCE(g.tag_code, g.sku)" : "g.sku"} AS code, g.name, COALESCE(g.colour, '') AS colour, COALESCE(g.rack_location, '') AS rack, g.stock_qty::float8 AS qty,
                (g.item_type = 'fabric' OR g.uom ILIKE 'm%') AS metres,
                CASE WHEN g.stock_qty <= 0 THEN 'finished' WHEN g.stock_qty <= ${LOW_LEVEL} THEN 'low' ELSE 'old' END AS state,
                $1::date - GREATEST(g.created_at, s.last)::date AS days
           FROM garments g
           LEFT JOIN (SELECT i.garment_id, MAX(b.created_at) AS last FROM bill_items i JOIN bills b ON b.id = i.bill_id WHERE ${LIVE} GROUP BY 1) s ON s.garment_id = g.id
          WHERE g.active AND NOT ${ONE_TIME}
            AND (g.stock_qty <= ${LOW_LEVEL} OR GREATEST(g.created_at, s.last)::date < $1::date - ${NOT_SELLING_DAYS})
          ORDER BY g.stock_qty, g.name, g.id`, [getISTDateString()]);
    const of = (state) => rows.filter((r) => r.state === state);
    return { finished: of("finished"), low: of("low"), old: of("old").sort((a, b) => b.days - a.days), old_days: NOT_SELLING_DAYS };
}

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    try {
        const q = req.query || {};
        const bounds = getPeriodBounds(q.period);
        const out = await consistentRead(async () => {
            const has = await shopFeatures();
            const [profit, people, stock] = await Promise.all([profitReport(bounds, has), peopleReport(bounds, has), stockReport(has)]);
            return { db_source: readSource(), period_label: bounds.label, max_discount: MAX_DISCOUNT_PCT, profit, people, stock };
        });
        return res.status(200).json({ ok: true, ...out });
    } catch (err) {
        console.error("[reports]", err);
        return res.status(isUnreachable(err) ? 503 : 500).json({ ok: false, error: "The reports could not be loaded. Please try again in a minute." });
    }
};
