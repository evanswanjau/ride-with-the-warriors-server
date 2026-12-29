# Back end fixes before the 2027 launch

For a page to open in a browser, with every API, see `docs/back-end-guide.html`.

What changed after the review of 28 December 2026, what the website and admin still have to use, and what to do when putting it live. The problem list is `docs/redesign-2027/BACKEND-REVIEW.md` in the project folder.

## How it works now

- **Paying.** The payment is saved before M-Pesa is asked. One prompt at a time per entry; it locks the entry for 90 seconds. No clear answer from the bank leaves the payment `PENDING`, so a later answer still counts.
- **Who may pay.** A saved unpaid entry can be paid after registration closes while paid riders are below `Event.riderCap` (2,000). At the limit, after the ride day, and after the raffle closes, no new prompt is sent. Money already taken is always settled or listed as a problem.
- **Money to sort out.** `Payment.problem` is `DUPLICATE`, `CANCELLED`, `NO_ITEM`, `SHORT` or `EXTRA`. M-Pesa answers for a reference we do not know are kept in `UnmatchedCallback`. Cash, bank and lost M-Pesa payments can be recorded.
- **Timed jobs** (`services/jobs.ts`) run inside the server, on Kenyan time: unfinished payments every minute, reminders and cleaning daily. `Event.remindersOn` switches reminders off for an event.
- **Reminders** go only to people of the current event. A payment reminder goes to whoever pays, every 3 days, at most 10 times.
- **Messages.** Ten at a time, up to 300 a minute; messages to one person go before messages to everyone. A failed one is tried again for about a day; "retry failed" goes back one week and skips what is too late. A sent SMS means TextSMS took it: whether it arrived is not known yet (its delivery report call, `/api/services/getdlr/`, does not say in its documentation what it answers; `SmsLog.messageId` is kept for it).
- **Limits.** Limits per internet address are wide, because many phones share one. What protects a person is counted per phone, email or account in the database: 3 login codes per 10 minutes and 8 per hour, 5 guesses per code. Every refusal says when to try again.
- **Logs** never hold a whole phone number or email (`utils/logPrivacy.ts`).

## New for the website and admin (not built yet)

| Call | For |
|---|---|
| `POST /admin/payments/match`, `/record`, `/:id/problem`; `GET /admin/payments/unmatched`, `POST /admin/payments/unmatched/:id/close` | "To sort out", cash, lost M-Pesa payments |
| `POST /admin/registrations/:id/cancel-rider`, `/:id/pay-share`; `applyCategory` when editing | One rider of a team or family; a corrected category |
| `GET /admin/events/:year/readiness`, `POST /admin/bibs/assign-missing`, `bib=missing` on the riders list | "Ready to open", paid riders with no bib |
| `POST /admin/checkin/entry/:entryId`; 409 `ALREADY_GIVEN` with `details.at` and `details.by`; `total` | Whole teams, "already given" |
| `GET /admin/waitlist`, `/admin/enquiries`, exports `waitlist.csv`, `notify.csv`, `enquiries.csv` | Waiting list, contact messages, people to tell |
| Message groups `notify` and `opening` | Opening day |
| `POST /admin/notifications/retry-failed` | Failed messages |
| `POST /admin/auth/forgot`, `/admin/auth/password`, `/admin/admins/:id/reset-link` | Passwords. The link opens the existing `/admin/invite/:token` page |
| `POST /entries/:id/leave`, `DELETE /raffle/unpaid` | Leave an unpaid team, remove unpaid tickets |

Also: `/admin/checkin` must keep `year` and `search` from a scanned bib through login. View-only admins now get 403 on every download, so hide those buttons for them. The website's raffle ticket print still has 2026 words of its own.

Removed: `POST /registrations` (answers 410) and `POST /admin/email/send-confirmation/:id`. The settings `EVENT_NAME`, `EVENT_DATE`, `EVENT_TIME` and `EVENT_LOCATION` are no longer read.

## Putting it live

1. Back up the database. Then run `npx prisma migrate deploy`. The migration `20261228010000_back_end_fixes` adds columns and tables and turns on row level security for every table.
2. The server must connect as the owner of the tables; any other database user reads nothing.
3. Set `DTB_AUTH_URL`, `DTB_STK_PUSH_URL`, `DTB_BUSINESS_SHORTCODE` and `DTB_ACCOUNT_NUMBER`; without them the server does not start. Ask DTB for the address that goes in `DTB_STATUS_URL`; without it, a payment whose answer never arrives has to be matched by hand.
4. Set `WEBSITE_URL` and `SITE_URL` to `https://airbornefraternity.org/ride-with-the-warriors`; links in messages and bib codes use them. Set `APP_URL` to this server's own address without `/api/v1` (the bank's payment answers go there). Set `CORS_ORIGINS` to `https://airbornefraternity.org,https://www.airbornefraternity.org`, without the folder: both addresses show the site. The `.com` name does not exist; do not use it.
5. Run one copy of the server only: the timed jobs and the per-address limits live in it. `deploy.sh` starts it from `ecosystem.config.cjs`. Before the first deploy, look at `pm2 list`: when the server runs there under another name, delete that one, or two copies will want the same port.
6. Set the event's date, rider limit and prices on the Events page, then look at its readiness list. Registration does not open without a date and a rider limit.
7. Keep two super admins.

## Speed

3,000 riders, 6,000 payments and 2,000 raffle tickets on a laptop:

| | Before | After |
|---|---|---|
| Every admin list | under 140 ms | not changed |
| Overview | 158 ms | not changed |
| Payments download | 495 ms | not changed (a file, made on request) |
| One payment settled, with bib and messages | 137 ms | not changed |
| Day-before reminders to everyone (5,000 messages) queued | 156 s | 28 s |
| The same again (nothing to send) | 106 s | 0.2 s |
| Message to everyone (6,000 messages) queued | not measured | 5 s |
| 3,000 bibs | not measured | 4.5 s |

`npm run load:test` (200 riders register and pay at the same moment, limit 180): 180 paid, 20 told it is full, no errors, no bib twice, every confirmation sent once. In that burst the slowest answers took up to 5 seconds; with normal traffic they took under 0.11 seconds.
