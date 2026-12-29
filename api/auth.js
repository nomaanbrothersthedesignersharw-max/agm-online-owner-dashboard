const {
    MIN_PASSWORD_LEN,
    REVOKED_PIN,
    hashPassword,
    checkPassword,
    getAuthRow,
    getSession,
    getSessionWithoutNeon,
    ensureSessionSecret,
    setSessionCookie,
    clearSessionCookie,
    clientIp,
    isLoginBlocked,
    recordLoginAttempt,
    isSameOrigin,
    parseBody,
    _resetVersionCache,
} = require("../lib/auth");
const { queryWrite, isUnreachable, hasCopy } = require("../lib/db");

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const action = String((req.query && req.query.action) || (req.method === "GET" ? "status" : "login"));

    try {
        await ensureSessionSecret();

        if (req.method === "GET" || action === "status") {
            const sess = await getSession(req).catch((err) => {
                if (isUnreachable(err)) throw err; // answered below: a signed-in device may stay in and read the copy
                return null;
            });
            return res.status(200).json({ ok: true, authenticated: Boolean(sess), role: sess ? "owner" : null });
        }

        if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
        if (!isSameOrigin(req)) return res.status(403).json({ ok: false, error: "Cross-site request refused." });

        const body = parseBody(req);

        if (action === "logout") {
            clearSessionCookie(res);
            return res.status(200).json({ ok: true, authenticated: false });
        }

        if (action === "changePassword") {
            const sess = await getSession(req);
            if (!sess) return res.status(401).json({ ok: false, error: "Please sign in first." });
            const ip = clientIp(req);
            if (await isLoginBlocked(ip)) return res.status(429).json({ ok: false, error: "Too many attempts. Try again in 15 minutes." });
            const row = await getAuthRow();
            const currentPwd = String(body.currentPassword || body.current_password || "");
            const newPwd = String(body.newPassword || body.new_password || "");
            if (!row || !checkPassword(currentPwd, row.hash)) {
                await recordLoginAttempt(ip, false);
                return res.status(401).json({ ok: false, error: "Current password is incorrect." });
            }
            if (newPwd.length < MIN_PASSWORD_LEN) {
                return res.status(400).json({ ok: false, error: `New password must be at least ${MIN_PASSWORD_LEN} characters.` });
            }
            if (newPwd === REVOKED_PIN) {
                return res.status(400).json({ ok: false, error: "That PIN is public. Choose a different password." });
            }
            const upd = await queryWrite(
                "UPDATE dashboard_auth SET password_hash = $1, session_version = session_version + 1, updated_at = NOW() WHERE id = 1 RETURNING session_version",
                [hashPassword(newPwd)]
            );
            _resetVersionCache();
            setSessionCookie(res, Number(upd.rows[0].session_version)); // keep this device signed in, sign out all others
            return res.status(200).json({ ok: true, message: "Password updated. Other devices have been signed out." });
        }

        // Default POST: login
        const ip = clientIp(req);
        if (await isLoginBlocked(ip)) {
            return res.status(429).json({ ok: false, error: "Too many failed attempts. Try again in 15 minutes." });
        }
        const row = await getAuthRow();
        if (!row) {
            return res.status(503).json({ ok: false, error: "No dashboard password set. Add DASHBOARD_PASSWORD in Vercel, redeploy, then sign in." });
        }
        const pwd = String(body.password || body.pin || "");
        if (!pwd || !checkPassword(pwd, row.hash)) {
            await recordLoginAttempt(ip, false);
            return res.status(401).json({ ok: false, error: "Invalid password. Please try again." });
        }
        await recordLoginAttempt(ip, true);
        setSessionCookie(res, row.version);
        return res.status(200).json({ ok: true, authenticated: true, role: "owner" });
    } catch (err) {
        console.error("[auth]", err);
        if (isUnreachable(err)) {
            if (req.method === "GET" && hasCopy() && getSessionWithoutNeon(req)) return res.status(200).json({ ok: true, authenticated: true, role: "owner" });
            return res.status(503).json({ ok: false, error: "The shop's online data cannot be reached right now, so signing in must wait. Please try again in a minute." });
        }
        return res.status(500).json({ ok: false, error: "Sign-in service error. Please retry." });
    }
};
