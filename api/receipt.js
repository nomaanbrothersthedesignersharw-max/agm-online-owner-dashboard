const crypto = require("crypto");
const { queryRead } = require("../lib/db");

// No fallback: a secret in source code would let anyone forge links for sequential bill numbers.
const RECEIPT_SIGN_SECRET = String(process.env.RECEIPT_SIGN_SECRET || "");

function escHtml(v) {
    return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function fmtINR(n) {
    const val = Number(n || 0);
    return "₹" + val.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function verifySignature(billNo, sig) {
    if (!billNo || !sig || RECEIPT_SIGN_SECRET.length < 32) return false;
    const expected = crypto.createHmac("sha256", RECEIPT_SIGN_SECRET).update(String(billNo).trim()).digest("hex").slice(0, 24);
    try {
        return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig).trim()));
    } catch (_) {
        return false;
    }
}

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const billNo = String((req.query && req.query.bill) || "").trim();
    const sig = String((req.query && req.query.sig) || "").trim();

    if (!billNo || !verifySignature(billNo, sig)) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(403).send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invalid Receipt Link</title><style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#F8FAFC;color:#0F172A;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;margin:0}.card{background:#fff;border:1px solid #E2E8F0;border-radius:12px;padding:28px;max-width:400px;text-align:center}</style></head><body><div class="card"><h2>Invalid or Expired Receipt Link</h2><p style="color:#64748B;font-size:14px;">Please contact the store for a valid digital receipt link.</p></div></body></html>`);
    }

    try {
        const [billRes, storeRes] = await Promise.all([
            queryRead("SELECT * FROM bills WHERE bill_no = $1 LIMIT 1", [billNo]),
            queryRead("SELECT * FROM store_settings WHERE id = 1 LIMIT 1"),
        ]);
        const bill = (billRes.rows || [])[0];
        if (!bill) {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.status(404).send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt Syncing</title><style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#F8FAFC;color:#0F172A;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;margin:0}.card{background:#fff;border:1px solid #E2E8F0;border-radius:12px;padding:28px;max-width:400px;text-align:center}</style></head><body><div class="card"><h2>Receipt #${escHtml(billNo)}</h2><p style="color:#64748B;font-size:14px;">This receipt is still syncing to the cloud. Please refresh in a few seconds.</p></div></body></html>`);
        }

        const itemsRes = await queryRead("SELECT * FROM bill_items WHERE bill_id = $1 ORDER BY id ASC", [bill.id]);
        const items = itemsRes.rows || [];
        const store = (storeRes.rows || [])[0] || {};
        const dt = bill.created_at ? new Date(bill.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

        const rowsHtml = items.map((it, idx) => `
            <tr>
                <td>${idx + 1}. ${escHtml(it.garment_name || it.item_name || "Garment")}${it.size ? ` <span class="muted">(${escHtml(it.size)})</span>` : ""}</td>
                <td class="num">${Number(it.qty || 1)}</td>
                <td class="num">${fmtINR(it.unit_price || 0)}</td>
                <td class="num bold">${fmtINR(it.line_total || 0)}</td>
            </tr>
        `).join("");

        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>Receipt ${escHtml(bill.bill_no)} — ${escHtml(store.store_name || "Groom's Gallery")}</title>
<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F1F5F9; color: #0F172A; padding: 16px; min-height: 100dvh; }
    .wrap { max-width: 560px; margin: 0 auto; background: #FFFFFF; border-radius: 14px; border: 1px solid #E2E8F0; overflow: hidden; box-shadow: 0 8px 28px rgba(15,23,42,0.06); }
    .head { background: #0A0A0A; color: #FFFFFF; padding: 22px 20px; text-align: center; }
    .store { font-size: 1.25rem; font-weight: 800; letter-spacing: -0.2px; }
    .sub { font-size: 0.8rem; color: #CBD5E1; margin-top: 4px; line-height: 1.4; }
    .body { padding: 20px; display: flex; flex-direction: column; gap: 16px; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 10px; padding: 12px 14px; font-size: 0.82rem; }
    .void { border: 2px solid #B91C1C; color: #B91C1C; border-radius: 10px; padding: 12px; text-align: center; font-weight: 800; }
    .meta-k { color: #64748B; font-size: 0.72rem; text-transform: uppercase; font-weight: 700; }
    .meta-v { font-weight: 700; color: #0F172A; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
    th { text-align: left; font-size: 0.72rem; text-transform: uppercase; color: #64748B; padding: 8px 6px; border-bottom: 1px solid #E2E8F0; }
    td { padding: 10px 6px; border-bottom: 1px solid #F1F5F9; vertical-align: top; }
    .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .bold { font-weight: 700; }
    .muted { color: #64748B; font-size: 0.78rem; }
    .totals { display: flex; flex-direction: column; gap: 6px; padding-top: 6px; font-size: 0.9rem; }
    .t-row { display: flex; justify-content: space-between; }
    .t-grand { font-size: 1.15rem; font-weight: 900; padding-top: 8px; border-top: 2px solid #0F172A; margin-top: 4px; }
    .actions { display: flex; gap: 10px; padding-top: 6px; }
    .btn { flex: 1; height: 44px; border-radius: 8px; border: none; background: #0A0A0A; color: #FFFFFF; font-size: 0.9rem; font-weight: 700; cursor: pointer; }
    .foot { text-align: center; padding: 14px 20px 18px; border-top: 1px solid #F1F5F9; font-size: 0.76rem; color: #64748B; }
    .foot a { color: #0F172A; font-weight: 700; text-decoration: underline; }
    @media print { body { background: #FFF; padding: 0; } .wrap { border: none; box-shadow: none; } .actions { display: none; } }
</style>
</head>
<body>
<div class="wrap">
    <div class="head">
        <div class="store">${escHtml(store.store_name || "Groom's Gallery")}</div>
        <div class="sub">
            ${escHtml([store.address_line1, store.address_line2, store.city].filter(Boolean).join(", "))}
            ${store.phone ? `<br/>Phone: ${escHtml(store.phone)}` : ""}
            ${store.gstin ? ` &bull; GSTIN: ${escHtml(store.gstin)}` : ""}
        </div>
    </div>
    <div class="body">
        ${["VOID", "CANCELLED", "DELETED"].includes(String(bill.status || "").toUpperCase()) ? `<div class="void">This bill was cancelled</div>` : ""}
        <div class="meta">
            <div><div class="meta-k">Invoice No</div><div class="meta-v">${escHtml(bill.bill_no)}</div></div>
            <div><div class="meta-k">Date</div><div class="meta-v">${escHtml(dt)}</div></div>
            <div><div class="meta-k">Customer</div><div class="meta-v">${escHtml(bill.customer_name || "Walk-in Customer")}</div></div>
            <div><div class="meta-k">Payment</div><div class="meta-v">${escHtml(bill.payment_mode || "Cash")}</div></div>
        </div>
        <table>
            <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
        </table>
        <div class="totals">
            <div class="t-row"><span class="muted">Subtotal</span><span class="num">${fmtINR(bill.subtotal || bill.grand_total)}</span></div>
            ${Number(bill.discount_amount || 0) > 0 ? `<div class="t-row"><span class="muted">Discount</span><span class="num">- ${fmtINR(bill.discount_amount)}</span></div>` : ""}
            ${Number(bill.total_gst || 0) > 0 ? `<div class="t-row"><span class="muted">GST</span><span class="num">${fmtINR(bill.total_gst)}</span></div>` : ""}
            <div class="t-row t-grand"><span>Grand Total</span><span class="num">${fmtINR(bill.grand_total)}</span></div>
        </div>
        <div class="actions">
            <button class="btn" onclick="window.print()">Download / Save PDF</button>
        </div>
    </div>
    <div class="foot">
        ${store.footer_note ? `<div style="margin-bottom:6px;">${escHtml(store.footer_note)}</div>` : ""}
        Powered by <a href="https://alif-growth-media.vercel.app/" target="_blank" rel="noopener">Alif Growth Media</a>
    </div>
</div>
</body>
</html>`);
    } catch (err) {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        console.error("[receipt]", err.code || "", err.message);
        return res.status(500).send("The receipt could not be loaded. Please try again in a minute.");
    }
};
