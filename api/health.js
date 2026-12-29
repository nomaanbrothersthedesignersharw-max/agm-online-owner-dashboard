const { getDbStatus, getCopies } = require("../lib/db");
const { getSession, getSessionSecret } = require("../lib/auth");

// Public: only up/down. Signed-in owner: configuration details for troubleshooting.
module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

    const db = await getDbStatus();
    const session = getSessionSecret() ? await getSession(req).catch(() => null) : null;
    if (!session) return res.status(db.online ? 200 : 503).json({ ok: db.online });

    return res.status(200).json({
        ok: db.online,
        db,
        copies: await getCopies(),
        env_configured: {
            PRIMARY_DATABASE_URL: Boolean(process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL),
            SUPABASE_DATABASE_URL: Boolean(process.env.SUPABASE_DATABASE_URL || process.env.SECONDARY_DATABASE_URL),
            SESSION_SECRET_OK: Boolean(getSessionSecret()),
            DASHBOARD_PASSWORD_OR_PIN: Boolean(process.env.DASHBOARD_PASSWORD || process.env.OWNER_PIN),
            RECEIPT_SIGN_SECRET: Boolean(process.env.RECEIPT_SIGN_SECRET),
        },
    });
};
