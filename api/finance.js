const crypto = require("crypto");
const { queryRead, queryWrite } = require("../lib/db");
const { requireAuth, isSameOrigin, parseBody } = require("../lib/auth");

// Missing optional tables (e.g. purchase_bills on a fresh install) read as empty. Any other error is
// raised, so the owner sees "couldn't load" instead of a silent, wrong ₹0.
async function safeQuery(sql, params = []) {
    try {
        return (await queryRead(sql, params)).rows || [];
    } catch (err) {
        if (err && (err.code === "42P01" || err.code === "42703")) return [];
        throw err;
    }
}

function getISTDateString(dateObj = new Date()) {
    const ist = new Date(dateObj.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
}

function getPeriodBounds(period = "all", customStart = "", customEnd = "") {
    const now = new Date();
    const today = getISTDateString(now);
    const p = String(period || "all").toLowerCase();
    if (p === "today") return { start: today, end: today, label: "Today" };
    if (p === "week") {
        const d = new Date(now.getTime() - 6 * 86400000);
        return { start: getISTDateString(d), end: today, label: "Last 7 Days" };
    }
    if (p === "month") {
        return { start: `${today.slice(0, 7)}-01`, end: today, label: "This Month" };
    }
    if (p === "custom" && customStart) {
        return { start: customStart, end: customEnd || today, label: `${customStart} to ${customEnd || today}` };
    }
    return { start: "2000-01-01", end: "2099-12-31", label: "All Time" };
}

const OPERATING_EXPENSE_FILTER = `
    dealer_bill_id IS NULL
    AND UPPER(COALESCE(expense_type, '')) NOT IN ('WHOLESALE', 'DEALER_BILL', 'WHOLESALE_BILL', 'WHOLESALE_STOCK')
`;

async function queryExpensesWithFallback(sqlWithFilter, sqlPlain, params = []) {
    try {
        return (await queryRead(sqlWithFilter, params)).rows || [];
    } catch (err) {
        if (err && err.code === "42703") return safeQuery(sqlPlain, params);
        if (err && err.code === "42P01") return [];
        throw err;
    }
}

async function queryWholesaleSummary() {
    const dealerRows = await safeQuery(`
        SELECT
            COUNT(*) FILTER (WHERE COALESCE(payment_status, 'UNPAID') != 'PAID' AND COALESCE(pending_amount, grand_total - paid_amount, 0) > 0)::int AS pending_count,
            COALESCE(SUM(CASE WHEN COALESCE(payment_status, 'UNPAID') != 'PAID' THEN GREATEST(0, COALESCE(pending_amount, grand_total - paid_amount, 0)) ELSE 0 END), 0) AS pending_amount
        FROM dealer_bills
    `);
    const pbRows = await safeQuery(`
        SELECT
            COUNT(*) FILTER (WHERE COALESCE(payment_status, 'PENDING') != 'PAID' AND COALESCE(balance_pending, grand_total - paid_amount, 0) > 0)::int AS pending_count,
            COALESCE(SUM(CASE WHEN COALESCE(payment_status, 'PENDING') != 'PAID' THEN GREATEST(0, COALESCE(balance_pending, grand_total - paid_amount, 0)) ELSE 0 END), 0) AS pending_amount
        FROM purchase_bills
    `);
    const d = dealerRows[0] || {};
    const p = pbRows[0] || {};
    return [{
        pending_count: Number(d.pending_count || 0) + Number(p.pending_count || 0),
        pending_amount: Number(d.pending_amount || 0) + Number(p.pending_amount || 0),
    }];
}

async function queryWholesalePayablesList() {
    const dealerList = await safeQuery(`
        SELECT db.id,
               db.bill_no AS purchase_no,
               COALESCE(d.name, 'Wholesale Dealer') AS supplier_name,
               db.bill_no AS invoice_no,
               db.grand_total,
               COALESCE(db.paid_amount, 0) AS paid_amount,
               COALESCE(db.pending_amount, GREATEST(0, db.grand_total - COALESCE(db.paid_amount, 0))) AS balance_pending,
               CASE WHEN COALESCE(db.pending_amount, db.grand_total - COALESCE(db.paid_amount, 0), 0) <= 0 THEN 'PAID'
                    WHEN COALESCE(db.paid_amount, 0) > 0 THEN 'PARTIAL'
                    ELSE 'PENDING' END AS payment_status,
               NULL::date AS due_date,
               COALESCE(db.notes, '') AS garment_summary
        FROM dealer_bills db
        LEFT JOIN dealers d ON d.id = db.dealer_id
        ORDER BY CASE WHEN COALESCE(db.pending_amount, db.grand_total - COALESCE(db.paid_amount, 0), 0) <= 0 THEN 1 ELSE 0 END, db.bill_date DESC, db.id DESC
        LIMIT 40
    `);
    if (dealerList.length > 0) return dealerList;
    return safeQuery(`
        SELECT pb.id, pb.purchase_no, pb.supplier_name, pb.invoice_no, pb.grand_total, pb.paid_amount,
               COALESCE(pb.balance_pending, GREATEST(0, pb.grand_total - pb.paid_amount)) AS balance_pending,
               pb.payment_status, pb.due_date, pb.garment_summary
        FROM purchase_bills pb
        ORDER BY CASE WHEN COALESCE(pb.payment_status,'PENDING')='PAID' THEN 1 ELSE 0 END, pb.id DESC
        LIMIT 30
    `);
}

async function computeSummary(period = "all", customStart = "", customEnd = "") {
    const bounds = getPeriodBounds(period, customStart, customEnd);
    const todayStr = getISTDateString();

    const expFields = `
        COALESCE(SUM(amount), 0) AS all_total,
        COALESCE(SUM(CASE WHEN expense_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN amount ELSE 0 END), 0) AS all_today,
        COALESCE(SUM(CASE WHEN status = 'PAID' THEN amount ELSE 0 END), 0) AS paid_total,
        COALESCE(SUM(CASE WHEN status = 'PAID' AND expense_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN amount ELSE 0 END), 0) AS paid_today,
        COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN amount ELSE 0 END), 0) AS pending_amount
    `;

    const [billRows, costRows, expRows, wholesaleRows, staffRows, stockRows, adjRows] = await Promise.all([
        safeQuery(`
            SELECT
                COUNT(*)::int AS bills_count,
                COALESCE(SUM(grand_total), 0) AS total_revenue,
                COALESCE(SUM(CASE WHEN (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN grand_total ELSE 0 END), 0) AS today_revenue,
                COUNT(*) FILTER (WHERE (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS today_bills,
                COUNT(DISTINCT CASE WHEN (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN COALESCE(NULLIF(TRIM(customer_phone), ''), NULLIF(TRIM(customer_name), ''), CAST(id AS TEXT)) END)::int AS today_customers,
                COALESCE(SUM(grand_total - COALESCE(total_gst, 0)), 0) AS total_net_ex_gst,
                COALESCE(SUM(CASE WHEN (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN (grand_total - COALESCE(total_gst, 0)) ELSE 0 END), 0) AS today_net_ex_gst,
                COALESCE(SUM(COALESCE(discount_amount, 0)), 0) AS total_discount
            FROM bills
            WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
              AND (created_at)::date >= $1::date
              AND (created_at)::date <= $2::date
        `, [bounds.start, bounds.end]),
        // COGS: matches V046 agm_bill_cost rule on Desktop ERP (snapshotted bill total_cost -> line unit_cost / garment cost_price -> 75% floor).
        (async () => {
            try {
                return (await queryRead(`
                    WITH per_bill AS (
                        SELECT
                            b.id,
                            (b.created_at)::date AS bill_date,
                            b.grand_total,
                            COALESCE(b.profit_method, '') AS profit_method,
                            agm_bill_cost(b.total_cost, b.grand_total, b.total_gst, b.id) AS cost
                        FROM bills b
                        WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                          AND (b.created_at)::date >= $1::date
                          AND (b.created_at)::date <= $2::date
                    )
                    SELECT
                        COALESCE(SUM(cost), 0) AS total_cost_lines,
                        COALESCE(SUM(CASE WHEN bill_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN cost ELSE 0 END), 0) AS today_cost_lines,
                        COALESCE(SUM(CASE WHEN profit_method NOT IN ('', 'EXACT_COGS') THEN grand_total ELSE 0 END), 0) AS estimated_cost_revenue
                    FROM per_bill
                `, [bounds.start, bounds.end])).rows || [];
            } catch (err) {
                if (err && (err.code === "42883" || err.code === "42703" || err.code === "42P01")) {
                    return safeQuery(`
                        WITH per_bill AS (
                            SELECT
                                b.id,
                                (b.created_at)::date AS bill_date,
                                b.grand_total,
                                COALESCE(b.profit_method, '') AS profit_method,
                                CASE WHEN COALESCE(b.total_cost, 0) > 0 THEN b.total_cost
                                     ELSE COALESCE(
                                         NULLIF((SELECT SUM(COALESCE(bi.unit_cost, 0) * bi.qty) FROM bill_items bi WHERE bi.bill_id = b.id), 0),
                                         ROUND((b.grand_total - COALESCE(b.total_gst, 0)) * 0.75, 2)
                                     )
                                END AS cost
                            FROM bills b
                            WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                              AND (b.created_at)::date >= $1::date
                              AND (b.created_at)::date <= $2::date
                        )
                        SELECT
                            COALESCE(SUM(cost), 0) AS total_cost_lines,
                            COALESCE(SUM(CASE WHEN bill_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN cost ELSE 0 END), 0) AS today_cost_lines,
                            COALESCE(SUM(CASE WHEN profit_method NOT IN ('', 'EXACT_COGS') THEN grand_total ELSE 0 END), 0) AS estimated_cost_revenue
                        FROM per_bill
                    `, [bounds.start, bounds.end]);
                }
                throw err;
            }
        })(),
        queryExpensesWithFallback(
            `SELECT ${expFields} FROM shop_expenses WHERE (${OPERATING_EXPENSE_FILTER}) AND expense_date >= $1::date AND expense_date <= $2::date`,
            `SELECT ${expFields} FROM shop_expenses WHERE expense_date >= $1::date AND expense_date <= $2::date`,
            [bounds.start, bounds.end]
        ),
        queryWholesaleSummary(),
        safeQuery(`
            SELECT
                COUNT(*)::int AS total_staff,
                COUNT(*) FILTER (WHERE EXISTS (
                    SELECT 1 FROM staff_attendance a
                    WHERE a.staff_id = s.id AND a.att_date = $1::date AND a.status IN ('PRESENT', 'HALF_DAY')
                ))::int AS present_today
            FROM staff_members s
            WHERE s.active = TRUE
        `, [todayStr]),
        safeQuery(`
            SELECT
                COUNT(*)::int AS active_skus,
                COALESCE(SUM(stock_qty), 0)::int AS total_stock_qty,
                COUNT(*) FILTER (WHERE stock_qty <= COALESCE(min_stock_alert, 3))::int AS low_stock_count
            FROM garments
            WHERE active = TRUE
        `),
        safeQuery(`
            SELECT
                COALESCE(SUM(sales), 0) AS sales,
                COALESCE(SUM(net), 0) AS net,
                COALESCE(SUM(cost), 0) AS cost,
                COALESCE(SUM(sales) FILTER (WHERE (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date), 0) AS sales_today,
                COALESCE(SUM(net) FILTER (WHERE (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date), 0) AS net_today,
                COALESCE(SUM(cost) FILTER (WHERE (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date), 0) AS cost_today
            FROM agm_sales_adjustments
            WHERE (created_at)::date >= $1::date AND (created_at)::date <= $2::date
        `, [bounds.start, bounds.end]),
    ]);

    const b = billRows[0] || {};
    const c = costRows[0] || {};
    const e = expRows[0] || {};
    const w = wholesaleRows[0] || {};
    const st = staffRows[0] || {};
    const sk = stockRows[0] || {};
    const adj = adjRows[0] || {};

    const totalRevenue = Number(b.total_revenue || 0) + Number(adj.sales || 0);
    const todayRevenue = Number(b.today_revenue || 0) + Number(adj.sales_today || 0);
    const totalNetExGst = Number(b.total_net_ex_gst || 0) + Number(adj.net || 0);
    const todayNetExGst = Number(b.today_net_ex_gst || 0) + Number(adj.net_today || 0);
    const totalCost = Number(c.total_cost_lines || 0) + Number(adj.cost || 0);
    const todayCost = Number(c.today_cost_lines || 0) + Number(adj.cost_today || 0);
    const totalGross = +(totalNetExGst - totalCost).toFixed(2);
    const todayGross = +(todayNetExGst - todayCost).toFixed(2);
    const allExpTotal = Number(e.all_total || 0);
    const allExpToday = Number(e.all_today || 0);
    const paidTotal = Number(e.paid_total || 0);
    const paidToday = Number(e.paid_today || 0);
    const netAfterAll = +(totalGross - allExpTotal).toFixed(2);
    const netTodayAfterAll = +(todayGross - allExpToday).toFixed(2);
    const grossMarginPct = totalNetExGst > 0 ? +((totalGross / totalNetExGst) * 100).toFixed(1) : 0;
    const netMarginPct = totalNetExGst > 0 ? +((netAfterAll / totalNetExGst) * 100).toFixed(1) : 0;

    return {
        period_label: bounds.label,
        bills_count: Number(b.bills_count || 0),
        today_bills: Number(b.today_bills || 0),
        today_customers: Number(b.today_customers || 0),
        total_stock_qty: Number(sk.total_stock_qty || 0),
        active_skus: Number(sk.active_skus || 0),
        low_stock_count: Number(sk.low_stock_count || 0),
        total_revenue: +totalRevenue.toFixed(2),
        today_revenue: +todayRevenue.toFixed(2),
        total_discount: +Number(b.total_discount || 0).toFixed(2),
        total_sales_lines: +totalRevenue.toFixed(2),
        total_cost_lines: +totalCost.toFixed(2),
        gross_profit_total: totalGross,
        gross_profit_share: totalGross,
        gross_profit_today: todayGross,
        gross_margin_pct: grossMarginPct,
        // Share of revenue whose cost was estimated (no cost price at checkout) — shown as a caveat in the UI.
        estimated_cost_revenue: +Number(c.estimated_cost_revenue || 0).toFixed(2),
        estimated_cost_share_pct: totalRevenue > 0 ? +((Number(c.estimated_cost_revenue || 0) / totalRevenue) * 100).toFixed(1) : 0,
        expenses_all_total: +allExpTotal.toFixed(2),
        expenses_paid_total: +paidTotal.toFixed(2),
        expenses_paid_today: +paidToday.toFixed(2),
        net_profit_total: netAfterAll,
        net_profit_after_all_expenses: netAfterAll,
        net_profit_today: netTodayAfterAll,
        net_margin_pct: netMarginPct,
        pending_expenses_count: Number(e.pending_count || 0),
        pending_expenses_amount: +Number(e.pending_amount || 0).toFixed(2),
        pending_wholesale_count: Number(w.pending_count || 0),
        pending_wholesale_amount: +Number(w.pending_amount || 0).toFixed(2),
        total_remaining_count: Number(e.pending_count || 0) + Number(w.pending_count || 0),
        total_remaining_amount: +(Number(e.pending_amount || 0) + Number(w.pending_amount || 0)).toFixed(2),
        staff_present_today: Number(st.present_today || 0),
        staff_total: Number(st.total_staff || 0),
    };
}

async function getStaffAttendanceOverview() {
    const todayStr = getISTDateString();
    const ym = todayStr.slice(0, 7);
    const [yr, mo] = ym.split("-").map(Number);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const firstDay = `${ym}-01`;
    const lastDay = `${ym}-${String(daysInMonth).padStart(2, "0")}`;

    const [staffRows, attRows, salRows] = await Promise.all([
        safeQuery("SELECT * FROM staff_members WHERE active = TRUE ORDER BY id ASC"),
        safeQuery("SELECT * FROM staff_attendance WHERE att_date >= $1::date AND att_date <= $2::date", [firstDay, lastDay]),
        safeQuery("SELECT * FROM shop_expenses WHERE expense_type = 'STAFF_SALARY' AND salary_month = $1 ORDER BY id DESC", [ym]),
    ]);

    return staffRows.map((s) => {
        const myAtt = attRows.filter((a) => Number(a.staff_id) === Number(s.id));
        let presentDays = 0, halfDays = 0, absentDays = 0, holidayDays = 0, totalAdvances = 0;
        let todayStatus = "UNMARKED";
        for (const a of myAtt) {
            const dKey = new Date(a.att_date).toISOString().slice(0, 10);
            if (dKey === todayStr) todayStatus = a.status;
            totalAdvances += Number(a.advance_taken || 0);
            if (a.status === "PRESENT") presentDays++;
            else if (a.status === "HALF_DAY") halfDays++;
            else if (a.status === "ABSENT") absentDays++;
            else if (a.status === "HOLIDAY") holidayDays++;
        }
        const payableDays = +(presentDays + holidayDays + halfDays * 0.5).toFixed(2);
        const earned = +((Number(s.monthly_salary || 0) / daysInMonth) * payableDays).toFixed(2);
        const netPayable = +Math.max(0, earned - totalAdvances).toFixed(2);
        const salRec = salRows.find((r) => Number(r.staff_id) === Number(s.id)) || null;
        return {
            id: s.id,
            full_name: s.full_name,
            role: s.role,
            phone: s.phone,
            monthly_salary: Number(s.monthly_salary || 0),
            today_status: todayStatus,
            month: ym,
            days_in_month: daysInMonth,
            present_days: presentDays,
            half_days: halfDays,
            absent_days: absentDays,
            total_advances: +totalAdvances.toFixed(2),
            payable_days: payableDays,
            net_payable: netPayable,
            paid_status: salRec && salRec.status === "PAID" ? "PAID" : "PENDING",
            paid_mode: (salRec && salRec.payment_mode) || "Cash",
            paid_amount: salRec ? Number(salRec.amount || 0) : netPayable,
            wa_messaged: Boolean(salRec && salRec.status === "PAID"),
        };
    });
}

const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const posInt = (v) => Number.isInteger(Number(v)) && Number(v) > 0;
const money = (v) => Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 1e8;
const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const PAY_MODES = ["Cash", "UPI", "Bank", "Card", "Cheque"];

// Allowed remote owner actions and their validation. Returns { payload } or { error }.
const OWNER_ACTIONS = {
    markAttendance: (b) => {
        if (!posInt(b.staff_id)) return { error: "staff_id required" };
        const att = isYmd(b.att_date) ? b.att_date : getISTDateString();
        const status = String(b.status || "PRESENT").toUpperCase();
        if (!["PRESENT", "ABSENT", "HALF_DAY", "LEAVE"].includes(status)) return { error: "Invalid attendance status" };
        return { payload: { staff_id: Number(b.staff_id), att_date: att, status } };
    },
    paySalary: (b) => {
        if (!posInt(b.staff_id)) return { error: "staff_id required" };
        const month = String(b.month || "").slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month)) return { error: "month must be YYYY-MM" };
        if (!money(b.amount)) return { error: "Enter a valid salary amount" };
        const mode = PAY_MODES.includes(b.payment_mode) ? b.payment_mode : "Cash";
        return { payload: { staff_id: Number(b.staff_id), month, amount: +Number(b.amount).toFixed(2), payment_mode: mode } };
    },
    markExpensePaid: (b) => {
        if (!posInt(b.id)) return { error: "Expense ID required" };
        return { payload: { id: Number(b.id) } };
    },
    recordPayablePayment: (b) => {
        if (!posInt(b.id)) return { error: "Bill ID required" };
        if (!money(b.amount)) return { error: "Enter a valid amount" };
        const mode = PAY_MODES.includes(b.payment_mode) ? b.payment_mode : "Cash";
        return { payload: { id: Number(b.id), amount: +Number(b.amount).toFixed(2), payment_mode: mode, notes: clip(b.notes, 200) } };
    },
    saveBusinessSettings: (b) => {
        const gstin = clip(b.gstin, 15).toUpperCase();
        if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) return { error: "GSTIN format is invalid" };
        return {
            payload: {
                store_name: clip(b.store_name, 120),
                phone: clip(b.phone, 40),
                gstin,
                address_line1: clip(b.address_line1, 200),
                address_line2: clip(b.address_line2, 200),
                footer_note: clip(b.footer_note, 300),
                owner_name: clip(b.owner_name, 120),
                alt_phone: clip(b.alt_phone, 40),
                email: clip(b.email, 160),
                city: clip(b.city, 80),
                website_url: clip(b.website_url, 300),
                instagram_url: clip(b.instagram_url, 300),
                facebook_url: clip(b.facebook_url, 300),
                google_review_url: clip(b.google_review_url, 300),
            },
        };
    },
    addManualBill: (b) => {
        if (!money(b.grand_total)) return { error: "Final Bill Total must be greater than ₹0." };
        const rawItems = Array.isArray(b.items) ? b.items : [];
        if (!rawItems.length || rawItems.length > 50) return { error: "Add between 1 and 50 detailed product pieces." };
        const cleanItems = [];
        for (let i = 0; i < rawItems.length; i++) {
            const it = rawItems[i] || {};
            const name = clip(it.garment_name || it.sku, 140);
            const qty = Number(it.qty || 0);
            const rate = Number(it.unit_price || 0);
            const cost = Number(it.unit_cost || 0);
            const pcs = Math.max(1, Math.round(Number(it.pcs || 1)));
            if (!name) return { error: `Row #${i + 1}: Product / SKU name is required.` };
            if (!(qty > 0 && qty < 100000)) return { error: `Row #${i + 1}: Valid Qty/Meters > 0 is required.` };
            if (!money(rate)) return { error: `Row #${i + 1}: Selling Rate > ₹0 is required.` };
            if (!money(cost)) return { error: `Row #${i + 1} (${name}): Cost Rate > ₹0 is compulsory (Selling Price cannot equal Gross Profit).` };
            cleanItems.push({
                garment_id: posInt(it.garment_id) ? Number(it.garment_id) : null,
                sku: clip(it.sku, 40),
                garment_name: name,
                category: clip(it.category || "Suiting & Shirting", 80),
                colour: clip(it.colour || "Standard", 60),
                pcs,
                qty: +qty.toFixed(2),
                uom: it.uom === "Pieces" ? "Pieces" : "Meters",
                unit_price: +rate.toFixed(2),
                unit_cost: +cost.toFixed(2),
            });
        }
        const itemsCost = +cleanItems.reduce((s, x) => s + x.qty * x.unit_cost, 0).toFixed(2);
        const totalCost = money(b.total_cost) ? +Number(b.total_cost).toFixed(2) : itemsCost;
        if (!(totalCost > 0)) return { error: "Compulsory Total Cost (COGS) > ₹0 is required." };
        const subtotal = +cleanItems.reduce((s, x) => s + x.qty * x.unit_price, 0).toFixed(2);
        const discountAmt = Math.max(0, Number(b.discount_amount || 0));
        const mode = ["Cash", "UPI", "Split", "Card"].includes(b.payment_mode) ? b.payment_mode : "Cash";
        return {
            payload: {
                bill_date: isYmd(b.bill_date) ? b.bill_date : getISTDateString(),
                bill_no: clip(b.bill_no, 40),
                subtotal,
                discount_amount: +discountAmt.toFixed(2),
                grand_total: +Number(b.grand_total).toFixed(2),
                total_cost: totalCost,
                payment_mode: mode,
                cash_paid: Math.max(0, +Number(b.cash_paid || 0).toFixed(2)),
                upi_paid: Math.max(0, +Number(b.upi_paid || 0).toFixed(2)),
                customer_name: clip(b.customer_name || "Walk-in Customer", 120),
                customer_phone: clip(b.customer_phone, 20),
                notes: clip(b.notes, 240),
                items: cleanItems,
            },
        };
    },
};

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const session = await requireAuth(req, res);
    if (!session) return;
    const action = String((req.query && req.query.action) || "overview");

    try {
        // OWNER ACTIONS: the shop PC is the only writer of money records. The dashboard queues a request in
        // owner_action_requests; the desktop applies it through its normal code paths (stock, ledger,
        // audit log) and the result syncs back. Nothing here edits shared tables directly.
        if (req.method === "POST") {
            if (!isSameOrigin(req)) return res.status(403).json({ ok: false, error: "Cross-site request refused." });
            const body = parseBody(req);
            const spec = OWNER_ACTIONS[action];
            if (!spec) {
                return res.status(410).json({
                    ok: false,
                    error: "This change can only be made at the shop (Showroom Inventory & CRM app).",
                });
            }
            const check = spec(body);
            if (check.error) return res.status(400).json({ ok: false, error: check.error });
            const id = crypto.randomUUID();
            await queryWrite(
                "INSERT INTO owner_action_requests (id, action, payload) VALUES ($1, $2, $3::jsonb)",
                [id, action, JSON.stringify(check.payload)]
            );
            return res.status(202).json({
                ok: true,
                queued: true,
                request_id: id,
                message: "Sent to the shop. It will apply within a minute while the counter PC is online.",
            });
        }

        if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

        const period = String((req.query && req.query.period) || "all");
        const startDate = String((req.query && req.query.startDate) || "");
        const endDate = String((req.query && req.query.endDate) || "");

        if (action === "requests") {
            const rows = await queryWrite(
                "SELECT id, action, payload, status, requested_at, applied_at, error FROM owner_action_requests ORDER BY requested_at DESC LIMIT 30"
            );
            return res.status(200).json({ ok: true, requests: rows.rows });
        }

        if (action === "pulse") {
            // Cheap poll target: lets the page decide whether to reload heavy data.
            const r = await queryRead(
                `SELECT (SELECT COUNT(*) FROM bills)::int AS bills,
                        (SELECT COALESCE(MAX(id), 0) FROM bills)::bigint AS last_bill_id,
                        (SELECT COUNT(*) FROM shop_expenses)::int AS expenses,
                        (SELECT MAX(updated_at) FROM garments) AS garments_updated_at`
            );
            const sync = await queryRead("SELECT last_ok_at, last_error, pending FROM sync_state WHERE id = 1").catch(() => ({ rows: [] }));
            const st = sync.rows[0] || null;
            return res.status(200).json({
                ok: true,
                pulse: r.rows[0],
                sync: st ? { last_ok_at: st.last_ok_at, last_error: st.last_error, pending: Number(st.pending || 0) } : null,
                server_time: new Date().toISOString(),
            });
        }

        if (action === "businessSettings") {
            const rows = await safeQuery("SELECT * FROM store_settings WHERE id = 1 LIMIT 1");
            const s = rows[0] || {};
            delete s.owner_pin_hash; // Never leak password hash to client
            return res.status(200).json({ ok: true, settings: s });
        }

        if (action === "summary") {
            const summary = await computeSummary(period, startDate, endDate);
            return res.status(200).json({ ok: true, summary });
        }

        if (action === "biAnalytics") {
            const range = String((req.query && req.query.range) || "daily").toLowerCase();
            const now = new Date();
            let sDate = startDate;
            let eDate = endDate || getISTDateString(now);
            let groupSql = "TO_CHAR((b.created_at)::date, 'YYYY-MM-DD')";
            let expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM-DD')";

            if (range === "daily") {
                const d = new Date(now.getTime() - 29 * 86400000);
                sDate = sDate || getISTDateString(d);
            } else if (range === "monthly") {
                const d = new Date(now.getFullYear(), now.getMonth() - 11, 1);
                sDate = sDate || getISTDateString(d);
                groupSql = "TO_CHAR(b.created_at, 'YYYY-MM')";
                expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM')";
            } else if (range === "yearly") {
                sDate = sDate || `${now.getFullYear() - 4}-01-01`;
                groupSql = "TO_CHAR(b.created_at, 'YYYY')";
                expGroupSql = "TO_CHAR(expense_date, 'YYYY')";
            } else if (!sDate) {
                const d = new Date(now.getTime() - 14 * 86400000);
                sDate = getISTDateString(d);
            }

            const [billRows, costRows, expRows, catRows, payRows] = await Promise.all([
                safeQuery(
                    `SELECT ${groupSql} AS bucket,
                            COALESCE(SUM(b.grand_total), 0) AS revenue,
                            COALESCE(SUM(b.grand_total - COALESCE(b.total_gst, 0)), 0) AS net_ex_gst
                     FROM bills b
                     WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (b.created_at)::date >= $1::date
                       AND (b.created_at)::date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT ${groupSql} AS bucket,
                            COALESCE(SUM(CASE WHEN COALESCE(b.total_cost, 0) > 0 THEN b.total_cost
                                ELSE COALESCE(
                                    NULLIF((SELECT SUM(COALESCE(bi.unit_cost, 0) * bi.qty) FROM bill_items bi WHERE bi.bill_id = b.id), 0),
                                    ROUND((b.grand_total - COALESCE(b.total_gst, 0)) * 0.75, 2)
                                ) END), 0) AS cogs
                     FROM bills b
                     WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (b.created_at)::date >= $1::date
                       AND (b.created_at)::date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    [sDate, eDate]
                ),
                queryExpensesWithFallback(
                    `SELECT ${expGroupSql} AS bucket, COALESCE(SUM(amount), 0) AS expenses
                     FROM shop_expenses
                     WHERE (${OPERATING_EXPENSE_FILTER}) AND expense_date >= $1::date AND expense_date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    `SELECT ${expGroupSql} AS bucket, COALESCE(SUM(amount), 0) AS expenses
                     FROM shop_expenses
                     WHERE expense_date >= $1::date AND expense_date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT COALESCE(NULLIF(bi.category,''), 'Other') AS category, COALESCE(SUM(bi.line_total), 0) AS total
                     FROM bill_items bi
                     JOIN bills b ON b.id = bi.bill_id
                     WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (b.created_at)::date >= $1::date
                       AND (b.created_at)::date <= $2::date
                     GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT COALESCE(NULLIF(payment_mode,''), 'Cash') AS payment_mode, COALESCE(SUM(grand_total), 0) AS total
                     FROM bills
                     WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (created_at)::date >= $1::date
                       AND (created_at)::date <= $2::date
                     GROUP BY 1 ORDER BY 2 DESC`,
                    [sDate, eDate]
                ),
            ]);

            const bucketMap = new Map();
            for (const r of billRows) {
                bucketMap.set(r.bucket, { revenue: +Number(r.revenue || 0).toFixed(2), netExGst: +Number(r.net_ex_gst || 0).toFixed(2), cogs: 0, gross: +Number(r.net_ex_gst || 0).toFixed(2), expenses: 0 });
            }
            for (const r of costRows) {
                const cur = bucketMap.get(r.bucket) || { revenue: 0, netExGst: 0, cogs: 0, gross: 0, expenses: 0 };
                cur.cogs = +Number(r.cogs || 0).toFixed(2);
                cur.gross = +(cur.netExGst - cur.cogs).toFixed(2);
                bucketMap.set(r.bucket, cur);
            }
            for (const r of expRows) {
                const cur = bucketMap.get(r.bucket) || { revenue: 0, netExGst: 0, cogs: 0, gross: 0, expenses: 0 };
                cur.expenses = +Number(r.expenses || 0).toFixed(2);
                bucketMap.set(r.bucket, cur);
            }
            const labels = Array.from(bucketMap.keys()).sort();
            const revenueSeries = labels.map((k) => bucketMap.get(k).revenue);
            const grossSeries = labels.map((k) => bucketMap.get(k).gross);
            const expenseSeries = labels.map((k) => bucketMap.get(k).expenses);
            const netSeries = labels.map((k) => +(bucketMap.get(k).gross - bucketMap.get(k).expenses).toFixed(2));

            return res.status(200).json({
                ok: true,
                range,
                labels,
                revenueSeries,
                grossSeries,
                expenseSeries,
                netSeries,
                categoryBreakdown: catRows,
                paymentBreakdown: payRows,
            });
        }

        // Default: full CEO Executive Overview
        const [summary, expenses, payables, staff, todayReceipts] = await Promise.all([
            computeSummary(period, startDate, endDate),
            queryExpensesWithFallback(
                `SELECT id, expense_date, expense_type, category, title, amount, status, payment_mode, salary_month FROM shop_expenses WHERE (${OPERATING_EXPENSE_FILTER}) ORDER BY expense_date DESC, id DESC LIMIT 50`,
                `SELECT id, expense_date, expense_type, category, title, amount, status, payment_mode, salary_month FROM shop_expenses ORDER BY expense_date DESC, id DESC LIMIT 50`
            ),
            queryWholesalePayablesList(),
            getStaffAttendanceOverview(),
            safeQuery(`
                SELECT id, bill_no, printed_bill_no, customer_name, customer_phone, payment_mode, grand_total, created_at
                FROM bills
                WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                  AND (created_at)::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
                ORDER BY created_at DESC, id DESC
                LIMIT 100
            `),
        ]);

        return res.status(200).json({ ok: true, summary, expenses, payables, staff, today_receipts: todayReceipts });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
};
