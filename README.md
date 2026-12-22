# AGM Online Owner Dashboard (v3)

The owner's phone/browser window onto the shop. **Read-only for money records**: bills, returns, expenses
and stock are recorded only on the shop PC (single source of truth for GST). Owner actions from the phone
(mark salary paid, mark attendance, mark expense paid, record dealer payment, update store details) are
queued in `owner_action_requests` and applied by the shop PC within a minute while it is online.

## Vercel environment variables
| Variable | Required? | What |
|---|---|---|
| `PRIMARY_DATABASE_URL` (or `DATABASE_URL` / `POSTGRES_URL`) | **Required** | Existing Neon PostgreSQL connection string. |
| `SESSION_SECRET` | Optional | 32+ random characters. If omitted, a 64-char cryptographic secret is generated once and persisted in `dashboard_auth.session_secret` in Neon. |
| `DASHBOARD_PASSWORD` | **Required for first sign-in** | Your first password; use a strong one. There is no built-in password: sign-in stays closed until this is set (or the database already holds an owner password). Change it anytime from Settings. |
| `RECEIPT_SIGN_SECRET` | Optional | 32+ chars. Enables signed digital receipt links (`/api/receipt`). |

Removed in v3: `SECONDARY_DATABASE_URL` (Supabase mirror), `STAFF_PIN`, hardcoded fallback secrets and default password.

## Security model
- Every `/api/*` route except `/api/auth` (sign-in) and `/api/health` (up/down only) requires a signed session.
- Login rate-limited in the database (5 failures / IP / 15 min, 50 globally).
- Password change signs out every other device.
- Security headers + CSP via `vercel.json`. Neon TLS certificates are verified.

## Tests
`TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/scratch npm test` (real Postgres; never production).
