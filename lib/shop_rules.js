/**
 * The shop program's own rules, so this dashboard shows the same figures as the shop PC:
 * which bills count, what a bill cost, and when a cloth is finished, nearly finished or not selling.
 * The shop's cloud tables gain columns when the shop PC is updated, so newer ones are only used once they exist.
 */
const { queryRead, readSource } = require("./db");

const LIVE = "COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')";
const LOW_LEVEL = "COALESCE(NULLIF(g.min_stock_alert, 0), 3)";
/** Cloth typed in for one bill (rack CUSTOM, nothing left) was never shelf stock, so it is not "finished". */
const ONE_TIME = "(g.stock_qty <= 0 AND UPPER(COALESCE(g.rack_location, '')) = 'CUSTOM')";
const NOT_SELLING_DAYS = 60;
const MAX_DISCOUNT_PCT = 25;

const COST_FUNCTION = "agm_bill_cost(b.total_cost, b.grand_total, b.total_gst, b.id)";
// Same rule written out, for a copy where the shop's function is missing.
const COST_WRITTEN_OUT = `CASE WHEN COALESCE(b.total_cost, 0) > 0 THEN b.total_cost ELSE COALESCE(
    NULLIF((SELECT SUM(COALESCE(ci.unit_cost, 0) * ci.qty) FROM bill_items ci WHERE ci.bill_id = b.id), 0),
    ROUND((b.grand_total - COALESCE(b.total_gst, 0)) * 0.75, 2)) END`;

const WANTED = ["bill_items.sales_code", "bill_items.sales_name", "bills.credit_note_amount", "garments.tag_code", "staff_members.staff_code"];
const FEATURE_CACHE_MS = 60 * 1000;
const cache = new Map();

/** { cost, salespeople, tagCode, credit }: what this database can answer. */
async function shopFeatures() {
    const source = readSource();
    const hit = cache.get(source);
    if (hit && Date.now() - hit.at < FEATURE_CACHE_MS) return hit.value;
    const r = await queryRead(
        `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = 'agm_bill_cost' AND n.nspname = 'public') AS cost,
                ARRAY(SELECT table_name || '.' || column_name FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name || '.' || column_name = ANY($1::text[]))::text[] AS cols`, [WANTED]);
    const cols = new Set(r.rows[0].cols);
    const value = {
        cost: r.rows[0].cost ? COST_FUNCTION : COST_WRITTEN_OUT,
        salespeople: cols.has("bill_items.sales_code") && cols.has("bill_items.sales_name") && cols.has("staff_members.staff_code"),
        tagCode: cols.has("garments.tag_code"),
        credit: cols.has("bills.credit_note_amount") ? "COALESCE(b.credit_note_amount, 0)" : "0",
    };
    cache.set(source, { at: Date.now(), value });
    return value;
}

module.exports = { LIVE, LOW_LEVEL, ONE_TIME, NOT_SELLING_DAYS, MAX_DISCOUNT_PCT, shopFeatures, _resetFeatures: () => cache.clear() };
