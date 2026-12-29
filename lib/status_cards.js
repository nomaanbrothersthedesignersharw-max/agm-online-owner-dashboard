/**
 * Turns the facts of api/status.js into what the owner reads: one line on top, then a few cards in plain words.
 *   state: good = working, warn = look at this, bad = not working, off = nothing wrong but nothing to show, wait = the shop PC does not send it yet
 * A fact that is not known is said to be not known; it is never shown as 0.
 */
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const HEARD_LIMIT = 12 * MIN; // the shop PC writes every 5 minutes
const COPY_LIMIT = 26 * HOUR; // the copy is made every 2 hours while the shop PC is on
const LABEL = { good: "Working", warn: "Look at this", bad: "Not working", off: "Not in use", wait: "Not known yet" };
const NOT_YET = "The shop PC does not send this yet. It fills by itself once the new version is installed there.";
const NOT_YET_PC = "It does not send its own checks yet. Its database, printer, scanner, daily backup and daily report appear here by themselves once the new version is installed there.";

const s = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const when = (t) => new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const istMinutes = (now) => { const d = new Date(now + 330 * MIN); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDay = (t) => new Date(new Date(t).getTime() + 330 * MIN).toISOString().slice(0, 10);
const toMinutes = (hhmm, or) => { const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || ""); return m ? Number(m[1]) * 60 + Number(m[2]) : or; };

function shopIsOpen(hours, now) {
    const open = toMinutes(hours && hours.open, 600), close = toMinutes(hours && hours.close, 1350), t = istMinutes(now);
    return close > open ? t >= open && t < close : t >= open || t < close; // closes after midnight
}

function databaseText(c) {
    return `${s(c.bills, "bill")}. Newest bill: ${c.last_bill_at ? when(c.last_bill_at) : "none"}. Last change saved: ${c.saved_at ? when(c.saved_at) : "not known"}.`;
}

function buildStatus(f, now = Date.now()) {
    const { info, info_at, last_change_at, sync_error, readable } = f.shop;
    const heardAgo = info_at ? now - new Date(info_at).getTime() : Infinity;
    const fresh = Boolean(info) && heardAgo < HEARD_LIMIT;
    const isOpen = shopIsOpen(info && info.hours, now);
    const check = (id) => (info && (info.checks || []).find((c) => c.id === id)) || null;
    const card = (id, group, title, state, text, more = {}) => ({ id, group, title, state, badge: LABEL[state], text, ...more });
    /** One of the shop PC's own checks. An old answer is not shown as today's truth. */
    const fromShop = (id, title, group = "shop") => {
        const c = check(id);
        if (!c) return card(id, group, title, "wait", "The shop PC did not send this.");
        if (fresh && !isOpen && c.state === "bad" && ["printer", "scanner"].includes(id)) return card(id, group, title, "off", c.text, { badge: "Shop closed" });
        return fresh ? card(id, group, title, c.state, c.text) : card(id, group, title, "off", `When last heard: ${c.text}`, { badge: "Old answer" });
    };
    const cards = [];

    // The shop PC
    const change = last_change_at ? ` Its last bill or change arrived ${when(last_change_at)}.` : "";
    if (!readable) cards.push(card("pc", "shop", "Shop PC", "wait", "The main data cannot be reached, so this is not known now."));
    else if (!info) cards.push(card("pc", "shop", "Shop PC", "wait", `${change.trim()} ${NOT_YET_PC}`.trim()));
    else if (fresh && info.sync && (info.sync.blocked || info.sync.error)) {
        cards.push(card("pc", "shop", "Shop PC", info.sync.blocked ? "bad" : "warn", info.sync.blocked
            ? "It is on, but it has stopped sending because many records would be deleted at once. Open Showroom, Settings, on the shop PC and answer the question there."
            : `It is on, but the last sending had a problem: ${info.sync.error} It tries again by itself.${change}`));
    } else if (fresh) {
        const waiting = info.sync && info.sync.pending ? ` ${s(info.sync.pending, "change")} waiting to be sent.` : " Everything has been sent.";
        cards.push(card("pc", "shop", "Shop PC", "good", `On and connected. Last heard ${when(info_at)}.${waiting}${change}`, { badge: "Connected" }));
    } else if (!isOpen) cards.push(card("pc", "shop", "Shop PC", "off", `The shop is closed at this hour. Last heard ${when(info_at)}.`, { badge: "Shop closed" }));
    else cards.push(card("pc", "shop", "Shop PC", "bad", `Nothing heard since ${when(info_at)}. The PC is off, the program is closed or the internet is down. Bills made there are safe on that PC and arrive by themselves.`, { badge: "Not connected" }));
    if (info) cards.push(fromShop("database", "Shop's own database (works offline)"), fromShop("printer", "Receipt printer"), fromShop("scanner", "Scanner"), fromShop("backup", "Daily backup on the shop PC"));

    // Messages
    const link = check("whatsapp");
    const wa = info && info.whatsapp;
    if (!wa) cards.push(card("whatsapp", "messages", "WhatsApp to customers", "wait", readable ? NOT_YET : "The main data cannot be reached, so this is not known now."));
    else {
        const zero = { sent: 0, waiting: 0, failed: 0, unsure: 0, no_receipt: 0 };
        const day = istDay(now), weekFrom = istDay(now - 6 * 24 * HOUR);
        const today = { ...zero, ...(wa.days.find((d) => d.day === day) || {}) };
        const week = wa.days.filter((d) => d.day >= weekFrom).reduce((a, d) => Object.fromEntries(Object.keys(zero).map((k) => [k, a[k] + (d[k] || 0)])), zero);
        const linkBad = fresh && link && link.state === "bad";
        const lost = week.failed + week.unsure;
        const state = linkBad ? "bad" : lost || (fresh && link && link.state === "warn") ? "warn" : fresh ? "good" : "off";
        const lines = [];
        if (linkBad) lines.push("WhatsApp is not linked on the shop PC. Scan the QR code there once; the waiting messages then go by themselves.");
        else if (link && fresh) lines.push(/not sent by themselves/.test(link.text) ? "Linked, but receipts are not sent by themselves. Turn it on in the shop program: Settings, WhatsApp." : "Linked. Receipts go by themselves.");
        if (!fresh) lines.push(`These numbers are from ${when(info_at)}.`);
        if (wa.last_sent_at) lines.push(`Last message sent ${when(wa.last_sent_at)}.`);
        if (f.today && today.sent + today.waiting + today.failed + today.unsure < f.today.with_number) lines.push(`Today ${s(f.today.with_number, "bill has", "bills have")} a mobile number.`);
        if (week.no_receipt) lines.push(`${s(week.no_receipt, "message")} went without the receipt PDF in 7 days.`);
        cards.push(card("whatsapp", "messages", "WhatsApp to customers", state, lines.join(" "), {
            badge: linkBad ? "Not linked" : lost ? `${lost} not sent` : LABEL[state],
            numbers: { today, week },
            not_sent_total: wa.not_sent_total,
            not_sent: (wa.not_sent || []).map((r) => ({ bill_no: r.bill_no, at: when(r.at), state: r.state, why: {
                waiting: "Waiting. It goes by itself.",
                link: "Waiting for the QR code to be scanned on the shop PC.",
                unsure: "It may have gone. Check the chat on the shop's WhatsApp before sending again.",
            }[r.state] || r.why || "Not sent." })),
        }));
    }
    if (info) cards.push(fromShop("report", "Daily report to you", "messages"));

    // Online
    const { neon, supabase } = f.copies;
    cards.push(neon.online ? card("neon", "online", "Main online data (Neon)", "good", databaseText(neon)) : card("neon", "online", "Main online data (Neon)", "bad", neon.reason || "It does not answer."));
    const copyTitle = "Second online copy (Supabase)";
    if (!supabase.connected) {
        const shopSide = check("cloudcopy");
        cards.push(card("supabase", "online", copyTitle, "off", `This dashboard is not connected to it yet. Add the link in Vercel as SUPABASE_DATABASE_URL.${shopSide && fresh ? ` The shop PC says: ${shopSide.text}` : ""}`, { badge: "Not connected" }));
    } else if (!supabase.online) cards.push(card("supabase", "online", copyTitle, "bad", supabase.reason || "It does not answer."));
    else {
        const behind = neon.online ? Math.max(0, neon.bills - supabase.bills) : 0;
        const old = !supabase.saved_at || now - new Date(supabase.saved_at).getTime() > COPY_LIMIT;
        const text = databaseText(supabase);
        if (behind && old) cards.push(card("supabase", "online", copyTitle, "warn", `${text} It is ${s(behind, "bill")} behind. Turn on the Supabase backup in Settings on the shop PC.`, { badge: `${s(behind, "bill")} behind` }));
        else cards.push(card("supabase", "online", copyTitle, "good", `${text}${behind ? ` ${s(behind, "newer bill")} will come with the next copy (every 2 hours).` : ""}${neon.online ? "" : " Newer bills may be missing here."}`));
        if (!f.session_secret_set) cards.push(card("secret", "online", "Staying signed in when Neon is down", "warn", "Add SESSION_SECRET (32 or more random letters and numbers) in Vercel. Without it you cannot open the copy while Neon is down.", { badge: "One step left" }));
    }
    const q = f.requests;
    if (!q) cards.push(card("requests", "online", "Your requests to the shop", "wait", "This could not be read now."));
    else cards.push(card("requests", "online", "Your requests to the shop", q.refused ? "warn" : "good",
        [q.waiting ? `${s(q.waiting, "request")} waiting for the shop PC.` : "Nothing is waiting.", q.refused ? `${s(q.refused, "request")} refused in the last 7 days.` : ""].filter(Boolean).join(" "),
        { badge: q.refused ? `${q.refused} refused` : q.waiting ? `${q.waiting} waiting` : "Nothing waiting" }));

    if (sync_error && !info) cards[0].text += ` The last sending had a problem.`;

    const wrong = cards.filter((c) => c.state === "bad" || c.state === "warn");
    const unknown = cards.filter((c) => c.state === "wait").length;
    const headline = wrong.length ? `${s(wrong.length, "thing needs", "things need")} your attention: ${wrong.map((c) => c.title).join(", ")}.`
        : unknown ? "Nothing wrong was found, but the shop PC does not send everything yet."
        : fresh ? "Everything is working." : "Nothing wrong was found. The shop PC is off because the shop is closed.";
    return { state: wrong.some((c) => c.state === "bad") ? "bad" : wrong.length ? "warn" : unknown ? "wait" : "good", headline, cards };
}

module.exports = { buildStatus, shopIsOpen };
