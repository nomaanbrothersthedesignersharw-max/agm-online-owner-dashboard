/**
 * "Is everything working?" for the owner: the shop PC (its own checks and WhatsApp messages, as it last sent them),
 * Neon, Supabase, and what was sent from this dashboard. Each part is read by itself: one that fails is shown as such.
 */
const { queryPrimary, queryRead, consistentRead, readSource, getCopies } = require("../lib/db");
const { requireAuth } = require("../lib/auth");
const { buildStatus } = require("../lib/status_cards");

const NOT_THERE = new Set(["42P01", "42703"]);
/** Rows, [] when the table does not exist yet, null when it could not be read. */
const rowsOrNull = (query, sql) => query(sql).then((r) => r.rows, (err) => {
    if (NOT_THERE.has(err.code)) return [];
    console.error("[status]", err.code || "", err.message);
    return null;
});

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

    const [copies, statusRows, syncRows, requestRows, today] = await Promise.all([
        getCopies(),
        rowsOrNull(queryPrimary, "SELECT info, updated_at FROM shop_status WHERE id = 1"),
        rowsOrNull(queryPrimary, "SELECT last_ok_at, last_error, pending FROM sync_state WHERE id = 1"),
        rowsOrNull(queryPrimary, `SELECT COUNT(*) FILTER (WHERE status IN ('PENDING', 'APPLYING'))::int AS waiting,
                                         COUNT(*) FILTER (WHERE status = 'REJECTED' AND requested_at > NOW() - INTERVAL '7 days')::int AS refused FROM owner_action_requests`),
        consistentRead(async () => {
            const r = await queryRead(`SELECT COUNT(*)::int AS bills, COUNT(*) FILTER (WHERE LENGTH(REGEXP_REPLACE(COALESCE(customer_phone, ''), '\\D', '', 'g')) >= 10)::int AS with_number
                                         FROM bills WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED') AND created_at::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`);
            return { ...r.rows[0], db_source: readSource() };
        }).catch((err) => { console.error("[status]", err.code || "", err.message); return null; }),
    ]);
    const status = statusRows && statusRows[0];
    const sync = syncRows && syncRows[0];
    const facts = {
        copies,
        session_secret_set: String(process.env.SESSION_SECRET || "").length >= 32,
        shop: {
            readable: statusRows !== null,
            info: status ? status.info : null, // null: the shop PC runs a version that does not send it yet
            info_at: status ? status.updated_at : null,
            last_change_at: sync ? sync.last_ok_at : null,
            sync_error: sync ? sync.last_error || "" : "",
        },
        requests: requestRows && (requestRows[0] || { waiting: 0, refused: 0 }),
        today,
    };
    return res.status(200).json({ ok: true, db_source: (today && today.db_source) || "primary", ...buildStatus(facts), server_time: new Date().toISOString() });
};
