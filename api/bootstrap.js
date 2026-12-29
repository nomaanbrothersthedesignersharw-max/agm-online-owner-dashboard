const { requireAuth } = require("../lib/auth");
const { queryRead, consistentRead, readSource, isUnreachable } = require("../lib/db");
const { LOW_LEVEL, ONE_TIME } = require("../lib/shop_rules");

const BILL_FIELDS = ["id", "bill_no", "printed_bill_no", "created_at", "customer_name", "customer_phone", "payment_mode", "grand_total", "total_gst", "total_cost", "credit_note_amount"];
const MAX_BILLS = 1500;

async function loadShop() {
    const [
        settingsRes,
        garmentsRes,
        kpiSalesRes,
        kpiStockRes,
        kpiCustRes,
        catRes,
        billsRes,
    ] = await Promise.all([
        queryRead("SELECT * FROM store_settings WHERE id = 1"),
        queryRead("SELECT * FROM garments WHERE active = TRUE ORDER BY id ASC"),
        queryRead(`
            SELECT
                COALESCE(SUM(CASE WHEN (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN grand_total ELSE 0 END), 0)::numeric(14,2) AS today_revenue,
                COALESCE(COUNT(CASE WHEN (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN 1 END), 0)::int AS today_bills,
                COALESCE(SUM(grand_total), 0)::numeric(14,2) AS total_revenue,
                COALESCE(COUNT(*), 0)::int AS total_bills,
                COALESCE(SUM(total_gst), 0)::numeric(14,2) AS total_gst_collected,
                COALESCE(SUM(cgst_amount), 0)::numeric(14,2) AS total_cgst,
                COALESCE(SUM(sgst_amount), 0)::numeric(14,2) AS total_sgst
            FROM bills
            WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
        `),
        queryRead(`
            SELECT
                COUNT(*)::int AS active_skus,
                COALESCE(SUM(stock_qty), 0)::int AS total_units,
                COALESCE(SUM(stock_qty * cost_price), 0)::numeric(14,2) AS cost_valuation,
                COALESCE(SUM(stock_qty * selling_price), 0)::numeric(14,2) AS retail_valuation,
                COALESCE(COUNT(CASE WHEN g.stock_qty <= ${LOW_LEVEL} AND NOT ${ONE_TIME} THEN 1 END), 0)::int AS low_stock_count
            FROM garments g
            WHERE active = TRUE
        `),
        queryRead("SELECT COUNT(*)::int AS total_customers FROM customers"),
        queryRead(`
            SELECT
                category,
                COUNT(*)::int AS sku_count,
                COALESCE(SUM(stock_qty), 0)::int AS total_units,
                COALESCE(SUM(stock_qty * selling_price), 0)::numeric(14,2) AS stock_value
            FROM garments
            WHERE active = TRUE
            GROUP BY category
            ORDER BY stock_value DESC
        `),
        queryRead("SELECT * FROM bills WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED') ORDER BY created_at DESC, id DESC LIMIT $1", [MAX_BILLS]),
    ]);

    // Never send credentials or password hashes to the browser.
    const SAFE_SETTINGS = ["store_name", "phone", "gstin", "address_line1", "address_line2", "footer_note", "bill_prefix", "tax_mode", "business_rules_json", "updated_at"];
    const rawSettings = settingsRes.rows[0] || {};
    const settings = Object.fromEntries(SAFE_SETTINGS.filter((k) => k in rawSettings).map((k) => [k, rawSettings[k]]));

    return {
        db_source: readSource(),
        settings,
        garments: garmentsRes.rows,
        kpis: {
            ...kpiSalesRes.rows[0],
            ...kpiStockRes.rows[0],
            total_customers: kpiCustRes.rows[0]?.total_customers || 0,
        },
        categories: catRes.rows,
        recent_bills: billsRes.rows.map((b) => Object.fromEntries(BILL_FIELDS.map((k) => [k, b[k] ?? null]))),
    };
}

module.exports = async function handler(req, res) {
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;

    try {
        const shop = await consistentRead(loadShop);
        return res.status(200).json({ ok: true, role: session.role, ...shop });
    } catch (err) {
        console.error("[bootstrap]", err);
        return res.status(isUnreachable(err) ? 503 : 500).json({ ok: false, error: "The shop's data could not be loaded. Please try again in a minute." });
    }
};
