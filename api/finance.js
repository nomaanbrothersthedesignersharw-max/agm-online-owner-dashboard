const { queryRead, queryWrite } = require("../lib/db");

async function safeQuery(sql, params = []) {
    try {
        return (await queryRead(sql, params)).rows || [];
    } catch (_) {
        return [];
    }
}

function getPeriodBounds(period = "all", customStart = "", customEnd = "") {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const p = String(period || "all").toLowerCase();
    if (p === "today") return { start: today, end: today, label: "Today" };
    if (p === "week") {
        const d = new Date(now);
        d.setDate(d.getDate() - 6);
        return { start: d.toISOString().slice(0, 10), end: today, label: "Last 7 Days" };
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
    const todayStr = new Date().toISOString().slice(0, 10);

    const [grossRows, expRows, wholesaleRows, staffRows] = await Promise.all([
        safeQuery(`
            SELECT
                COUNT(DISTINCT b.id)::int AS bills_count,
                COALESCE(SUM(bi.line_total), 0) AS total_sales_lines,
                COALESCE(SUM(COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty), 0) AS total_cost_lines,
                COALESCE(SUM(bi.line_total - (COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty)), 0) AS total_gross,
                COALESCE(SUM(CASE WHEN b.created_at::date = CURRENT_DATE THEN bi.line_total - (COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty) ELSE 0 END), 0) AS today_gross
            FROM bill_items bi
            JOIN bills b ON b.id = bi.bill_id
            LEFT JOIN garments g ON g.id = bi.garment_id
            WHERE COALESCE(b.status, 'COMPLETED') != 'VOID'
              AND b.created_at::date >= $1::date AND b.created_at::date <= $2::date
        `, [bounds.start, bounds.end]),
        safeQuery(`
            SELECT
                COALESCE(SUM(amount), 0) AS all_total,
                COALESCE(SUM(CASE WHEN expense_date = CURRENT_DATE THEN amount ELSE 0 END), 0) AS all_today,
                COALESCE(SUM(CASE WHEN status = 'PAID' THEN amount ELSE 0 END), 0) AS paid_total,
                COALESCE(SUM(CASE WHEN status = 'PAID' AND expense_date = CURRENT_DATE THEN amount ELSE 0 END), 0) AS paid_today,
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
    ]);

    const g = grossRows[0] || {};
    const e = expRows[0] || {};
    const w = wholesaleRows[0] || {};
    const st = staffRows[0] || {};

    const totalSales = Number(g.total_sales_lines || 0);
    const totalCost = Number(g.total_cost_lines || 0);
    const totalGross = Number(g.total_gross || 0);
    const todayGross = Number(g.today_gross || 0);
    const allExpTotal = Number(e.all_total || 0);
    const allExpToday = Number(e.all_today || 0);
    const paidTotal = Number(e.paid_total || 0);
    const paidToday = Number(e.paid_today || 0);
    const netAfterAll = +(totalGross - allExpTotal).toFixed(2);
    const netTodayAfterAll = +(todayGross - allExpToday).toFixed(2);
    const grossMarginPct = totalSales > 0 ? +((totalGross / totalSales) * 100).toFixed(1) : 0;
    const netMarginPct = totalSales > 0 ? +((netAfterAll / totalSales) * 100).toFixed(1) : 0;

    return {
        period_label: bounds.label,
        bills_count: Number(g.bills_count || 0),
        total_sales_lines: +totalSales.toFixed(2),
        total_cost_lines: +totalCost.toFixed(2),
        gross_profit_total: +totalGross.toFixed(2),
        gross_profit_share: +totalGross.toFixed(2),
        gross_profit_today: +todayGross.toFixed(2),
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
    const todayStr = new Date().toISOString().slice(0, 10);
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

            if (action === "addExpense") {
                const title = String(body.title || "").trim();
                const category = String(body.category || "Shop Maintenance").trim();
                const amount = Number(body.amount || 0);
                const status = String(body.status || "PAID").toUpperCase() === "PENDING" ? "PENDING" : "PAID";
                const mode = String(body.payment_mode || "Cash");
                if (!title || amount <= 0) return res.status(400).json({ ok: false, error: "Title and positive amount required" });
                await queryWrite(
                    `INSERT INTO shop_expenses (expense_date, expense_type, category, title, amount, status, paid_at, payment_mode)
                     VALUES (CURRENT_DATE, 'SHOP_MAINTENANCE', $1, $2, $3, $4, CASE WHEN $4='PAID' THEN NOW() ELSE NULL END, $5)`,
                    [category, title, amount, status, mode]
                );
                return res.status(200).json({ ok: true });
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

            return res.status(400).json({ ok: false, error: "Unknown POST action" });
        }

        if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

        const period = String((req.query && req.query.period) || "all");
        const startDate = String((req.query && req.query.startDate) || "");
        const endDate = String((req.query && req.query.endDate) || "");

        if (action === "summary") {
            const summary = await computeSummary(period, startDate, endDate);
            return res.status(200).json({ ok: true, summary });
        }

        if (action === "biAnalytics") {
            const range = String((req.query && req.query.range) || "daily").toLowerCase();
            const now = new Date();
            let sDate = startDate;
            let eDate = endDate || now.toISOString().slice(0, 10);
            let groupSql = "TO_CHAR(b.created_at::date, 'YYYY-MM-DD')";
            let expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM-DD')";

            if (range === "daily") {
                const d = new Date(now);
                d.setDate(d.getDate() - 29);
                sDate = sDate || d.toISOString().slice(0, 10);
            } else if (range === "monthly") {
                const d = new Date(now.getFullYear(), now.getMonth() - 11, 1);
                sDate = sDate || d.toISOString().slice(0, 10);
                groupSql = "TO_CHAR(b.created_at, 'YYYY-MM')";
                expGroupSql = "TO_CHAR(expense_date, 'YYYY-MM')";
            } else if (range === "yearly") {
                sDate = sDate || `${now.getFullYear() - 4}-01-01`;
                groupSql = "TO_CHAR(b.created_at, 'YYYY')";
                expGroupSql = "TO_CHAR(expense_date, 'YYYY')";
            } else if (!sDate) {
                const d = new Date(now);
                d.setDate(d.getDate() - 14);
                sDate = d.toISOString().slice(0, 10);
            }

            const [salesRows, expRows, catRows, payRows] = await Promise.all([
                safeQuery(
                    `SELECT ${groupSql} AS bucket,
                            COALESCE(SUM(bi.line_total), 0) AS revenue,
                            COALESCE(SUM(bi.line_total - (COALESCE(NULLIF(bi.unit_cost, 0), g.cost_price, 0) * bi.qty)), 0) AS gross_profit
                     FROM bill_items bi
                     JOIN bills b ON b.id = bi.bill_id
                     LEFT JOIN garments g ON g.id = bi.garment_id
                     WHERE b.created_at::date >= $1::date AND b.created_at::date <= $2::date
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
                     WHERE b.created_at::date >= $1::date AND b.created_at::date <= $2::date
                     GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
                    [sDate, eDate]
                ),
                safeQuery(
                    `SELECT COALESCE(NULLIF(payment_mode,''), 'Cash') AS payment_mode, COALESCE(SUM(grand_total), 0) AS total
                     FROM bills
                     WHERE created_at::date >= $1::date AND created_at::date <= $2::date
                     GROUP BY 1 ORDER BY 2 DESC`,
                    [sDate, eDate]
                ),
            ]);

            const bucketMap = new Map();
            for (const r of salesRows) {
                bucketMap.set(r.bucket, { revenue: +Number(r.revenue || 0).toFixed(2), gross: +Number(r.gross_profit || 0).toFixed(2), expenses: 0 });
            }
            for (const r of expRows) {
                const cur = bucketMap.get(r.bucket) || { revenue: 0, gross: 0, expenses: 0 };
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
        const [summary, expenses, payables, staff] = await Promise.all([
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
        ]);

        return res.status(200).json({ ok: true, summary, expenses, payables, staff });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
};
