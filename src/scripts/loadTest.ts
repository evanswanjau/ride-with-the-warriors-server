/**
 * Load test on the local stack: many riders register and pay at the same moment.
 *
 *   npm run load:test                      # 200 riders, rider limit 180
 *   npm run load:test -- --riders 300 --cap 250
 *
 * Needs Docker (Postgres + Mailpit: `npm run stack:up`). It never touches another database:
 * it (re)creates `rwtw_load` on the local Postgres, starts its own API (:4300) and mock DTB
 * (:4310, paying every prompt), and sends email and SMS to Mailpit only.
 *
 * Each rider: log in with a code, save a draft with one rider, ask for the M-Pesa prompt, wait
 * until the entry is paid. Then it checks: no server errors, no duplicate bibs, paid riders
 * never above the limit, every paid rider got their confirmations, and the 95th-percentile
 * time of each call. Exits 1 when a check fails.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import dotenv from 'dotenv';
import pg from 'pg';

const args = process.argv.slice(2);
const arg = (name: string, fallback: number) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? Number(args[i + 1]) : fallback;
};
const RIDERS = arg('riders', 200);
const CAP = arg('cap', 180);
const API_PORT = 4300;
const DTB_PORT = 4310;
const API = `http://localhost:${API_PORT}`;
const ADMIN_URL = 'postgresql://postgres:rwtw@localhost:54329/postgres';
const DB = 'rwtw_load';
const DATABASE_URL = `postgresql://postgres:rwtw@localhost:54329/${DB}`;
const READ_P95_MS = 300;
const WRITE_P95_MS = 800;
const PAID_WITHIN_MS = 60_000;
const STEADY = arg('steady', 40);
const STEADY_AT_ONCE = 4;
/** The API's output, for looking into a failed run. */
const LOG = process.env.LOAD_TEST_LOG;

const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...dotenv.parse(readFileSync('.env.stack')),
    DATABASE_URL,
    PORT: String(API_PORT),
    APP_URL: API,
    BASE_URL: API,
    PAYMENT_PROVIDER: 'dtb',
    PAYMENT_MODE: 'live',
    DTB_AUTH_URL: `http://localhost:${DTB_PORT}/auth/token`,
    DTB_STK_PUSH_URL: `http://localhost:${DTB_PORT}/stkpush`,
    DTB_STATUS_URL: `http://localhost:${DTB_PORT}/transactionstatus`,
    DTB_BASE_URL: `http://localhost:${DTB_PORT}`,
    MOCK_DTB_PORT: String(DTB_PORT),
    MOCK_DTB_MODE: 'success',
    MOCK_DTB_DELAY_MS: '1500',
    // Every request comes from this machine; the per-IP limits would refuse most of them.
    RATE_LIMITS_DISABLED: 'true',
    REGISTRATION_OPEN: 'true',
};

// ─── Timing ──────────────────────────────────────────────────────────────────

type Call = { route: string; write: boolean; ms: number; status: number; phase: Phase };
type Phase = 'burst' | 'steady';
const calls: Call[] = [];
let phase: Phase = 'burst';

/** The parts of the API's answers this test reads. */
type Reply = { devCode?: string; token?: string; error?: { code?: string }; draft?: { id: string }; entry?: { status?: string } };

async function call(method: string, route: string, path: string, body?: unknown, token?: string) {
    const started = performance.now();
    const res = await fetch(`${API}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A request the server never answers is a failure to report, not a reason to stop.
        signal: AbortSignal.timeout(90_000),
    }).catch((err: Error) => {
        calls.push({ route: `${method} ${route}`, ms: performance.now() - started, status: 599, write: method !== 'GET', phase });
        console.error(`No answer: ${method} ${route} (${err.name})`);
        return null;
    });
    if (!res) return { status: 599, body: {} as Reply };
    const json = await res.json().catch(() => ({})) as Reply;
    calls.push({ route: `${method} ${route}`, write: method !== 'GET', ms: performance.now() - started, status: res.status, phase });
    return { status: res.status, body: json };
}

const p95 = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] : 0;
};

// ─── One rider ───────────────────────────────────────────────────────────────

type Outcome = { rider: number; result: 'paid' | 'full' | 'error'; detail?: string; entryId?: string; paidMs?: number; repeatTap?: number };

/** Every third rider taps "Pay" again just as the payment settles; it must be refused cleanly. */
const REPEAT_TAP_EVERY = 3;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function rider(n: number): Promise<Outcome> {
    const email = `load${n}@example.test`;
    const phone = `07${String(10000000 + n).slice(-8)}`;
    const start = await call('POST', '/auth/start', '/api/v1/auth/start', { identifier: email, firstName: 'Load', lastName: `Rider${n}` });
    if (start.status !== 200) return { rider: n, result: 'error', detail: `auth/start ${start.status}` };
    const verify = await call('POST', '/auth/verify', '/api/v1/auth/verify', { identifier: email, code: start.body.devCode });
    if (verify.status !== 200) return { rider: n, result: 'error', detail: `auth/verify ${verify.status}` };
    const token = verify.body.token!;

    const draft = await call('PUT', '/entries/draft', '/api/v1/entries/draft', { circuitId: 'blitz', type: 'individual' }, token);
    if (draft.status === 409 && draft.body.error?.code === 'RIDER_CAP_REACHED') return { rider: n, result: 'full' };
    if (![200, 201].includes(draft.status)) return { rider: n, result: 'error', detail: `draft ${draft.status} ${draft.body.error?.code}` };
    const entryId = draft.body.draft!.id;

    const add = await call('POST', '/entries/draft/riders', '/api/v1/entries/draft/riders', {
        rider: {
            firstName: 'Load', lastName: `Rider${n}`, email, phoneNumber: phone, idNumber: String(20000000 + n),
            dob: '1990-01-01', gender: n % 2 ? 'male' : 'female', tshirtSize: 'L',
            emergencyContactName: 'Kin Load', emergencyPhone: '0799000000',
        },
    }, token);
    if (add.status !== 201) return { rider: n, result: 'error', detail: `add rider ${add.status} ${add.body.error?.code}` };

    const asked = performance.now();
    const pay = await call('POST', '/registrations/pay/stk-push', '/api/v1/registrations/pay/stk-push', { entryId, phoneNumber: phone }, token);
    if (pay.status === 409 && ['RIDER_CAP_REACHED', 'PLACES_HELD'].includes(pay.body.error?.code ?? '')) return { rider: n, result: 'full', entryId };
    if (pay.status !== 200) return { rider: n, result: 'error', detail: `stk-push ${pay.status} ${pay.body.error?.code}`, entryId };
    const again = n % REPEAT_TAP_EVERY === 0
        ? sleep(1300 + (n % 7) * 50).then(() => call('POST', '/registrations/pay/stk-push (tapped again)', '/api/v1/registrations/pay/stk-push', { entryId, phoneNumber: phone }, token))
        : null;
    const outcome = await waitPaid(n, entryId, token, asked);
    const tap = await again;
    return tap ? { ...outcome, repeatTap: tap.status } : outcome;
}

async function waitPaid(n: number, entryId: string, token: string, asked: number): Promise<Outcome> {
    while (performance.now() - asked < PAID_WITHIN_MS) {
        await new Promise(r => setTimeout(r, 1000));
        const view = await call('GET', '/entries/:id', `/api/v1/entries/${entryId}`, undefined, token);
        if (view.status !== 200) return { rider: n, result: 'error', detail: `entry ${view.status}`, entryId };
        if (view.body.entry?.status === 'PAID') {
            const paidMs = performance.now() - asked;
            // What a rider opens next: their history and the event page.
            await call('GET', '/me/history', '/api/v1/me/history', undefined, token);
            await call('GET', '/events/current', '/api/v1/events/current');
            return { rider: n, result: 'paid', entryId, paidMs };
        }
    }
    return { rider: n, result: 'error', detail: 'not paid within a minute', entryId };
}

// ─── Stack ───────────────────────────────────────────────────────────────────

async function resetDatabase() {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    for (const cmd of ['npx prisma migrate deploy', 'npx tsx prisma/seed.ts']) {
        const r = spawnSync(cmd, { shell: true, env, stdio: 'ignore' });
        if (r.status !== 0) throw new Error(`${cmd} failed`);
    }
    await setCap(CAP);
    const db = new pg.Client({ connectionString: DATABASE_URL });
    await db.connect();
    const { rows } = await db.query('SELECT max(year) AS year FROM "Event"');
    await db.end();
    return rows[0].year as number;
}

function start(cmd: string, log?: string): ChildProcess {
    const child = spawn(cmd, { shell: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const errors: string[] = [];
    child.stderr?.on('data', d => errors.push(String(d)));
    if (log) {
        const out = createWriteStream(log);
        child.stdout?.pipe(out);
        child.stderr?.pipe(out);
    }
    child.on('exit', code => { if (code && code !== 0 && !stopping) console.error(`${cmd} exited ${code}\n${errors.join('').slice(-2000)}`); });
    return child;
}

async function waitFor(url: string) {
    for (let i = 0; i < 120; i++) {
        if (await fetch(url).then(r => r.ok, () => false)) return;
        await new Promise(r => setTimeout(r, 500));
    }
    throw new Error(`${url} did not start`);
}

let stopping = false;
function stop(children: ChildProcess[]) {
    stopping = true;
    for (const c of children) {
        if (c.pid && process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
        else c.kill();
    }
}

async function setCap(cap: number) {
    const db = new pg.Client({ connectionString: DATABASE_URL });
    await db.connect();
    await db.query('UPDATE "Event" SET "riderCap" = $1 WHERE year = (SELECT max(year) FROM "Event")', [cap]);
    await db.end();
}

// ─── Checks ──────────────────────────────────────────────────────────────────

/** Waits until every queued email and SMS has been sent (or a minute has passed). */
async function outboxIdle() {
    const db = new pg.Client({ connectionString: DATABASE_URL });
    await db.connect();
    for (let i = 0; i < 60; i++) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM "Notification" WHERE status IN ('PENDING','SENDING')`);
        if (rows[0].n === 0) break;
        await new Promise(r => setTimeout(r, 1000));
    }
    await db.end();
}

/** Payment callbacks the API did not answer with 200 (the mock DTB records each answer). */
async function callbackErrors(): Promise<number> {
    const { pushes } = await fetch(`http://localhost:${DTB_PORT}/__pushes`).then(r => r.json()) as { pushes: { callbacks: { httpStatus: number | string }[] }[] };
    return pushes.flatMap(p => p.callbacks).filter(c => Number(c.httpStatus) !== 200).length;
}

async function databaseChecks(year: number) {
    const db = new pg.Client({ connectionString: DATABASE_URL });
    await db.connect();
    const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
    const [paid] = await q(`SELECT count(*)::int AS n FROM "Registration" WHERE "eventYear" = $1 AND status IN ('PAID','CONFIRMED','COMPLEMENTARY')`, [year]);
    const dupes = await q(`SELECT "bibNumber" FROM "Registration" WHERE "eventYear" = $1 AND "bibNumber" IS NOT NULL GROUP BY "bibNumber" HAVING count(*) > 1`, [year]);
    const noBib = await q(`SELECT count(*)::int AS n FROM "Registration" WHERE "eventYear" = $1 AND status = 'PAID' AND "bibNumber" IS NULL`, [year]);
    const notes = await q(`SELECT status, count(*)::int AS n FROM "Notification" WHERE template <> 'otp' GROUP BY status`);
    const doubleSent = await q(`SELECT count(*)::int AS n FROM (SELECT recipient, template FROM "Notification" WHERE status = 'SENT' GROUP BY recipient, template HAVING count(*) > 1) d`);
    const payments = await q(`SELECT status, count(*)::int AS n FROM "Payment" GROUP BY status`);
    await db.end();
    return {
        paid: paid.n as number,
        duplicateBibs: dupes.length,
        paidWithoutBib: noBib[0].n as number,
        notifications: Object.fromEntries(notes.map(r => [r.status, r.n])) as Record<string, number>,
        sentTwice: doubleSent[0].n as number,
        payments: Object.fromEntries(payments.map(r => [r.status, r.n])) as Record<string, number>,
    };
}

async function main() {
    console.log(`Load test: ${RIDERS} riders at once, rider limit ${CAP}.`);
    const year = await resetDatabase();
    const children = [start('npx tsx dev/mock-dtb/server.ts'), start('npx tsx src/index.ts', LOG)];
    try {
        await waitFor(`http://localhost:${DTB_PORT}/__pushes`);
        await waitFor(`${API}/health`);

        const began = performance.now();
        const outcomes = await Promise.all(Array.from({ length: RIDERS }, (_, i) => rider(i + 1)));
        const seconds = (performance.now() - began) / 1000;
        // Confirmations are sent right after the payment; give the last ones a moment.
        await outboxIdle();
        const callbacks = await callbackErrors();
        const db = await databaseChecks(year);

        // Speed: the targets are for normal traffic, so they are measured on riders arriving a
        // few at a time after the burst (the burst times are only reported).
        phase = 'steady';
        await setCap(CAP + STEADY);
        const steady: Outcome[] = [];
        for (let i = 0; i < STEADY; i += STEADY_AT_ONCE) {
            steady.push(...await Promise.all(Array.from({ length: Math.min(STEADY_AT_ONCE, STEADY - i) }, (_, k) => rider(RIDERS + i + k + 1))));
        }

        const count = (r: Outcome['result']) => outcomes.filter(o => o.result === r).length;
        const taps = [...outcomes, ...steady].filter(o => o.repeatTap !== undefined).map(o => o.repeatTap!);
        const tapStatuses = Object.fromEntries([...new Set(taps)].map(t => [t, taps.filter(x => x === t).length]));
        const serverErrors = calls.filter(c => c.status >= 500).length;
        const expectedPaid = Math.min(RIDERS, CAP);
        const routes = [...new Set(calls.map(c => c.route))].map(route => {
            const rows = calls.filter(c => c.route === route);
            const limit = rows[0].write ? WRITE_P95_MS : READ_P95_MS;
            const ms = (ph: Phase) => Math.round(p95(rows.filter(r => r.phase === ph).map(r => r.ms)));
            return { route, calls: rows.length, burst: ms('burst'), p95: ms('steady'), limit };
        });
        const paidTimes = outcomes.filter(o => o.paidMs).map(o => o.paidMs!);
        const expectedMessages = db.paid * 2; // a confirmation email and an SMS per paid rider

        const checks: [string, boolean, string][] = [
            ['No server errors (5xx)', serverErrors === 0, String(serverErrors)],
            ['Every payment callback answered 200', callbacks === 0, `${callbacks} failed`],
            ['Riders after the burst (limit raised) all paid', steady.every(o => o.result === 'paid'), `${steady.filter(o => o.result === 'paid').length} of ${STEADY}`],
            ['Every rider paid or was told the event is full', count('error') === 0, `${count('error')} other errors`],
            ['A second "Pay" while settling is refused (400 or 409)', taps.every(t => t === 400 || t === 409), `${taps.length} taps: ${JSON.stringify(tapStatuses)}`],
            [`Paid riders = ${expectedPaid} (never above the limit)`, db.paid === expectedPaid && db.paid <= CAP, String(db.paid)],
            ['No duplicate bibs', db.duplicateBibs === 0, String(db.duplicateBibs)],
            ['Every paid rider has a bib', db.paidWithoutBib === 0, String(db.paidWithoutBib)],
            ['Confirmations sent (email + SMS per paid rider)', (db.notifications.SENT ?? 0) >= expectedMessages, `${db.notifications.SENT ?? 0} of ${expectedMessages}`],
            ['No confirmation sent twice', db.sentTwice === 0, String(db.sentTwice)],
            ...routes.map(r => [`p95 ${r.route} under ${r.limit} ms`, r.p95 <= r.limit, `${r.p95} ms`] as [string, boolean, string]),
        ];

        console.log(`\nFinished in ${seconds.toFixed(1)} s. Paid ${count('paid')}, told full ${count('full')}, errors ${count('error')}.`);
        console.log(`Prompt to paid: p95 ${Math.round(p95(paidTimes))} ms (mock DTB answers after 1.5 s).`);
        console.log(`Payments: ${JSON.stringify(db.payments)}. Notifications: ${JSON.stringify(db.notifications)}.\n`);
        console.log('| Route | Calls | p95 in the burst (ms) | p95 normal traffic (ms) | Target (ms) |\n|---|---|---|---|---|');
        for (const r of routes) console.log(`| ${r.route} | ${r.calls} | ${r.burst} | ${r.p95} | ${r.limit} |`);
        console.log('\n| Check | Result | Value |\n|---|---|---|');
        for (const [name, ok, value] of checks) console.log(`| ${name} | ${ok ? 'pass' : 'FAIL'} | ${value} |`);
        const errors = outcomes.filter(o => o.result === 'error').slice(0, 10);
        if (errors.length) console.log('\nFirst errors:', errors.map(e => `#${e.rider} ${e.detail}`).join('; '));
        process.exitCode = checks.every(c => c[1]) ? 0 : 1;
    } finally {
        stop(children);
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
