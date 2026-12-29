# Staging (Vercel) setup

Staging is the Vercel server project `ride-with-the-warriors-server`
(https://ride-with-the-warriors-server.vercel.app), deployed from the `develop` branch
(Vercel's production branch for the project) against the Supabase project `rwtw-dev`
(eu-central-1). The web app is `ride-with-the-warriors` (https://rwtw.vercel.app).

Production is `main` on a separate server and the Supabase project `rwtw-live`. Nothing
here touches it.

## How the server behaves on Vercel

- The app is exported, never started with `listen`, and **node-cron never runs**
  (`shouldListen()` in `src/config.ts`: false whenever `VERCEL` is set, whatever `NODE_ENV` is).
- Scheduled work runs through Vercel Cron (`vercel.json`), which calls `/api/cron/*` with
  `Authorization: Bearer $CRON_SECRET`:

  | Path | When (UTC) | Does |
  |---|---|---|
  | `/api/cron/daily` | 03:00 | expires unanswered M-Pesa prompts, deletes expired login codes and sessions |
  | `/api/cron/reminders` | 05:00 (08:00 EAT) | payment, raffle and event reminders. Does nothing unless `CRON_REMINDERS_ENABLED=true` |

  The 05:30 EAT race-day job of the old node-cron setup is not replicated yet; add a third cron
  entry when the Vercel plan allows it.

  Two more jobs need a schedule more often than daily, which Vercel's Hobby plan does not allow,
  so they are **not** in `vercel.json` yet. Schedule them on a Pro plan (add them to `vercel.json`)
  or from an external scheduler sending the same `Authorization` header:

  | Path | Every | Does |
  |---|---|---|
  | `/api/cron/notifications` | minute | sends queued email and SMS (the notification outbox) |
  | `/api/cron/reconcile-payments` | 5 minutes | asks the gateway about unanswered M-Pesa prompts (needs `DTB_STATUS_URL` for DTB) |

  Login codes and payment confirmations do not wait for either job: codes are sent at once, and
  the email and SMS confirming a payment are sent within seconds of the payment callback
  (`sendRightAway` in `src/services/outbox.ts`). The outbox job is the retry path: a confirmation
  that fails to send stays queued, and other messages (invites, notices, admin emails) wait for
  it. Without an every-minute trigger those go out with `/api/cron/daily`.

  ### Every-minute trigger: options (Evans to choose)

  | Option | Cost | Every minute? | Work | Notes |
  |---|---|---|---|---|
  | **cron-job.org** calling `/api/cron/notifications` (recommended) | free | yes | 10 minutes, no code | Emails you when a call fails. Holds `CRON_SECRET`, which can only start these jobs. |
  | Supabase `pg_cron` + `pg_net` calling the same URL | free | yes | SQL in the database | Keeps it inside Supabase, but it is a database change on each project and the secret is stored in the database. |
  | Vercel Pro | about USD 20 a month per member | yes | add two lines to `vercel.json` | Simplest if you upgrade for other reasons. |
  | GitHub Actions schedule | free | no (5 minutes at best, often late) | workflow file | Actions are billing-blocked on this account. |

  Recommended: cron-job.org. Steps:

  1. In Vercel, open the server project, Settings, Environment Variables, and copy the value of `CRON_SECRET`.
  2. Sign up at https://cron-job.org (free) and confirm the email.
  3. Press "Create cronjob". Title: `RWTW messages`.
     URL: `https://ride-with-the-warriors-server.vercel.app/api/cron/notifications` (for the live site, the live server's address).
  4. Schedule: every minute.
  5. Under "Advanced", add a header. Key: `Authorization`. Value: the word `Bearer`, one space, then the secret. Method: GET.
  6. Turn on the notification for when the job fails. Save.
  7. Press "Test run". Status 200 means it works; 401 means the secret or the word `Bearer` is wrong.

  Add a second job every 5 minutes for `/api/cron/reconcile-payments` once DTB gives the status URL.
### SMS alerts and request limits

- `ALERT_EMAIL` (comma separated; `SUPPORT_EMAIL` when empty) gets an email when TextSMS refuses a
  message (at most one per 6 hours) and once a day while the credit is under `SMS_LOW_CREDIT`
  (default 500; checked by `/api/cron/daily`). It also gets one a day when an automatic announcement
  is due but cannot go. While email is switched off on the server (`MESSAGING_DISABLED=true`) no
  alert can go out: then only the server log says it. On the test website the address must also be in
  `MESSAGING_ALLOWLIST`.
- Limits belong to the person (account, phone or email); the limit per internet address is high,
  because many riders share one. See `src/middleware/rateLimit.ts` and `src/services/otpService.ts`.
  Login code limits are counted in the database. The others are counted in each server copy's memory.
- The server trusts one proxy (`trust proxy` 1), which is right for Vercel: it sets the caller's
  address itself. If another proxy (for example Cloudflare) is ever put in front of the server,
  change this, or every rider counts as one address.

- The server **refuses to start** on Vercel without `APP_URL`, `CRON_SECRET` and `DATABASE_URL`
  (and, with `APP_ENV=uat`, without `DTB_CALLBACK_SECRET` and `OTP_PEPPER` of 32+ characters).
  The deploy then fails its first request with `[config] Refusing to start`; read the function
  log for the list.

## Environment variables (server project, Production environment = `develop`)

| Variable | Staging value | Why |
|---|---|---|
| `APP_ENV` | `uat` | Selects the staging rules in `src/config.ts`. Without it, `NODE_ENV=production` means "production" and demands live DTB credentials. |
| `NODE_ENV` | `production` | Express/Node production mode. Was `development`, which also started node-cron. |
| `APP_URL` | `https://ride-with-the-warriors-server.vercel.app` | Base for M-Pesa/DTB callbacks (`<APP_URL>/api/dtb/stkpush`). Origin only, no `/api/v1`. |
| `BASE_URL` | `https://ride-with-the-warriors-server.vercel.app/api/v1` | Short links. Unchanged. |
| `DATABASE_URL` | Supabase `rwtw-dev`, host `aws-1-eu-central-1.pooler.supabase.com` | Must never point at eu-west-1 (`rwtw-live`). |
| `CRON_SECRET` | 32+ random characters | Vercel sends it to cron routes. |
| `CRON_REMINDERS_ENABLED` | `true` only when you want reminders on staging | Opt-in for `/api/cron/reminders`. |
| `MESSAGING_ALLOWLIST` | tester emails and phones, comma separated | Only these get email or SMS. Everyone else is logged (no content) and dropped. Phones are matched after normalising (`0711 000 222` = `254711000222`). If set but no entry is valid, nothing is sent. |
| `MESSAGING_DISABLED` | unset | `true` stops all email and SMS. |

Without `MESSAGING_ALLOWLIST` the test website sends **nothing** (no login codes either): outside
production, messages only go to allowlisted testers or to the local Mailpit inbox. `APP_ENV=uat` must
be set, because Vercel sets `NODE_ENV=production` on every deployment. See `docs/LIVE_DATA_COPY.md`.
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | per provider | `SMTP_SECURE=true` for implicit TLS (port 465). |
| `SMTP_REQUIRE_TLS` | `true` | With `SMTP_SECURE=false` (STARTTLS, ports 587/25/26), refuses to send in plain text. STARTTLS is used whenever offered even without it. |
| `SMTP_TLS_INSECURE` | unset; `true` only while `SMTP_HOST` is an IP address or has no valid certificate | Certificates are checked by default. `true` skips the check (warned in `uat`, refused in production). |
| `OTP_PEPPER`, `DTB_CALLBACK_SECRET` | 32+ random characters | Required by the config check. |
| `PAYMENT_PROVIDER` | `sandbox` (Daraja) or `dtb` with the DTB UAT URLs | Staging never uses live DTB. |
| `CORS_ORIGINS` | `https://rwtw.vercel.app` | Browser origin of the web app. |
| `DTB_INSECURE` | unset when possible | Turns off TLS checks to DTB. Warned about in `uat`. |

Client project: `VITE_API_URL=https://ride-with-the-warriors-server.vercel.app/api/v1`.

The `MESSAGING_ALLOWLIST`, TLS, and cron settings affect only email and SMS. Other variables
(`TEXTSMS_*`, `EVENT_*`, ...) keep working as before. `REGISTRATION_OPEN` and `RAFFLE_OPEN` are
ignored on staging: registration and the raffle open and close per event from admin (see
"Events and data checks" below).

## Check staging after a deploy

```bash
curl https://ride-with-the-warriors-server.vercel.app/health
curl https://ride-with-the-warriors-server.vercel.app/api/v1/circuits
curl -H "Authorization: Bearer $CRON_SECRET" https://ride-with-the-warriors-server.vercel.app/api/cron/reminders
```

Then log in on https://rwtw.vercel.app with an allowlisted email or phone: the code arrives.
Try an address that is not on the list: the request succeeds, nothing is delivered, and the
function log shows `[Messaging] MESSAGING_ALLOWLIST: dropped 1 email recipient(s)`.

## Events and data checks

Each yearly ride is an `Event` row (`src/services/events.ts`). The newest year is the current event:
new registrations, raffle tickets and bike hires go to it, at its prices and with its own pricing
categories and bib ranges. Admin endpoints (role `admin`):

```bash
# Create 2027 (copies the 2026 pricing categories and bib ranges), then open registration
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json'   -d '{"year":2027,"date":"2027-07-04","rafflePrice":1000,"bikeHirePrice":1500}' $API/api/v1/admin/events
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $API/api/v1/admin/events/2027/registration/open
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $API/api/v1/admin/events/2027/registration/close
```

`GET /api/v1/events/current` tells the web app what is open.

Before and after every Phase 4 migration or backfill, run the read-only check against the database
(it never writes):

```bash
npx dotenv -e <env file> -- npm run check:data -- --save before.json
# ...deploy / migrate / backfill...
npx dotenv -e <env file> -- npm run check:data -- --compare before.json
```

It fails on duplicate bib or ticket numbers within a year, on data for a year with no `Event`
row, and (with `--compare`) on any change in row counts or PAID sums per year.

After the `RiderProfile` / `RegistrationGroup` migration deploys, fill them from the existing
registrations (idempotent; `--dry-run` writes nothing):

```bash
npx dotenv -e <env file> -- npm run backfill:riders -- --dry-run
npx dotenv -e <env file> -- npm run backfill:riders
```

Then `check:data -- --compare` must pass. It also checks that every group's year, status and
total agree with its rows. Same-rider-twice-in-a-year rows are listed and left without a profile.

## Promoting to production later

1. Merge `develop` into `main` (Phase 8 in `docs/PLATFORM_2027_PLAN.md`).
2. Set the production server's environment: `APP_ENV=production` (or leave it unset with
   `NODE_ENV=production`), live DTB credentials, `PAYMENT_PROVIDER` unset or `dtb`, real
   `DATABASE_URL` (eu-west-1), its own `APP_URL`, `CRON_SECRET`, `OTP_PEPPER`, `DTB_CALLBACK_SECRET`.
3. **Do not copy `MESSAGING_ALLOWLIST` to production.** Unset means everyone gets messages.
   Production refuses `MESSAGING_DISABLED=true`, `PAYMENT_PROVIDER=sandbox` and `DTB_INSECURE=true`.
4. Set `CRON_REMINDERS_ENABLED=true` there and keep `SMTP_REQUIRE_TLS=true`.
5. Check `/health`, a login code, and one KES 10 payment.

On the PM2 server, `src/index.ts` still starts node-cron (no `VERCEL` there), so do not also
enable Vercel reminders for the same database.
