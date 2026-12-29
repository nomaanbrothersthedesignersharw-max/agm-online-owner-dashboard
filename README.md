# AGM Online Owner Dashboard (v3.2)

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

| `SUPABASE_DATABASE_URL` | Optional | The second copy the shop PC writes. Used only for reading, and only while Neon cannot be reached. The old name `SECONDARY_DATABASE_URL` also works. |

Removed in v3: `STAFF_PIN`, hardcoded fallback secrets and default password.

## The second copy (Supabase)
1. In Supabase press **Connect** and copy the **Transaction pooler** link (port 6543). The direct link does not work from Vercel (it is IPv6 only).
2. In Vercel > Settings > Environment Variables add it as `SUPABASE_DATABASE_URL`, and add `SESSION_SECRET` (32+ random characters) if it is not there. Adding `SESSION_SECRET` signs every device out once. Then redeploy.
3. In the dashboard open **Shop Health**. It shows how many bills each database holds, so an old copy is visible. The copy is filled by the Supabase backup on the shop PC.

While Neon is down: a yellow bar says the second copy is shown and which bill is its newest; every answer comes from one database only;
transactions on the copy are READ ONLY; nothing can be sent, and nobody can sign in. A device that is already signed in can keep reading.
Its password version cannot be checked then, so a device signed out by a password change could still read until its cookie expires (7 days at most).
The dashboard never writes to Supabase and never touches other tables there.

## Same figures as the shop program
`lib/shop_rules.js` holds the shop's own rules (which bills count, cost of a bill, finished / nearly finished / not selling). `api/reports.js`
gives sales per salesperson and profit % per day and customer. Salesperson and cloth code appear by themselves once the shop PC runs the version
that records them.

## Security model
- Every `/api/*` route except `/api/auth` (sign-in) and `/api/health` (up/down only) requires a signed session.
- Login rate-limited in the database (5 failures / IP / 15 min, 50 globally).
- Password change signs out every other device.
- Security headers + CSP via `vercel.json`. Neon TLS certificates are verified.

## Tests
`TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/scratch npm test` (real Postgres; never production).
