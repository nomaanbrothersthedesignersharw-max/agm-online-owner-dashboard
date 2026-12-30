/**
 * AGM Online Owner Dashboard — authentication (v3.1).
 *
 *  - SESSION_SECRET and DASHBOARD_PASSWORD are OPTIONAL environment overrides:
 *    * If SESSION_SECRET (32+ chars) is set in Vercel, it is used directly; otherwise a cryptographically
 *      random 64-char secret is generated once and persisted in Neon (dashboard_auth.session_secret) so
 *      serverless instances share one unforgeable secret with zero hardcoded secret in source code.
 *    * If DASHBOARD_PASSWORD (or OWNER_PIN) is set in Vercel, it seeds dashboard_auth on first boot;
 *      otherwise it inherits the existing owner password hash from store_settings.owner_pin_hash.
 *      With neither, sign-in stays closed: there is no built-in password.
 *  - Failed logins are rate-limited in the database (works across serverless instances).
 *  - Changing the password bumps session_version, which signs out every other device.
 */
const crypto = require("crypto");
// Sign-in data is read from Neon only, never from the second copy.
const { queryPrimary, queryWrite, isUnreachable, hasCopy } = require("./db");

const COOKIE_NAME = "agm_owner_session";
const SESSION_TTL_SEC = 60 * 60 * 24 * 7;
const MIN_PASSWORD_LEN = 8; // for a new password; one already in use keeps working
// Old starting PIN. It was published in the source code, so it is never accepted as a password.
const REVOKED_PIN = "12340";
const MAX_FAILS_PER_IP = 5; // per 15 minutes
const MAX_FAILS_GLOBAL = 50; // per 15 minutes, all IPs together
const SESSION_VERSION_CACHE_MS = 30 * 1000;

let _versionCache = { value: null, at: 0 };
let _dbSecretCache = null;

function getSessionSecret() {
    const s = String(process.env.SESSION_SECRET || "");
    if (s.length >= 32) return s;
    return _dbSecretCache;
}

async function ensureSessionSecret() {
    const envSec = String(process.env.SESSION_SECRET || "");
    if (envSec.length >= 32) return envSec;
    if (_dbSecretCache && _dbSecretCache.length >= 32) return _dbSecretCache;
    const row = await getAuthRow();
    if (row && row.secret && row.secret.length >= 32) {
        _dbSecretCache = row.secret;
        return _dbSecretCache;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    const upd = await queryWrite(
        `UPDATE dashboard_auth
         SET session_secret = CASE WHEN LENGTH(COALESCE(session_secret, '')) >= 32 THEN session_secret ELSE $1 END
         WHERE id = 1
         RETURNING session_secret`,
        [generated]
    );
    // No row yet (no password set): use a throwaway secret and do not remember it.
    if (!upd.rows[0]) return generated;
    _dbSecretCache = upd.rows[0].session_secret;
    return _dbSecretCache;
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

function signToken(payload, explicitSecret) {
    const secret = explicitSecret || getSessionSecret();
    if (!secret) throw new Error("Session signing secret unavailable");
    const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${data}.${hmac(data, secret)}`;
}

function verifyTokenSignature(token, explicitSecret) {
    const secret = explicitSecret || getSessionSecret();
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
        [salt, hex] = parts; // legacy 32-byte format from store_settings.owner_pin_hash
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

/**
 * Returns { hash, version, secret } — seeding automatically on first use:
 * 1) Optional DASHBOARD_PASSWORD / OWNER_PIN env var if set
 * 2) Existing store_settings.owner_pin_hash from synced showroom DB
 * With neither, returns null: nobody can sign in until DASHBOARD_PASSWORD is set.
 */
async function getAuthRow() {
    const r = await queryWrite("SELECT password_hash, session_version, COALESCE(session_secret, '') AS session_secret FROM dashboard_auth WHERE id = 1");
    if (r.rows[0] && r.rows[0].password_hash) {
        if (r.rows[0].session_secret && r.rows[0].session_secret.length >= 32) {
            _dbSecretCache = r.rows[0].session_secret;
        }
        return {
            hash: r.rows[0].password_hash,
            version: Number(r.rows[0].session_version),
            secret: r.rows[0].session_secret || "",
        };
    }

    let seedHash = "";
    const envSeed = String(process.env.DASHBOARD_PASSWORD || process.env.OWNER_PIN || "");
    if (envSeed.length >= 4 && envSeed !== REVOKED_PIN) {
        seedHash = hashPassword(envSeed);
    } else {
        try {
            const st = await queryPrimary("SELECT owner_pin_hash FROM store_settings WHERE id = 1 LIMIT 1");
            const existing = String((st.rows[0] && st.rows[0].owner_pin_hash) || "").trim();
            if (existing && existing.includes(":") && !checkPassword(REVOKED_PIN, existing)) seedHash = existing;
        } catch (_) {}
    }
    if (!seedHash) return null;

    const genSecret = crypto.randomBytes(32).toString("hex");
    await queryWrite(
        `INSERT INTO dashboard_auth (id, password_hash, session_secret, session_version)
         VALUES (1, $1, $2, 1)
         ON CONFLICT (id) DO UPDATE
         SET password_hash = CASE WHEN COALESCE(dashboard_auth.password_hash, '') = '' THEN EXCLUDED.password_hash ELSE dashboard_auth.password_hash END,
             session_secret = CASE WHEN LENGTH(COALESCE(dashboard_auth.session_secret, '')) >= 32 THEN dashboard_auth.session_secret ELSE EXCLUDED.session_secret END`,
        [seedHash, genSecret]
    );
    const again = await queryPrimary("SELECT password_hash, session_version, COALESCE(session_secret, '') AS session_secret FROM dashboard_auth WHERE id = 1");
    if (!again.rows[0]) return null;
    if (again.rows[0].session_secret && again.rows[0].session_secret.length >= 32) {
        _dbSecretCache = again.rows[0].session_secret;
    }
    return {
        hash: again.rows[0].password_hash,
        version: Number(again.rows[0].session_version),
        secret: again.rows[0].session_secret || "",
    };
}

/**
 * While Neon is down the password version cannot be checked. With a second copy connected, a device that is already
 * signed in (signed cookie, not expired, not older than the last version seen here) may keep READING. Nobody can
 * sign in, change the password or send a request until Neon is back.
 */
function getSessionWithoutNeon(req) {
    const secret = getSessionSecret();
    const tok = secret ? verifyTokenSignature(parseCookies(req)[COOKIE_NAME], secret) : null;
    if (!tok || (_versionCache.value && tok.v !== _versionCache.value)) return null;
    return { role: "owner", ...tok, readOnly: true };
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
    const rawCookie = parseCookies(req)[COOKIE_NAME];
    if (!rawCookie) return null;
    const secret = await ensureSessionSecret();
    const tok = verifyTokenSignature(rawCookie, secret);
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

/**
 * Writes the try down as failed BEFORE the password is looked at, then counts. Many tries sent at the same moment
 * therefore count each other. Returns the try's id, or null when there were too many.
 */
async function beginLoginAttempt(ip) {
    const id = (await queryWrite("INSERT INTO dashboard_login_attempts (ip, success) VALUES ($1, FALSE) RETURNING id", [ip])).rows[0].id;
    const r = await queryWrite(
        `SELECT
            COUNT(*) FILTER (WHERE ip = $1 AND NOT success)::int AS ip_fails,
            COUNT(*) FILTER (WHERE NOT success)::int AS all_fails
         FROM dashboard_login_attempts
         WHERE attempted_at > NOW() - INTERVAL '15 minutes'`,
        [ip]
    );
    const row = r.rows[0] || {};
    if (Number(row.ip_fails) <= MAX_FAILS_PER_IP && Number(row.all_fails) <= MAX_FAILS_GLOBAL) return id;
    await queryWrite("DELETE FROM dashboard_login_attempts WHERE id = $1", [id]); // a refused try does not make the wait longer
    return null;
}

async function passLoginAttempt(id) {
    await queryWrite("UPDATE dashboard_login_attempts SET success = TRUE WHERE id = $1", [id]);
    // Keep the table small.
    await queryWrite("DELETE FROM dashboard_login_attempts WHERE attempted_at < NOW() - INTERVAL '2 days'").catch(() => {});
}

/**
 * Express-style guard. Returns the session, or null after having sent 401/503.
 * Usage: const session = await requireAuth(req, res); if (!session) return;
 */
async function requireAuth(req, res) {
    let session = null;
    try {
        await ensureSessionSecret();
        session = await getSession(req);
    } catch (err) {
        console.error("[auth] session check:", err.code || "", err.message);
        if (req.method === "GET" && hasCopy() && isUnreachable(err)) session = getSessionWithoutNeon(req);
        if (!session) {
            res.status(503).json({ ok: false, error: "The shop's online data cannot be reached right now. Please try again in a minute." });
            return null;
        }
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
    REVOKED_PIN,
    safeEqual,
    hashPassword,
    checkPassword,
    getAuthRow,
    getSession,
    getSessionSecret,
    getSessionWithoutNeon,
    ensureSessionSecret,
    setSessionCookie,
    clearSessionCookie,
    clientIp,
    beginLoginAttempt,
    passLoginAttempt,
    requireAuth,
    isSameOrigin,
    parseBody,
    _resetVersionCache: () => { _versionCache = { value: null, at: 0 }; },
};
