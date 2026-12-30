/** Dates by the shop's clock (India time). */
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
    const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
    if (p === "custom" && isDay(customStart) && (!customEnd || isDay(customEnd))) {
        return { start: customStart, end: customEnd || today, label: `${customStart} to ${customEnd || today}` };
    }
    return { start: "2000-01-01", end: "2099-12-31", label: "All Time" };
}

module.exports = { getISTDateString, getPeriodBounds };
