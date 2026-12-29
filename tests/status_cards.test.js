// "Is everything working?": what the owner is told in each situation. No database needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildStatus, shopIsOpen } = require("../lib/status_cards");

const NOON = Date.parse("2026-12-29T12:00:00+05:30");
const NIGHT = Date.parse("2026-12-29T23:30:00+05:30");
const ago = (now, min) => new Date(now - min * 60000).toISOString();
const base = (now) => ({
    copies: {
        neon: { connected: true, online: true, bills: 331, last_bill_at: ago(now, 30), saved_at: ago(now, 30) },
        supabase: { connected: true, online: true, bills: 330, last_bill_at: ago(now, 60), saved_at: ago(now, 60) },
    },
    session_secret_set: true, requests: { waiting: 0, refused: 0 }, today: { bills: 2, with_number: 2 },
    shop: { readable: true, last_change_at: ago(now, 30), sync_error: "", info_at: ago(now, 3), info: {
        version: "11.0.0", hours: { open: "10:00", close: "22:30" }, sync: { pending: 0, blocked: false, error: "" },
        checks: ["database", "whatsapp", "report", "printer", "scanner", "backup", "cloudcopy", "pc"].map((id) => ({ id, state: "good", text: id === "whatsapp" ? "Linked. Receipts go by themselves." : `${id} fine.` })),
        whatsapp: { days: [{ day: "2026-12-29", sent: 2, waiting: 0, failed: 0, unsure: 0, no_receipt: 0 }, { day: "2026-12-20", sent: 9, waiting: 0, failed: 4, unsure: 0, no_receipt: 0 }], not_sent_total: 0, not_sent: [], last_sent_at: ago(now, 30) },
    } },
});
const get = (r, id) => r.cards.find((c) => c.id === id);

test("all well: one line says so, and an old failure outside 7 days does not alarm", () => {
    const r = buildStatus(base(NOON), NOON);
    assert.deepEqual([r.state, r.headline], ["good", "Everything is working."]);
    assert.deepEqual([get(r, "whatsapp").numbers.today.sent, get(r, "whatsapp").numbers.week.sent], [2, 2]);
    assert.match(get(r, "supabase").text, /1 newer bill will come/, "one bill behind between two copies is normal");
});

test("the shop PC does not send its health yet: said so, never shown as 0 or as off", () => {
    const f = base(NOON); f.shop.info = null; f.shop.info_at = null;
    const r = buildStatus(f, NOON);
    assert.equal(r.state, "wait");
    for (const id of ["pc", "whatsapp"]) assert.equal(get(r, id).state, "wait", id);
    assert.equal(get(r, "printer"), undefined, "one note, not the same note five times");
    assert.equal(get(r, "whatsapp").numbers, undefined);
    assert.equal(get(r, "neon").state, "good");
});

test("PC off in shop hours is a problem; at night it is not, and old answers are not today's truth", () => {
    const day = base(NOON); day.shop.info_at = ago(NOON, 40);
    const a = buildStatus(day, NOON);
    assert.deepEqual([a.state, get(a, "pc").badge, get(a, "database").badge], ["bad", "Not connected", "Old answer"]);
    const night = base(NIGHT); night.shop.info_at = ago(NIGHT, 40);
    const b = buildStatus(night, NIGHT);
    assert.deepEqual([b.state, get(b, "pc").badge], ["good", "Shop closed"]);
    assert.match(b.headline, /closed/);
    const on = base(NIGHT); on.shop.info.checks.find((c) => c.id === "printer").state = "bad";
    assert.equal(buildStatus(on, NIGHT).state, "good", "the printer is switched off at night");
});

test("WhatsApp not linked, and messages that did not go", () => {
    const f = base(NOON), i = f.shop.info;
    i.checks.find((c) => c.id === "whatsapp").state = "bad";
    Object.assign(i.whatsapp.days[0], { sent: 1, waiting: 1, failed: 1, unsure: 1 });
    i.whatsapp.not_sent_total = 3;
    i.whatsapp.not_sent = [{ bill_no: "INV-9", state: "failed", at: ago(NOON, 5), why: "" }, { bill_no: "INV-8", state: "unsure", at: ago(NOON, 6), why: "" }, { bill_no: "INV-7", state: "link", at: ago(NOON, 7), why: "" }];
    const c = get(buildStatus(f, NOON), "whatsapp");
    assert.deepEqual([c.state, c.badge], ["bad", "Not linked"]);
    assert.match(c.text, /Scan the QR code/);
    assert.deepEqual(c.not_sent.map((r) => r.why.split(".")[0]), ["Not sent", "It may have gone", "Waiting for the QR code to be scanned on the shop PC"]);
});

test("Neon down, Supabase missing or far behind", () => {
    const down = base(NOON);
    down.copies.neon = { connected: true, online: false, reason: "It does not answer." };
    Object.assign(down.shop, { readable: false, info: null, info_at: null }); down.requests = null;
    const r = buildStatus(down, NOON);
    assert.equal(get(r, "neon").state, "bad");
    assert.match(get(r, "pc").text, /cannot be reached/);
    const none = base(NOON); none.copies.supabase = { connected: false, online: false };
    assert.deepEqual([get(buildStatus(none, NOON), "supabase").badge, buildStatus(none, NOON).state], ["Not connected", "good"]);
    const old = base(NOON); Object.assign(old.copies.supabase, { bills: 300, saved_at: ago(NOON, 60 * 24 * 7) });
    assert.equal(get(buildStatus(old, NOON), "supabase").badge, "31 bills behind");
});

test("shop hours that end after midnight", () => {
    assert.equal(shopIsOpen({ open: "10:00", close: "01:00" }, Date.parse("2026-12-29T00:30:00+05:30")), true);
    assert.equal(shopIsOpen({ open: "10:00", close: "22:30" }, NIGHT), false);
});
