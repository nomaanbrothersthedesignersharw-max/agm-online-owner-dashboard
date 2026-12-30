/**
 * WhatsApp messages for the owner, as the shop PC wrote them down (table shop_messages): each bill sent or not, and
 * which report went to whom and how often. Read only. The table holds no message text and no full number.
 */
const { requireAuth } = require("../lib/auth");
const { queryPrimary } = require("../lib/db");
const { getISTDateString } = require("../lib/dates");

const AT = "(COALESCE(sent_at, created_at) AT TIME ZONE 'Asia/Kolkata')::date";
const COUNTED = "COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')";
/** One bill, one answer. The shop program counts the same way (electron/domains/whatsapp/messages.js). */
const BILLS = `
    SELECT b.bill_no, b.customer_name, b.grand_total::float8 AS total, b.created_at, b.created_at::date AS day, COALESCE(m.sent, 0) AS times, m.sent_at, COALESCE(m.no_file, FALSE) AS no_file,
           CASE WHEN m.sent > 0 THEN 'sent' WHEN m.waiting > 0 THEN 'waiting' WHEN m.unsure > 0 THEN 'unsure' WHEN m.failed > 0 THEN 'failed'
                WHEN NOT (RIGHT(REGEXP_REPLACE(COALESCE(b.customer_phone, ''), '\\D', '', 'g'), 10) ~ '^[6-9][0-9]{9}$') THEN 'nonumber' ELSE 'none' END AS state
      FROM bills b LEFT JOIN (
            SELECT bill_no, COUNT(*) FILTER (WHERE state = 'sent')::int AS sent, COUNT(*) FILTER (WHERE state IN ('waiting', 'sending'))::int AS waiting,
                   COUNT(*) FILTER (WHERE state = 'unsure')::int AS unsure, COUNT(*) FILTER (WHERE state = 'failed')::int AS failed, MAX(sent_at) AS sent_at,
                   BOOL_OR(state = 'sent' AND no_file) AND NOT BOOL_OR(state = 'sent' AND NOT no_file) AS no_file
              FROM shop_messages WHERE kind = 'BILL' GROUP BY bill_no) m ON m.bill_no = b.bill_no
     WHERE ${COUNTED} AND b.created_at >= $1::date AND b.created_at < $2::date`;

const nextDay = (d) => new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
const nextMonth = (m) => { const [y, n] = m.split("-").map(Number); return n === 12 ? `${y + 1}-01-01` : `${y}-${String(n + 1).padStart(2, "0")}-01`; };

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Messages are sent at the shop only." });
    const q = req.query || {};
    try {
        const day = String(q.day || "");
        if (day) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return res.status(400).json({ ok: false, error: "Choose a day." });
            const [bills, others] = await Promise.all([
                queryPrimary(`${BILLS} ORDER BY b.created_at DESC, b.id DESC`, [day, nextDay(day)]),
                queryPrimary(`SELECT kind, state, COUNT(*)::int AS n FROM shop_messages WHERE kind IN ('SAVE_NUMBER', 'PERSONAL', 'GROUP') AND state <> 'stopped' AND ${AT} = $1::date GROUP BY 1, 2 ORDER BY 1, 2`, [day]),
            ]);
            return res.status(200).json({ ok: true, day, bills: bills.rows.map(({ day: _d, ...b }) => b), others: others.rows });
        }
        const month = String(q.month || getISTDateString().slice(0, 7));
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ ok: false, error: "Choose a month." });
        const range = [`${month}-01`, nextMonth(month)];
        const there = (await queryPrimary("SELECT to_regclass('shop_messages') IS NOT NULL AND to_regclass('shop_status') IS NOT NULL AS yes")).rows[0].yes;
        if (!there) return res.status(200).json({ ok: true, ready: false, month });
        const [days, others, owner, from] = await Promise.all([
            queryPrimary(`SELECT day::text, COUNT(*)::int AS bills, COUNT(*) FILTER (WHERE state = 'sent')::int AS sent, COUNT(*) FILTER (WHERE state = 'waiting')::int AS waiting,
                                 COUNT(*) FILTER (WHERE state IN ('failed', 'unsure', 'none'))::int AS missed, COUNT(*) FILTER (WHERE state = 'nonumber')::int AS nonumber
                            FROM (${BILLS}) x GROUP BY 1 ORDER BY 1 DESC`, range),
            queryPrimary(`SELECT kind, COUNT(*)::int AS n FROM shop_messages WHERE state = 'sent' AND kind IN ('SAVE_NUMBER', 'PERSONAL', 'GROUP') AND ${AT} >= $1::date AND ${AT} < $2::date GROUP BY 1`, range),
            queryPrimary(`SELECT ${AT}::text AS day, title, to_last4, COUNT(*) FILTER (WHERE state = 'sent')::int AS sent, COUNT(*) FILTER (WHERE state <> 'sent')::int AS missed, MAX(sent_at) AS last_at
                            FROM shop_messages WHERE kind = 'OWNER' AND ${AT} >= $1::date AND ${AT} < $2::date GROUP BY 1, 2, 3 ORDER BY 1 DESC, MAX(id) DESC`, range),
            queryPrimary(`SELECT COALESCE((SELECT info -> 'whatsapp' ->> 'record_from' FROM shop_status WHERE id = 1), (SELECT (MIN(created_at) AT TIME ZONE 'Asia/Kolkata')::date::text FROM shop_messages)) AS d,
                                 (SELECT updated_at FROM shop_status WHERE id = 1) AS heard_at`),
        ]);
        const recordFrom = from.rows[0].d;
        return res.status(200).json({
            ok: true, ready: Boolean(recordFrom), month, record_from: recordFrom, heard_at: from.rows[0].heard_at,
            // A day before the record is "not known", never "not sent".
            days: days.rows.map((d) => ({ ...d, known: Boolean(recordFrom) && d.day >= recordFrom })),
            others: Object.fromEntries(others.rows.map((r) => [r.kind, r.n])), owner: owner.rows,
        });
    } catch (err) {
        console.error("[messages]", err.code || "", err.message);
        return res.status(500).json({ ok: false, error: "The messages could not be read. Please try again in a minute." });
    }
};
