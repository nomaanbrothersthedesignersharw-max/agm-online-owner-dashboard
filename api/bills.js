/**
 * Read-only bill lookup. Bills, returns and refunds are created ONLY at the shop counter
 * (single source of truth for GST invoices and stock). Owner requests go through /api/requests.
 */
const { requireAuth } = require("../lib/auth");
const { queryRead, consistentRead } = require("../lib/db");

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;
    if (req.method !== "GET") {
        return res.status(405).json({ ok: false, error: "Bills, returns and refunds are created at the shop counter only." });
    }
    try {
        const billNo = String((req.query && req.query.bill_no) || "").trim().slice(0, 40);
        const id = Number((req.query && req.query.id) || 0);
        if (!billNo && !(Number.isInteger(id) && id > 0)) {
            return res.status(400).json({ ok: false, error: "bill_no or id required" });
        }
        const found = await consistentRead(async () => {
            const bRes = billNo
                ? await queryRead("SELECT * FROM bills WHERE bill_no = $1 LIMIT 1", [billNo])
                : await queryRead("SELECT * FROM bills WHERE id = $1 LIMIT 1", [id]);
            const bill = bRes.rows[0] || null;
            if (!bill) return { bill: null, items: [] };
            return { bill, items: (await queryRead("SELECT * FROM bill_items WHERE bill_id = $1 ORDER BY id ASC", [bill.id])).rows };
        });
        return res.status(200).json({ ok: true, ...found });
    } catch (err) {
        console.error("[bills]", err);
        return res.status(500).json({ ok: false, error: "Could not load bill." });
    }
};
