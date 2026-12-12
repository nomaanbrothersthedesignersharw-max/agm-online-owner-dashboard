/**
 * AGM Online Owner Dashboard — authentication (v3).
 *
 *  - SESSION_SECRET (>= 32 chars) is REQUIRED. There is no fallback secret: without it every
 *    protected route answers 503 instead of silently accepting forgeable cookies.
 *  - The password lives in dashboard_auth (dashboard-only table, never synced from the shop PC).
 *    On first use it is seeded from DASHBOARD_PASSWORD (or legacy OWNER_PIN) env var; there is no
 *    default password in code.
 *  - Failed logins are rate-limited in the database (works across serverless instances).
 *  - Changing the password bumps session_version, which signs out every other device.
 */
const crypto = require("crypto");
const { queryRead, queryWrite } = require("./db");

const COOKIE_NAME = "agm_owner_session";
const SESSION_TTL_SEC = 60 * 60 * 24 * 7;
const MIN_PASSWORD_LEN = 8;
const MAX_FAILS_PER_IP = 5; // per 15 minutes
const MAX_FAILS_GLOBAL = 50; // per 15 minutes, all IPs together
const SESSION_VERSION_CACHE_MS = 30 * 1000;

let _versionCache = { value: null, at: 0 };

function getSessionSecret() {
    const s = String(process.env.SESSION_SECRET || "");
    return s.length >= 32 ? s : null;
}

function safeEqual(a, b) {
    const ba = Buffer.from(String(a || ""), "utf8");
    const bb = Buffer.from(String(b || ""), "utf8");
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function hmac(data, secret) {
    return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

function signToken(payload) {
    const secret = getSessionSecret();
    if (!secret) throw new Error("SESSION_SECRET is not configured");
    const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${data}.${hmac(data, secret)}`;
}

function verifyTokenSignature(token) {
    const secret = getSessionSecret();
    if (!secret || !token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [data, sig] = parts;
    if (!safeEqual(sig, hmac(data, secret))) return null;
    try {
        const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
        if (!parsed || typeof parsed.exp !== "number" || Date.now() / 1000 > parsed.exp) return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(String(plain), salt, 64).toString("hex");
    return `scrypt64:${salt}:${hash}`;
}

function checkPassword(plain, stored) {
    const parts = String(stored || "").split(":");
    let salt;
    let hex;
    let len;
    if (parts.length === 3 && parts[0] === "scrypt64") {
        [, salt, hex] = parts;
        len = 64;
    } else if (parts.length === 2) {
        [salt, hex] = parts; // legacy 32-byte format
        len = 32;
    } else {
        return false;
    }
    try {
        const calc = crypto.scryptSync(String(plain), salt, len);
        const want = Buffer.from(hex, "hex");
        return want.length === calc.length && crypto.timingSafeEqual(calc, want);
    } catch (_) {
        return false;
    }
}

/** Returns { hash, version } — seeding from env on very first use. Null if no password is configured anywhere. */
async function getAuthRow() {
    const r = await queryWrite("SELECT password_hash, session_version FROM dashboard_auth WHERE id = 1");
    if (r.rows[0]) return { hash: r.rows[0].password_hash, version: Number(r.rows[0].session_version) };
    const seed = String(process.env.DASHBOARD_PASSWORD || process.env.OWNER_PIN || "");
    if (seed.length < 4) return null;
    await queryWrite(
        "INSERT INTO dashboard_auth (id, password_hash, session_version) VALUES (1, $1, 1) ON CONFLICT (id) DO NOTHING",
        [hashPassword(seed)]
    );
    const again = await queryRead("SELECT password_hash, session_version FROM dashboard_auth WHERE id = 1");
    return again.rows[0] ? { hash: again.rows[0].password_hash, version: Number(again.rows[0].session_version) } : null;
}

async function getSessionVersion() {
    if (_versionCache.value !== null && Date.now() - _versionCache.at < SESSION_VERSION_CACHE_MS) return _versionCache.value;
    const row = await getAuthRow();
    _versionCache = { value: row ? row.version : 0, at: Date.now() };
    return _versionCache.value;
}

function parseCookies(req) {
    const out = {};
    String((req.headers && req.headers.cookie) || "").split(";").forEach((part) => {
        const idx = part.indexOf("=");
        if (idx > 0) {
            try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) {}
        }
    });
    return out;
}

function clientIp(req) {
    return String((req.headers && (req.headers["x-real-ip"] || req.headers["x-forwarded-for"])) || req.socket?.remoteAddress || "unknown")
        .split(",")[0]
        .trim()
        .slice(0, 64);
}

async function getSession(req) {
    const tok = verifyTokenSignature(parseCookies(req)[COOKIE_NAME]);
    if (!tok) return null;
    const currentVersion = await getSessionVersion();
    if (!currentVersion || tok.v !== currentVersion) return null;
    return { role: "owner", ...tok };
}

function cookieAttrs(maxAge) {
    const secure = process.env.VERCEL === "1" || process.env.NODE_ENV === "production" ? "; Secure" : "";
    return `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function setSessionCookie(res, version) {
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const token = signToken({ role: "owner", v: version, exp });
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieAttrs(SESSION_TTL_SEC)}`);
}

function clearSessionCookie(res) {
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=; ${cookieAttrs(0)}`);
}

async function isLoginBlocked(ip) {
    const r = await queryWrite(
        `SELECT
            COUNT(*) FILTER (WHERE ip = $1 AND NOT success)::int AS ip_fails,
            COUNT(*) FILTER (WHERE NOT success)::int AS all_fails
         FROM dashboard_login_attempts
         WHERE attempted_at > NOW() - INTERVAL '15 minutes'`,
        [ip]
    );
    const row = r.rows[0] || {};
    return Number(row.ip_fails) >= MAX_FAILS_PER_IP || Number(row.all_fails) >= MAX_FAILS_GLOBAL;
}

async function recordLoginAttempt(ip, success) {
    await queryWrite("INSERT INTO dashboard_login_attempts (ip, success) VALUES ($1, $2)", [ip, Boolean(success)]);
    // Keep the table small.
    await queryWrite("DELETE FROM dashboard_login_attempts WHERE attempted_at < NOW() - INTERVAL '2 days'").catch(() => {});
}

/**
 * Express-style guard. Returns the session, or null after having sent 401/503.
 * Usage: const session = await requireAuth(req, res); if (!session) return;
 */
async function requireAuth(req, res) {
    if (!getSessionSecret()) {
        res.status(503).json({ ok: false, error: "Dashboard is not configured: SESSION_SECRET (32+ chars) is missing in Vercel." });
        return null;
    }
    let session = null;
    try {
        session = await getSession(req);
    } catch (err) {
        res.status(503).json({ ok: false, error: "Database unavailable: " + err.message });
        return null;
    }
    if (!session) {
        res.status(401).json({ ok: false, error: "Authentication required", authRequired: true });
        return null;
    }
    return session;
}

/** Sends a POST from a page on another site? Refuse (CSRF defence in depth on top of SameSite=Strict). */
function isSameOrigin(req) {
    const origin = req.headers && (req.headers.origin || req.headers.referer);
    if (!origin) return true; // same-origin fetches from older browsers may omit it
    try {
        return new URL(origin).host === req.headers.host;
    } catch (_) {
        return false;
    }
}

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === "string") {
        try { return JSON.parse(req.body); } catch (_) { return {}; }
    }
    return req.body;
}

module.exports = {
    COOKIE_NAME,
    MIN_PASSWORD_LEN,
    safeEqual,
    hashPassword,
    checkPassword,
    getAuthRow,
    getSession,
    getSessionSecret,
    setSessionCookie,
    clearSessionCookie,
    clientIp,
    isLoginBlocked,
    recordLoginAttempt,
    requireAuth,
    isSameOrigin,
    parseBody,
    _resetVersionCache: () => { _versionCache = { value: null, at: 0 }; },
};
