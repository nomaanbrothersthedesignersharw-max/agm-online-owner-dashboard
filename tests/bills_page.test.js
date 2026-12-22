const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8").replace(/\r\n/g, "\n");
const from = html.indexOf("    function billDay(");
const group = new Function(`${html.slice(from, html.indexOf("    function dayText(", from))}; return groupBillsByMonth;`)();

test("bills page: by month, then day, newest first, whatever the row ids are", () => {
    const b = (id, bill_no, created_at, grand_total) => ({ id, bill_no, created_at, grand_total });
    const m = group([
        b(506, "INV-3", "2026-12-16T13:02:00+05:30", "0.10"),
        b(474, "INV-5", "2026-12-21T22:10:00+05:30", "0.20"),
        b(473, "INV-4", "2026-12-21T19:58:00+05:30", "0.10"),
        b(2, "INV-1", "2026-11-30T23:50:00+05:30", "5"),
        b(1, "INV-2", "2026-12-01T00:10:00+05:30", "7"),
    ]);
    assert.deepEqual(m.map((x) => x.key), ["2026-12", "2026-11"]);
    assert.deepEqual(m.flatMap((x) => x.days.flatMap((d) => d.rows.map((r) => r.bill_no))), ["INV-5", "INV-4", "INV-3", "INV-2", "INV-1"]);
    assert.equal(m[0].days[0].count, 2);
    assert.equal(m[0].days[0].paise, 30);
    assert.equal(m[0].count, 4);
});

test("a late-evening bill keeps its own date on a server running on UTC", () => {
    const { execFileSync } = require("child_process");
    const out = execFileSync(process.execPath, ["-e", `
        const p = require("./lib/db").getPool();
        const read = p.options.types.getTypeParser(1114, "text");
        console.log(read("2026-12-21 22:10:48.753").toISOString());
    `], { cwd: path.join(__dirname, ".."), env: { ...process.env, TZ: "UTC", PRIMARY_DATABASE_URL: "postgres://x@127.0.0.1:1/x" } });
    assert.equal(String(out).trim(), "2026-12-21T16:40:48.753Z");
});
