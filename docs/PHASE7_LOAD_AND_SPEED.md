# Phase 7: load test and speed report

Measured in December 2026 on the laptop: local Docker database, one API process, the mock DTB
gateway. Nothing here touched the live database or sent a real message.

## Load test: 200 riders at once

Run it with `npm run load:test` (needs the local Docker database; see `src/scripts/loadTest.ts`).
It makes its own database (`rwtw_load`), sets a rider limit of 180, and sends 200 riders through
log in, draft, add rider and M-Pesa prompt at the same moment. The mock DTB pays each prompt after
1.5 s. Every third rider taps "Pay" again just as the payment settles. Then it raises the limit
and sends 40 more riders at a normal pace. Run three times after the code review fixes; all three
passed.

| Check | Result |
|---|---|
| Server errors (5xx) | 0 |
| Payment callbacks answered 200 | 200 of 200 |
| Riders paid | 180 (never above the limit of 180) |
| Riders told the event is full | 20, before any money was asked for |
| Duplicate bib numbers | 0 |
| Paid riders without a bib | 0 |
| Confirmations sent (email + SMS) | 360 of 360, none twice |
| 40 riders after the burst | all paid |
| A second "Pay" while the payment settles | refused every time (about 72 taps a run: 64 "already paid", 8 "prompt in progress"); never a second prompt |

What the test found, and what was fixed:

| Found | Fix |
|---|---|
| 500 errors "Unable to start a transaction" when 200 arrive together | The pricing read inside the draft step now uses the same transaction; transactions wait up to 10 s for a connection (bib steps 20 s) |
| 7 riders paid but without a bib when the bib step failed after the payment step | Payment and bibs are now one step; a repeated success callback finishes one that failed half way |
| 200 riders paid against a limit of 180 | While an M-Pesa prompt is out, its riders hold their places for as long as the attempt counts (30 minutes, the same as a prompt's expiry), so a late payment keeps its place; a failed prompt gives them back at once |
| Confirmations waited for the every-minute job | Sent straight after payment; the queue only retries. Each message waits at most 8 s; a slow one goes back to the queue |
| 2 riders got a second M-Pesa prompt when they tapped "Pay" again between the payment going through and the entry being marked paid (this was already possible before Phase 7) | "Pay" is refused once a payment for the entry is PAID |
| 2 of 3 runs stopped on one request the server never answered | The pay route now answers an unexpected error with a 500 (Express 4 does not); the test gives each request 90 s and reports it. Not seen again in 3 runs |
| A settle and a second "Pay" took the same two locks in opposite order (could deadlock) | Both take the year's bib lock first; and the every-minute job finishes any entry whose payment is PAID but which is still unpaid (last 48 hours) |

## Speed

Normal traffic, from the last load test run (p95: 95 in 100 requests are at least this fast):

| Route | p95 (ms) | Target (ms) |
|---|---|---|
| POST /auth/start | 123 | 800 |
| POST /auth/verify | 98 | 800 |
| PUT /entries/draft | 90 | 800 |
| POST /entries/draft/riders | 149 | 800 |
| POST /registrations/pay/stk-push | 186 | 800 |
| POST /registrations/pay/stk-push (tapped again) | 150 | 800 |
| GET /entries/:id | 44 | 300 |
| GET /me/history | 55 | 300 |
| GET /events/current | 21 | 300 |

During the burst itself one laptop process answers in 2 to 13 s at p95. That is expected for 200
requests at once on one process; on Vercel each copy takes a share.

Admin and rider pages on the scrambled copy of the 2026 data (`rwtw_p0_anon`):

| Route | p95 (ms) | Target (ms) |
|---|---|---|
| GET /admin/registrations?year=2026 | 65 | 300 |
| GET /admin/registrations (page 5) | 33 | 300 |
| GET /admin/registrations (search) | 67 | 300 |
| GET /admin/registrations/stats/summary | 83 | 300 |
| GET /admin/payments | 113 | 300 |
| GET /admin/payments/stats/summary | 64 | 300 |
| GET /admin/raffle | 34 | 300 |
| GET /admin/donations | 26 | 300 |
| GET /admin/bike-hires | 43 | 300 |
| GET /admin/dashboard | 258 | 300 |
| GET /me/history | 66 | 300 |
| GET /events/current | 23 | 300 |
| PUT /entries/draft | 92 | 800 |
| POST /entries/draft/riders | 133 | 800 |

The dashboard is closest to its target: it runs about ten queries for one page.

## Database queries (EXPLAIN ANALYZE)

Every query behind the pages above was captured with `auto_explain` on the scrambled copy.
None takes 100 ms or more.

| Query | Before (ms) | After (ms) |
|---|---|---|
| Dashboard recent payments, one year | 70 to 103 | 17 to 22 |
| Dashboard daily totals | 69 | 69 |
| Everything else | under 40 | under 40 |

The recent-payments query looked up each payment's year with one sub-query per row; it now joins
once (`src/services/dashboardStats.ts`). No new index was needed: an index on
`Payment(createdAt)` was tried, the planner did not use it at this size, so it was not added.

Found but not changed (the rule for this phase is "only add to the database"):
`Payment_checkoutRequestId_idx` is the same as the unique key on `checkoutRequestId`. It can be
dropped in a later, separate change.

## Clean-up

| Check | Result |
|---|---|
| knip (unused files, exports, dependencies) | clean; runs in CI (`.github/workflows/ci.yml`) |
| Files over about 400 lines in `src/` | 2, listed below |
| Old routes removed | POST /admin/email/resend-military, POST /admin/email/raffle-reminders (2026 one-off sends) |

Files left over 400 lines, on purpose:

| File | Lines | Why |
|---|---|---|
| `src/services/emailService.ts` | 425 | one function per email; splitting scatters the templates |
| `src/services/emailLayout.ts` | 407 | email HTML and its styles |
