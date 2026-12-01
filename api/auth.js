const crypto = require("crypto");
const { queryRead, queryWrite } = require("../lib/db");

const COOKIE_NAME = "agm_owner_session";
const DEFAULT_OWNER_PASSWORD = process.env.OWNER_PIN || "12340";
const SESSION_SECRET = process.env.SESSION_SECRET || "agm-grooms-gallery-owner-suite-secret-v70";

function signToken(payloadObj) {
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
    const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
    return `${payload}.${sig}`;
}

function verifyToken(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return null;
    const [payload, sig] = token.split(".");
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
    try {
        if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
        const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        if (data.exp && Date.now() > data.exp) return null;
        return data;
    } catch (_) {
        return null;
    }
}

function parseCookies(req) {
    const out = {};
    const raw = (req.headers && req.headers.cookie) || "";
    raw.split(";").forEach((part) => {
        const idx = part.indexOf("=");
        if (idx > 0) {
            out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
        }
    });
    return out;
}

function setSessionCookie(res, token) {
    const secure = process.env.VERCEL === "1" || process.env.NODE_ENV === "production" ? "; Secure" : "";
    const maxAge = 7 * 24 * 60 * 60;
    res.setHeader(
        "Set-Cookie",
        `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`
    );
}

function clearSessionCookie(res) {
    const secure = process.env.VERCEL === "1" || process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader(
        "Set-Cookie",
        `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
    );
}

function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(String(plain), salt, 32).toString("hex");
    return `${salt}:${hash}`;
}

function checkPasswordHash(plain, stored) {
    if (!stored || !stored.includes(":")) return false;
    const [salt, hex] = stored.split(":");
    const calc = crypto.scryptSync(String(plain), salt, 32).toString("hex");
    try {
        return crypto.timingSafeEqual(Buffer.from(calc, "hex"), Buffer.from(hex, "hex"));
    } catch (_) {
        return false;
    }
}

async function getStoredOwnerHash() {
    try {
        await queryWrite("ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS owner_pin_hash TEXT NOT NULL DEFAULT ''").catch(() => {});
        const r = await queryRead("SELECT owner_pin_hash FROM store_settings WHERE id = 1 LIMIT 1");
        return (r.rows[0] && r.rows[0].owner_pin_hash) || "";
    } catch (_) {
        return "";
    }
}

async function verifyOwnerPassword(inputPassword) {
    const clean = String(inputPassword || "").trim();
    if (!clean) return false;
    const storedHash = await getStoredOwnerHash();
    if (storedHash && storedHash.includes(":")) {
        return checkPasswordHash(clean, storedHash);
    }
    return clean === String(DEFAULT_OWNER_PASSWORD);
}

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const action = String((req.query && req.query.action) || (req.method === "GET" ? "status" : "login"));

    try {
        if (req.method === "GET" || action === "status") {
            const cookies = parseCookies(req);
            const sess = verifyToken(cookies[COOKIE_NAME]);
            return res.status(200).json({
                ok: true,
                authenticated: Boolean(sess),
                role: sess ? sess.role : null,
            });
        }

        if (req.method !== "POST") {
            return res.status(405).json({ ok: false, error: "Method Not Allowed" });
        }

        const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});

        if (action === "logout") {
            clearSessionCookie(res);
            return res.status(200).json({ ok: true, authenticated: false });
        }

        if (action === "changePassword") {
            const cookies = parseCookies(req);
            const sess = verifyToken(cookies[COOKIE_NAME]);
            if (!sess) return res.status(401).json({ ok: false, error: "Please sign in first." });

            const currentPwd = String(body.currentPassword || "").trim();
            const newPwd = String(body.newPassword || "").trim();
            if (newPwd.length < 4) {
                return res.status(400).json({ ok: false, error: "New password must be at least 4 characters." });
            }
            const validCur = await verifyOwnerPassword(currentPwd);
            if (!validCur) {
                return res.status(401).json({ ok: false, error: "Current password is incorrect." });
            }
            const newHash = hashPassword(newPwd);
            await queryWrite("ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS owner_pin_hash TEXT NOT NULL DEFAULT ''").catch(() => {});
            await queryWrite("UPDATE store_settings SET owner_pin_hash = $1, updated_at = NOW() WHERE id = 1", [newHash]);
            return res.status(200).json({ ok: true, message: "Dashboard password updated successfully." });
        }

        // Default POST: login
        const pwd = String(body.password || body.pin || "").trim();
        const valid = await verifyOwnerPassword(pwd);
        if (!valid) {
            return res.status(401).json({ ok: false, error: "Invalid password. Please try again." });
        }
        const token = signToken({ role: "OWNER", iat: Date.now(), exp: Date.now() + 7 * 24 * 60 * 60 * 1000 });
        setSessionCookie(res, token);
        return res.status(200).json({ ok: true, authenticated: true, role: "OWNER" });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
};
