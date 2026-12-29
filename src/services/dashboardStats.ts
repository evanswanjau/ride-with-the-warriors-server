/**
 * Numbers for the admin Overview and Analytics (GET /api/v1/admin/dashboard), read from the
 * entry model: rider rows (Registration) with their entry (RegistrationGroup) and circuit
 * (EventCircuit), payments by their typed state and whole-KES amount.
 *
 * Every number follows `year` when it is given (the admin year picker); without it they cover
 * every year, as before. Paid riders include complimentary ones (COMPLEMENTARY: they ride and
 * get a bib, at no charge); revenue counts only riders who paid (PAID, CONFIRMED).
 */
import { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { FALLBACK_EVENT } from './events.js';
import { circuitHeading } from './circuits.js';
import { refundedKes } from './moneyTools.js';
import { PAYMENT_YEAR } from './paymentYear.js';

export const PAID_RIDER = ['PAID', 'CONFIRMED', 'COMPLEMENTARY'] as const;

/** Colours for the circuits in display order (charts only). */
const CIRCUIT_COLORS = ['#4caf50', '#22c55e', '#f59e0b', '#38bdf8', '#a855f7', '#ef4444'];

/** Days and hours are Kenyan (UTC+3, no daylight saving); the database stores UTC. */
const KENYA_MS = 3 * 3_600_000;
const kenya = (col: Prisma.Sql) => Prisma.sql`(${col} + interval '3 hours')`;

const yearSql = (year: number | undefined, col: Prisma.Sql) => (year ? Prisma.sql`AND ${col} = ${year}` : Prisma.empty);

export async function registrationTotals(year: number | undefined) {
    const where = year ? { eventYear: year } : {};
    const [byStatus, revenue, military] = await Promise.all([
        prisma.registration.groupBy({ by: ['status'], where, _count: true }),
        prisma.registration.aggregate({ where: { ...where, status: { in: ['PAID', 'CONFIRMED'] } }, _sum: { amountKes: true } }),
        prisma.registration.groupBy({ by: ['isMilitary'], where: { ...where, status: { in: [...PAID_RIDER] } }, _count: true }),
    ]);
    const n = (s: string) => byStatus.find(g => g.status === s)?._count ?? 0;
    return {
        total: byStatus.reduce((sum, g) => sum + g._count, 0),
        paid: n('PAID') + n('CONFIRMED') + n('COMPLEMENTARY'),
        confirmed: n('CONFIRMED'),
        complimentary: n('COMPLEMENTARY'),
        unpaid: n('UNPAID'),
        cancelled: n('CANCELLED'),
        revenue: revenue._sum.amountKes ?? 0,
        military: military.find(g => g.isMilitary)?._count ?? 0,
        civilian: military.filter(g => !g.isMilitary).reduce((s, g) => s + g._count, 0),
    };
}

/** Income is what each ticket was sold for; tickets from before 2027 have their event's price. */
export async function raffleTotals(year: number | undefined) {
    const where = year ? { eventYear: year } : {};
    const [total, paid, unpriced] = await Promise.all([
        prisma.raffleTicket.count({ where: { ...where, state: { not: 'VOID' } } }),
        prisma.raffleTicket.aggregate({ where: { ...where, state: 'PAID' }, _count: true, _sum: { priceKes: true } }),
        prisma.raffleTicket.count({ where: { ...where, state: 'PAID', priceKes: null } }),
    ]);
    return { total, paid: paid._count, revenue: (paid._sum.priceKes ?? 0) + unpriced * FALLBACK_EVENT.rafflePrice };
}

/** Per Kenyan day since `from`: paid payment revenue, riders registered and riders paid. */
export async function dailyStats(year: number | undefined, from: Date, to: Date) {
    const day = (d: Date) => new Date(d.getTime() + KENYA_MS).toISOString().slice(0, 10);
    const [first, last] = [day(from), day(to)];
    const since = new Date(Date.parse(first) - KENYA_MS);
    const rows = await prisma.$queryRaw<{ date: Date; revenue: number; registrations: number; paid: number; unpaid: number; cancelled: number }[]>`
        SELECT d.day AS date,
               COALESCE(p.revenue, 0)::float AS revenue,
               COALESCE(r.registrations, 0)::int AS registrations,
               COALESCE(r.paid, 0)::int AS paid,
               COALESCE(r.unpaid, 0)::int AS unpaid,
               COALESCE(r.cancelled, 0)::int AS cancelled
        FROM generate_series(${first}::date, ${last}::date, '1 day'::interval) AS d(day)
        LEFT JOIN (
            SELECT DATE(${kenya(Prisma.sql`p."createdAt"`)}) AS day, SUM(p."amountKes") AS revenue
            FROM "Payment" p
            WHERE p."state" = 'PAID' AND p."createdAt" >= ${since} ${yearSql(year, PAYMENT_YEAR)}
            GROUP BY 1
        ) p ON p.day = d.day
        LEFT JOIN (
            SELECT DATE(${kenya(Prisma.sql`"createdAt"`)}) AS day,
                   COUNT(*) AS registrations,
                   COUNT(*) FILTER (WHERE "status" IN ('PAID', 'CONFIRMED', 'COMPLEMENTARY')) AS paid,
                   COUNT(*) FILTER (WHERE "status" = 'UNPAID') AS unpaid,
                   COUNT(*) FILTER (WHERE "status" = 'CANCELLED') AS cancelled
            FROM "Registration"
            WHERE "createdAt" >= ${since} ${yearSql(year, Prisma.sql`"eventYear"`)}
            GROUP BY 1
        ) r ON r.day = d.day
        ORDER BY d.day`;
    return rows;
}

/** Riders registered per hour of the Kenyan day (all of the year's, for the pattern). */
export function hourly(year: number | undefined) {
    return prisma.$queryRaw<{ hour: number; registrations: number }[]>`
        SELECT EXTRACT(HOUR FROM ${kenya(Prisma.sql`"createdAt"`)})::int AS hour, COUNT(*)::int AS registrations
        FROM "Registration" WHERE TRUE ${yearSql(year, Prisma.sql`"eventYear"`)}
        GROUP BY 1 ORDER BY 1`;
}

/** Age bands of Analytics and of the Registrations age filter. The last one starts at 56. */
export const AGE_BANDS = [
    { band: '<18', min: 0, max: 17 }, { band: '18-25', min: 18, max: 25 }, { band: '26-35', min: 26, max: 35 },
    { band: '36-45', min: 36, max: 45 }, { band: '46-55', min: 46, max: 55 }, { band: '55+', min: 56, max: 150 },
];

/** Paid riders per age band on the day the numbers are read, from the real birth date. */
export async function ageBands(year: number | undefined, now: Date) {
    const rows = await prisma.$queryRaw<{ age: number; n: number }[]>`
        SELECT EXTRACT(YEAR FROM AGE(${now}::date, "dobDate"))::int AS age, COUNT(*)::int AS n
        FROM "Registration"
        WHERE "dobDate" IS NOT NULL AND "status" IN ('PAID', 'CONFIRMED', 'COMPLEMENTARY') ${yearSql(year, Prisma.sql`"eventYear"`)}
        GROUP BY 1`;
    return AGE_BANDS.map(b => ({ band: b.band, count: rows.filter(r => r.age >= b.min && r.age <= b.max).reduce((s, r) => s + r.n, 0) }));
}

/** Paid riders and their amounts per circuit of the entry, with the circuit's name. */
export async function byCircuit(year: number | undefined) {
    const rows = await prisma.$queryRaw<{ slug: string; title: string | null; distance: number | null; sort: number | null; riders: number; revenue: number }[]>`
        SELECT g."circuitId" AS slug, c."title", c."distanceKm" AS distance, c."sortOrder" AS sort,
               COUNT(*)::int AS riders,
               COALESCE(SUM(r."amountKes") FILTER (WHERE r."status" IN ('PAID', 'CONFIRMED')), 0)::int AS revenue
        FROM "Registration" r
        JOIN "RegistrationGroup" g ON g."id" = r."registrationGroupId"
        LEFT JOIN "EventCircuit" c ON c."id" = g."eventCircuitId"
        WHERE r."status" IN ('PAID', 'CONFIRMED', 'COMPLEMENTARY') ${yearSql(year, Prisma.sql`r."eventYear"`)}
        GROUP BY 1, 2, 3, 4
        ORDER BY 4 NULLS LAST, 1`;
    const named = rows.map((r, i) => ({
        name: r.title && r.distance !== null ? circuitHeading({ title: r.title, distanceKm: r.distance }) : r.slug.toUpperCase(),
        color: CIRCUIT_COLORS[i % CIRCUIT_COLORS.length],
        riders: r.riders,
        revenue: r.revenue,
    }));
    return {
        circuits: rows.map(r => ({ id: r.slug, title: r.title ?? r.slug.toUpperCase(), distanceKm: r.distance, riders: r.riders, revenue: r.revenue })),
        byCircuit: named.map(c => ({ name: c.name, value: c.riders, color: c.color })),
        revenueByCircuit: named.map(c => ({ name: c.name, value: c.revenue, color: c.color })),
    };
}

/** The latest riders, payments and raffle tickets of the year. */
export function recentActivity(year: number | undefined) {
    const where = year ? { eventYear: year } : {};
    return Promise.all([
        prisma.registration.findMany({
            where, take: 10, orderBy: { createdAt: 'desc' },
            select: { firstName: true, lastName: true, createdAt: true, status: true, amountKes: true, registrationGroup: { select: { type: true, circuitId: true } } },
        }),
        prisma.$queryRaw<{ amount: number; status: string; phone: string | null; createdAt: Date; registrationId: string | null }[]>`
            SELECT p."amountKes" AS amount, p."state"::TEXT AS status, p."phone", p."createdAt", p."registrationId"
            FROM "Payment" p WHERE TRUE ${yearSql(year, PAYMENT_YEAR)}
            ORDER BY p."createdAt" DESC LIMIT 10`,
        prisma.raffleTicket.findMany({
            where, take: 10, orderBy: { createdAt: 'desc' },
            select: { id: true, firstName: true, lastName: true, createdAt: true, state: true, priceKes: true },
        }),
    ]);
}

/** Money received (every PAID payment of the year), by what it was for. */
export async function moneyReceived(year: number | undefined) {
    const rows = await prisma.$queryRaw<{ purpose: string | null; payments: number; amount: number }[]>`
        SELECT p."purposeType"::text AS purpose, COUNT(*)::int AS payments, COALESCE(SUM(p."amountKes"), 0)::int AS amount
        FROM "Payment" p
        WHERE p."state" = 'PAID' ${yearSql(year, PAYMENT_YEAR)}
        GROUP BY 1 ORDER BY 3 DESC`;
    const amount = rows.reduce((sum, r) => sum + r.amount, 0);
    const refunded = await refundedKes({ status: 'PAID', ...(year ? { eventYear: year } : {}) });
    return {
        payments: rows.reduce((sum, r) => sum + r.payments, 0),
        amount,
        refundedKes: refunded,
        netKes: amount - refunded,
        bySource: rows,
    };
}

export interface LatestItem {
    kind: 'ENTRY' | 'PAYMENT';
    /** Rider, team, ticket buyer or donor; null for an anonymous donation. */
    name: string | null;
    /** Riders in a new entry. */
    riders: number | null;
    circuit: string | null;
    amount: number | null;
    purpose: string | null;
    registrationId: string | null;
    /** What finds the payment in the Payments list: its M-Pesa code, or its id. */
    payment: string | null;
    /** What finds the tickets or the donation in their own list. */
    paymentId: string | null;
    donationId: string | null;
    at: Date;
}

/** The newest entries and received payments together, newest first. A team or family is one line. */
export function latestActivity(year: number | undefined, take: number, shows: { entries: boolean; payments: boolean }) {
    const only = (shown: boolean) => (shown ? Prisma.empty : Prisma.sql`AND FALSE`);
    return prisma.$queryRaw<LatestItem[]>`
        (SELECT 'ENTRY' AS kind, COALESCE(g."teamName", r."firstName" || ' ' || r."lastName") AS name,
                r.riders, c."title" AS circuit, NULL::int AS amount, NULL AS purpose, r."id" AS "registrationId",
                NULL AS payment, NULL AS "paymentId", NULL AS "donationId", g."createdAt" AS at
         FROM "RegistrationGroup" g
         JOIN LATERAL (
             SELECT x."id", x."firstName", x."lastName", (COUNT(*) OVER ())::int AS riders
             FROM "Registration" x WHERE x."registrationGroupId" = g."id" ORDER BY x."position" LIMIT 1
         ) r ON TRUE
         LEFT JOIN "EventCircuit" c ON c."id" = g."eventCircuitId"
         WHERE TRUE ${only(shows.entries)} ${yearSql(year, Prisma.sql`g."eventYear"`)}
         ORDER BY g."createdAt" DESC LIMIT ${take})
        UNION ALL
        (SELECT 'PAYMENT', COALESCE(pyg."teamName", r."firstName" || ' ' || r."lastName", pyd."name", k.name),
                NULL, NULL, p."amountKes", p."purposeType"::text, p."registrationId",
                COALESCE(NULLIF(p."mpesaReceiptNumber", ''), p."id"), p."id", p."donationId", p."createdAt"
         FROM "Payment" p
         LEFT JOIN "RegistrationGroup" pyg ON pyg."id" = p."registrationGroupId"
         LEFT JOIN "Donation" pyd ON pyd."id" = p."donationId"
         LEFT JOIN "Registration" r ON r."id" = p."registrationId"
         LEFT JOIN LATERAL (
             SELECT t."firstName" || ' ' || t."lastName" AS name
             FROM "PaymentRaffleTicket" j JOIN "RaffleTicket" t ON t."id" = j."raffleTicketId" WHERE j."paymentId" = p."id" LIMIT 1
         ) k ON TRUE
         WHERE p."state" = 'PAID' ${only(shows.payments)} ${yearSql(year, PAYMENT_YEAR)}
         ORDER BY p."createdAt" DESC LIMIT ${take})
        ORDER BY at DESC, kind DESC LIMIT ${take}`;
}
