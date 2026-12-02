const { queryRead, queryWrite } = require("../lib/db");

async function safeQuery(sql, params = []) {
    try {
        return (await queryRead(sql, params)).rows || [];
    } catch (_) {
        return [];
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

async function computeSummary(period = "all", customStart = "", customEnd = "") {
    const bounds = getPeriodBounds(period, customStart, customEnd);
    const todayStr = getISTDateString();

    const [billRows, costRows, expRows, wholesaleRows, staffRows, stockRows] = await Promise.all([
        safeQuery(`
            SELECT
                COUNT(*)::int AS bills_count,
                COALESCE(SUM(grand_total), 0) AS total_revenue,
                COALESCE(SUM(CASE WHEN (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN grand_total ELSE 0 END), 0) AS today_revenue,
                COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS today_bills,
                COUNT(DISTINCT CASE WHEN (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN COALESCE(NULLIF(TRIM(customer_phone), ''), NULLIF(TRIM(customer_name), ''), CAST(id AS TEXT)) END)::int AS today_customers,
                COALESCE(SUM(grand_total - COALESCE(total_gst, 0)), 0) AS total_net_ex_gst,
                COALESCE(SUM(CASE WHEN (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN (grand_total - COALESCE(total_gst, 0)) ELSE 0 END), 0) AS today_net_ex_gst,
                COALESCE(SUM(COALESCE(discount_amount, 0)), 0) AS total_discount
            FROM bills
            WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
              AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
              AND (created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
        `, [bounds.start, bounds.end]),
        safeQuery(`
            SELECT
                COALESCE(SUM(COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty), 0) AS total_cost_lines,
                COALESCE(SUM(CASE WHEN (b.created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty ELSE 0 END), 0) AS today_cost_lines
            FROM bill_items bi
            JOIN bills b ON b.id = bi.bill_id
            LEFT JOIN garments g ON g.id = bi.garment_id
            WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
              AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
              AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
        `, [bounds.start, bounds.end]),
        safeQuery(`
            SELECT
                COALESCE(SUM(amount), 0) AS all_total,
                COALESCE(SUM(CASE WHEN expense_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN amount ELSE 0 END), 0) AS all_today,
                COALESCE(SUM(CASE WHEN status = 'PAID' THEN amount ELSE 0 END), 0) AS paid_total,
                COALESCE(SUM(CASE WHEN status = 'PAID' AND expense_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date THEN amount ELSE 0 END), 0) AS paid_today,
                COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
                COALESCE(SUM(CASE WHEN status = 'PENDING' THEN amount ELSE 0 END), 0) AS pending_amount
            FROM shop_expenses
            WHERE expense_date >= $1::date AND expense_date <= $2::date
        `, [bounds.start, bounds.end]),
        safeQuery(`
            SELECT
                COUNT(*) FILTER (WHERE COALESCE(payment_status, 'PENDING') != 'PAID' AND COALESCE(balance_pending, grand_total - paid_amount, 0) > 0)::int AS pending_count,
                COALESCE(SUM(CASE WHEN COALESCE(payment_status, 'PENDING') != 'PAID' THEN GREATEST(0, COALESCE(balance_pending, grand_total - paid_amount, 0)) ELSE 0 END), 0) AS pending_amount
            FROM purchase_bills
        `),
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
    ]);

    const b = billRows[0] || {};
    const c = costRows[0] || {};
    const e = expRows[0] || {};
    const w = wholesaleRows[0] || {};
    const st = staffRows[0] || {};
    const sk = stockRows[0] || {};

    const totalRevenue = Number(b.total_revenue || 0);
    const todayRevenue = Number(b.today_revenue || 0);
    const totalNetExGst = Number(b.total_net_ex_gst || 0);
    const todayNetExGst = Number(b.today_net_ex_gst || 0);
    const totalCost = Number(c.total_cost_lines || 0);
    const todayCost = Number(c.today_cost_lines || 0);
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

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const action = String((req.query && req.query.action) || "overview");

    try {
        // WRITE ACTIONS (One-Click Attendance, Month-End Salary Pay, Quick Expense)
        if (req.method === "POST") {
            const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
            if (action === "markAttendance") {
                const sid = Number(body.staff_id || 0);
                const attDate = String(body.att_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
                const status = String(body.status || "PRESENT");
                if (!sid) return res.status(400).json({ ok: false, error: "staff_id required" });
                await queryWrite(
                    `INSERT INTO staff_attendance (staff_id, att_date, status, advance_taken)
                     VALUES ($1, $2::date, $3, 0)
                     ON CONFLICT (staff_id, att_date) DO UPDATE SET status = EXCLUDED.status`,
                    [sid, attDate, status]
                );
                return res.status(200).json({ ok: true, staff_id: sid, att_date: attDate, status });
            }

            if (action === "paySalary") {
                const sid = Number(body.staff_id || 0);
                const ym = String(body.month || new Date().toISOString().slice(0, 7)).slice(0, 7);
                const mode = String(body.payment_mode || "Cash");
                const amount = Number(body.amount || 0);
                const staffName = String(body.staff_name || "Staff");
                if (!sid) return res.status(400).json({ ok: false, error: "staff_id required" });

                const existing = await safeQuery(
                    "SELECT id FROM shop_expenses WHERE staff_id = $1 AND expense_type = 'STAFF_SALARY' AND salary_month = $2 LIMIT 1",
                    [sid, ym]
                );
                if (existing.length > 0) {
                    await queryWrite(
                        "UPDATE shop_expenses SET amount=$1, status='PAID', paid_at=NOW(), payment_mode=$2 WHERE id=$3",
                        [amount, mode, existing[0].id]
                    );
                } else {
                    await queryWrite(
                        `INSERT INTO shop_expenses (expense_date, expense_type, category, title, staff_id, salary_month, amount, status, paid_at, payment_mode, notes)
                         VALUES (CURRENT_DATE, 'STAFF_SALARY', 'Staff Salary', $1, $2, $3, $4, 'PAID', NOW(), $5, 'Paid via Owner Dashboard')`,
                        [`Salary ${ym} — ${staffName}`, sid, ym, amount, mode]
                    );
                }
                return res.status(200).json({ ok: true, paid: true, month: ym, amount, mode });
            }

            if (action === "addExpense" || action === "addStaff" || action === "addPayable") {
                return res.status(403).json({
                    ok: false,
                    error: "Adding new records is disabled on Online Dashboard. Please add in Offline Showroom Software (Edit is enabled here).",
                });
            }

            if (action === "markExpensePaid") {
                const id = Number(body.id || 0);
                if (!id) return res.status(400).json({ ok: false, error: "Expense ID required" });
                await queryWrite("UPDATE shop_expenses SET status='PAID', paid_at=NOW() WHERE id=$1", [id]);
                return res.status(200).json({ ok: true });
            }

            if (action === "deleteExpense") {
                const id = Number(body.id || 0);
                if (!id) return res.status(400).json({ ok: false, error: "Expense ID required" });
                await queryWrite("DELETE FROM shop_expenses WHERE id=$1", [id]);
                return res.status(200).json({ ok: true });
            }

            if (action === "deleteStaff") {
                const id = Number(body.id || 0);
                if (!id) return res.status(400).json({ ok: false, error: "Staff ID required" });
                await queryWrite("DELETE FROM staff_attendance WHERE staff_id=$1", [id]);
                await queryWrite("UPDATE shop_expenses SET staff_id=NULL WHERE staff_id=$1", [id]);
                await queryWrite("DELETE FROM staff_members WHERE id=$1", [id]);
                return res.status(200).json({ ok: true });
            }

            if (action === "deletePayable") {
                const id = Number(body.id || 0);
                if (!id) return res.status(400).json({ ok: false, error: "Wholesale Bill ID required" });
                await queryWrite("DELETE FROM supplier_payments WHERE purchase_bill_id=$1", [id]).catch(() => {});
                await queryWrite("DELETE FROM purchase_bills WHERE id=$1", [id]);
                return res.status(200).json({ ok: true });
            }

            if (action === "addStaff") {
                const fullName = String(body.full_name || "").trim();
                const role = String(body.role || "Sales Executive").trim();
                const phone = String(body.phone || "").trim();
                const salary = Math.max(0, Number(body.monthly_salary || 0));
                if (!fullName) return res.status(400).json({ ok: false, error: "Staff name is required." });
                await queryWrite(
                    "INSERT INTO staff_members (full_name, role, phone, monthly_salary, active) VALUES ($1,$2,$3,$4,TRUE)",
                    [fullName, role, phone, salary]
                );
                return res.status(200).json({ ok: true });
            }

            if (action === "editStaff") {
                const id = Number(body.id || 0);
                const fullName = String(body.full_name || "").trim();
                const role = String(body.role || "Sales Executive").trim();
                const phone = String(body.phone || "").trim();
                const salary = Math.max(0, Number(body.monthly_salary || 0));
                if (!id || !fullName) return res.status(400).json({ ok: false, error: "Valid staff ID and name required." });
                await queryWrite(
                    "UPDATE staff_members SET full_name=$1, role=$2, phone=$3, monthly_salary=$4 WHERE id=$5",
                    [fullName, role, phone, salary, id]
                );
                return res.status(200).json({ ok: true });
            }

            if (action === "editExpense") {
                const id = Number(body.id || 0);
                const title = String(body.title || "").trim();
                const category = String(body.category || "Shop Maintenance").trim();
                const amount = Number(body.amount || 0);
                const status = String(body.status || "PAID").toUpperCase() === "PENDING" ? "PENDING" : "PAID";
                const mode = String(body.payment_mode || "Cash");
                if (!id || !title || amount <= 0) return res.status(400).json({ ok: false, error: "Valid ID, title, and amount required." });
                await queryWrite(
                    "UPDATE shop_expenses SET title=$1, category=$2, amount=$3, status=$4::text, payment_mode=$5, paid_at=CASE WHEN $4::text='PAID' THEN COALESCE(paid_at, NOW()) ELSE NULL END WHERE id=$6",
                    [title, category, amount, status, mode, id]
                );
                return res.status(200).json({ ok: true });
            }

            if (action === "editPayable") {
                const id = Number(body.id || 0);
                const supplier = String(body.supplier_name || "").trim();
                const invNo = String(body.invoice_no || "").trim();
                const summaryTxt = String(body.garment_summary || "").trim();
                const totalAmt = Math.max(0, Number(body.grand_total || 0));
                const paidAmt = Math.max(0, Number(body.paid_amount || 0));
                const dueDate = body.due_date ? String(body.due_date).slice(0, 10) : null;
                if (!id || !supplier || totalAmt <= 0) return res.status(400).json({ ok: false, error: "Valid ID, dealer name, and total required." });
                const bal = +Math.max(0, totalAmt - paidAmt).toFixed(2);
                const st = bal <= 0 ? "PAID" : (paidAmt > 0 ? "PARTIAL" : "PENDING");
                await queryWrite(
                    "UPDATE purchase_bills SET supplier_name=$1, invoice_no=$2, garment_summary=$3, grand_total=$4, paid_amount=$5, balance_pending=$6, payment_status=$7, due_date=$8::date WHERE id=$9",
                    [supplier, invNo, summaryTxt, totalAmt, paidAmt, bal, st, dueDate, id]
                );
                return res.status(200).json({ ok: true });
            }

            if (action === "addPayable") {
                const supplier = String(body.supplier_name || "").trim();
                const invNo = String(body.invoice_no || "").trim();
                const summaryTxt = String(body.garment_summary || "").trim();
                const totalAmt = Math.max(0, Number(body.grand_total || 0));
                const paidAmt = Math.max(0, Number(body.paid_amount || 0));
                const dueDate = body.due_date ? String(body.due_date).slice(0, 10) : null;
                if (!supplier || totalAmt <= 0) return res.status(400).json({ ok: false, error: "Dealer name and total amount required." });
                const bal = +Math.max(0, totalAmt - paidAmt).toFixed(2);
                const st = bal <= 0 ? "PAID" : (paidAmt > 0 ? "PARTIAL" : "PENDING");
                const pNo = `PB-${Date.now().toString().slice(-6)}`;
                await queryWrite(
                    `INSERT INTO purchase_bills (purchase_no, supplier_name, invoice_no, garment_summary, grand_total, paid_amount, balance_pending, payment_status, due_date)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date)`,
                    [pNo, supplier, invNo, summaryTxt, totalAmt, paidAmt, bal, st, dueDate]
                );
                return res.status(200).json({ ok: true });
            }

            if (action === "recordPayablePayment") {
                const id = Number(body.id || 0);
                const payAmt = Math.max(0, Number(body.amount || 0));
                const mode = String(body.payment_mode || "Cash");
                if (!id || payAmt <= 0) return res.status(400).json({ ok: false, error: "Valid bill ID and amount required." });
                const rows = await safeQuery("SELECT * FROM purchase_bills WHERE id = $1 LIMIT 1", [id]);
                if (!rows.length) return res.status(404).json({ ok: false, error: "Dealer invoice not found." });
                const row = rows[0];
                const newPaid = +(Number(row.paid_amount || 0) + payAmt).toFixed(2);
                const newBal = +Math.max(0, Number(row.grand_total || 0) - newPaid).toFixed(2);
                const newSt = newBal <= 0 ? "PAID" : "PARTIAL";
                await queryWrite(
                    "UPDATE purchase_bills SET paid_amount=$1, balance_pending=$2, payment_status=$3 WHERE id=$4",
                    [newPaid, newBal, newSt, id]
                );
                await queryWrite(
                    "INSERT INTO supplier_payments (purchase_bill_id, supplier_id, amount, payment_mode, remarks) VALUES ($1,$2,$3,$4,'Paid via Owner Dashboard')",
                    [id, row.supplier_id || null, payAmt, mode]
                ).catch(() => {});
                return res.status(200).json({ ok: true, balance_pending: newBal, payment_status: newSt });
            }

            if (action === "saveBusinessSettings") {
                // Auto-ensure extended owner profile columns exist safely on store_settings
                const extraCols = [
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS owner_name VARCHAR(150) NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS alt_phone VARCHAR(50) NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS email VARCHAR(150) NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS city VARCHAR(100) NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS website_url TEXT NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS instagram_url TEXT NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS facebook_url TEXT NOT NULL DEFAULT ''",
                    "ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS google_review_url TEXT NOT NULL DEFAULT ''",
                ];
                for (const ddl of extraCols) { await queryWrite(ddl).catch(() => {}); }
                await queryWrite(
                    `UPDATE store_settings
                     SET store_name=$1, owner_name=$2, phone=$3, alt_phone=$4, email=$5, gstin=$6,
                         address_line1=$7, address_line2=$8, city=$9, website_url=$10,
                         instagram_url=$11, facebook_url=$12, google_review_url=$13,
                         footer_note=$14, updated_at=NOW()
                     WHERE id = 1`,
                    [
                        String(body.store_name || "Groom's Gallery").trim(),
                        String(body.owner_name || "").trim(),
                        String(body.phone || "").trim(),
                        String(body.alt_phone || "").trim(),
                        String(body.email || "").trim(),
                        String(body.gstin || "").trim(),
                        String(body.address_line1 || "").trim(),
                        String(body.address_line2 || "").trim(),
                        String(body.city || "").trim(),
                        String(body.website_url || "").trim(),
                        String(body.instagram_url || "").trim(),
                        String(body.facebook_url || "").trim(),
                        String(body.google_review_url || "").trim(),
                        String(body.footer_note || "").trim(),
                    ]
                );
                return res.status(200).json({ ok: true, message: "Business profile saved to Neon Cloud." });
            }

            return res.status(400).json({ ok: false, error: "Unknown POST action" });
        }

        if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

        const period = String((req.query && req.query.period) || "all");
        const startDate = String((req.query && req.query.startDate) || "");
        const endDate = String((req.query && req.query.endDate) || "");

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
            let groupSql = "TO_CHAR((b.created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')";
            let expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM-DD')";

            if (range === "daily") {
                const d = new Date(now.getTime() - 29 * 86400000);
                sDate = sDate || getISTDateString(d);
            } else if (range === "monthly") {
                const d = new Date(now.getFullYear(), now.getMonth() - 11, 1);
                sDate = sDate || getISTDateString(d);
                groupSql = "TO_CHAR(b.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')";
                expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM')";
            } else if (range === "yearly") {
                sDate = sDate || `${now.getFullYear() - 4}-01-01`;
                groupSql = "TO_CHAR(b.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY')";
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
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT ${groupSql} AS bucket,
                            COALESCE(SUM(COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty), 0) AS cogs
                     FROM bill_items bi
                     JOIN bills b ON b.id = bi.bill_id
                     LEFT JOIN garments g ON g.id = bi.garment_id
                     WHERE COALESCE(b.status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
                     GROUP BY 1 ORDER BY 1 ASC`,
                    [sDate, eDate]
                ),
                safeQuery(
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
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
                       AND (b.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
                     GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT COALESCE(NULLIF(payment_mode,''), 'Cash') AS payment_mode, COALESCE(SUM(grand_total), 0) AS total
                     FROM bills
                     WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                       AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1::date
                       AND (created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date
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
            safeQuery("SELECT id, expense_date, expense_type, category, title, amount, status, payment_mode, salary_month FROM shop_expenses ORDER BY expense_date DESC, id DESC LIMIT 40"),
            safeQuery(`
                SELECT pb.id, pb.purchase_no, pb.supplier_name, pb.invoice_no, pb.grand_total, pb.paid_amount,
                       COALESCE(pb.balance_pending, GREATEST(0, pb.grand_total - pb.paid_amount)) AS balance_pending,
                       pb.payment_status, pb.due_date, pb.garment_summary
                FROM purchase_bills pb
                ORDER BY CASE WHEN COALESCE(pb.payment_status,'PENDING')='PAID' THEN 1 ELSE 0 END, pb.id DESC
                LIMIT 30
            `),
            getStaffAttendanceOverview(),
            safeQuery(`
                SELECT id, bill_no, customer_name, customer_phone, payment_mode, grand_total, created_at
                FROM bills
                WHERE COALESCE(status, 'COMPLETED') NOT IN ('VOID', 'CANCELLED', 'DELETED')
                  AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
                ORDER BY id DESC
                LIMIT 50
            `),
        ]);

        return res.status(200).json({ ok: true, summary, expenses, payables, staff, today_receipts: todayReceipts });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
};
