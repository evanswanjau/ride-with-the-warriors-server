/**
 * The admin Registrations list: one reading of its search and filters, used by the list, its
 * tick lists, its totals and the CSV export, so all of them always show the same riders.
 *
 * Every filter takes one value or several with commas, and all of them combine. An unknown
 * value matches nobody.
 */
import type { Prisma, RegistrationStatus } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { normalizePhone } from '../../utils/identity.js';
import { AGE_BANDS } from '../dashboardStats.js';
import { yearParam } from '../events.js';

type Where = Prisma.RegistrationWhereInput;
export type ListQuery = Record<string, unknown>;

const STATUSES: RegistrationStatus[] = ['UNPAID', 'PAID', 'CONFIRMED', 'COMPLEMENTARY', 'CANCELLED'];
/** How a rider has their place: paid, free, or confirmed by hand. */
const PLACES: RegistrationStatus[] = ['PAID', 'COMPLEMENTARY', 'CONFIRMED'];
/** Riders whose amount was received; free entries carry none. */
const MONEY_IN: RegistrationStatus[] = ['PAID', 'CONFIRMED'];
const LATE_DAYS = 7;
const DAY_MS = 86_400_000;
const NOBODY: Where = { id: { in: [] } };

/* ── Search ─────────────────────────────────────────────────────────── */

const PHONE_CHARS = /^[\d\s+().-]+$/;
const digitsOf = (s: string) => s.replace('(0)', '').replace(/\D/g, '');

/** A phone, or the beginning of one, without its 0 or 254; null when it is not one. */
function localPhone(term: string): string | null {
    if (!PHONE_CHARS.test(term)) return null;
    const digits = digitsOf(term);
    const whole = normalizePhone(digits);
    if (whole) return whole.slice(3);
    return digits.match(/^(?:0|254)([17]\d{2,8})$/)?.[1] ?? null;
}

/** The words to look for. A phone typed with spaces counts as one word. */
function searchTerms(search: string): string[] {
    const text = search.trim();
    if (/^(\+|0|254)/.test(text) && PHONE_CHARS.test(text)) return [digitsOf(text)];
    // "Kiptoo 0700 010 486": join the numbers only when together they are a phone.
    const joined = text.replace(/\+?\d[\d\s().-]*\d/g, run => (normalizePhone(digitsOf(run)) ? digitsOf(run) : run));
    return joined.split(/\s+/).filter(Boolean);
}

/** Every word has to match something, so a full name ("Kiptoo Owino") finds the rider in any order. */
function searchWhere(search: string): Where[] {
    return searchTerms(search).map((term): Where => {
        const has = { contains: term, mode: 'insensitive' as const };
        const local = localPhone(term);
        return {
            OR: [
                // References are random letters and digits, so a short number would match strangers.
                { id: term.length >= 6 ? has : { equals: term, mode: 'insensitive' } },
                { bibNumber: has },
                { firstName: has },
                { lastName: has },
                { email: has },
                { phoneNumber: has },
                { idNumber: { startsWith: term, mode: 'insensitive' } },
                { registrationGroup: { teamName: has } },
                { guardianName: has },
                // Stored as 2547…; a few old rows may hold 07… or +2547….
                ...(local ? ['254', '0', '+254'].map(p => ({ phoneNumber: { startsWith: `${p}${local}` } })) : []),
            ],
        };
    });
}

/* ── Filters ────────────────────────────────────────────────────────── */

const listOf = (v: unknown): string[] => (v === undefined || v === null ? [] : String(v).split(',').map(s => s.trim()).filter(Boolean));
const known = <T extends string>(values: string[], all: readonly T[]) => values.filter((v): v is T => (all as readonly string[]).includes(v));

/** The start of a Kenyan day (UTC+3), or the given moment when a full date and time is sent. */
function startOfDay(v: string): Date | null {
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00+03:00` : v);
    return Number.isNaN(d.getTime()) ? null : d;
}

function yearsBefore(now: Date, years: number): Date {
    const d = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()));
    // 29 February in a year without one: the last day of the month.
    return d.getUTCMonth() === now.getUTCMonth() ? d : new Date(d.getTime() - DAY_MS);
}

/** Birth dates of a band, as the Analytics page counts ages: after the first, up to the second. */
const bornBetween = (band: (typeof AGE_BANDS)[number], now: Date) => ({ gt: yearsBefore(now, band.max + 1), lte: yearsBefore(now, band.min) });

const yesNo = (values: string[], yes: Where, no: Where): Where => {
    const wanted = known(values, ['true', 'false']);
    if (wanted.length === 0) return NOBODY;
    return wanted.length === 2 ? {} : wanted[0] === 'true' ? yes : no;
};

/** The filters that have a tick list, by their name in the address. */
const TICKED = {
    circuitId: (v: string[]): Where => ({ registrationGroup: { circuitId: { in: v } } }),
    category: (v: string[]): Where => ({ category: { in: v } }),
    type: (v: string[]): Where => ({ registrationGroup: { type: { in: v } } }),
    isMilitary: (v: string[]): Where => yesNo(v, { isMilitary: true }, { isMilitary: false }),
    place: (v: string[]): Where => ({ status: { in: known(v, PLACES) } }),
    gender: (v: string[]): Where => ({ gender: { in: v } }),
    age: (v: string[], now: Date): Where => {
        const bands = AGE_BANDS.filter(b => v.includes(b.band));
        return bands.length ? { OR: bands.map(b => ({ dobDate: bornBetween(b, now) })) } : NOBODY;
    },
    kit: (v: string[]): Where => ({ tshirtSize: { in: v } }),
    bike: (v: string[]): Where => yesNo(v, { bikeHire: { isNot: null } }, { bikeHire: { is: null } }),
};
type Ticked = keyof typeof TICKED;

const lateWhere = (now: Date): Where => ({ status: 'UNPAID', createdAt: { lt: new Date(now.getTime() - LATE_DAYS * DAY_MS) } });

/** The riders a query asks for. `without`: leave one filter out, for the counts beside its options. */
function listWhere(q: ListQuery, now: Date, without?: Ticked | 'status'): Where {
    const and: Where[] = [];
    const year = yearParam(q.year);
    if (year) and.push({ eventYear: year });
    if (q.search) and.push(...searchWhere(String(q.search)));

    const from = q.dateFrom ? startOfDay(String(q.dateFrom)) : null;
    const to = q.dateTo ? startOfDay(String(q.dateTo)) : null;
    if (from) and.push({ createdAt: { gte: from } });
    if (to) and.push({ createdAt: { lt: new Date(to.getTime() + DAY_MS) } });

    for (const key of Object.keys(TICKED) as Ticked[]) {
        const values = listOf(q[key]);
        if (values.length && key !== without) and.push(TICKED[key](values, now));
    }
    if (without !== 'status') {
        const statuses = listOf(q.status);
        if (statuses.length) and.push({ status: { in: known(statuses, STATUSES) } });
        if (q.late === 'true') and.push(lateWhere(now));
    }
    return { AND: and };
}

export const registrationWhere = (q: ListQuery): Where => listWhere(q, new Date());

/** ?sort=name | amount | registered with ?dir=asc | desc; newest first by default. A team stays together, captain first. */
export function registrationOrder(q: ListQuery): Prisma.RegistrationOrderByWithRelationInput[] {
    const dir = q.dir === 'asc' || q.dir === 'desc' ? q.dir : undefined;
    const together: Prisma.RegistrationOrderByWithRelationInput[] = [{ registrationGroupId: 'asc' }, { position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }];
    if (q.sort === 'name') return [{ firstName: dir ?? 'asc' }, { lastName: dir ?? 'asc' }, { id: 'asc' }];
    // The amount in the list: a team's or family's price sits on the rider who registered.
    if (q.sort === 'amount') return [{ totalAmount: dir ?? 'desc' }, { createdAt: 'desc' }, ...together];
    return [{ createdAt: dir ?? 'desc' }, ...together];
}

/* ── Numbers ────────────────────────────────────────────────────────── */

/** Money of the filtered riders, riders per status for the tabs, and how many are late to pay. */
export async function registrationNumbers(q: ListQuery) {
    const now = new Date();
    const tabs = listWhere(q, now, 'status');
    const [chosen, byStatus, lateCount] = await Promise.all([
        prisma.registration.groupBy({ by: ['status'], where: listWhere(q, now), _count: true, _sum: { amountKes: true } }),
        prisma.registration.groupBy({ by: ['status'], where: tabs, _count: true }),
        prisma.registration.count({ where: { AND: [tabs, lateWhere(now)] } }),
    ]);
    const money = (statuses: RegistrationStatus[]) => chosen.filter(g => statuses.includes(g.status)).reduce((sum, g) => sum + (g._sum?.amountKes ?? 0), 0);
    return {
        totals: { riders: chosen.reduce((n, g) => n + g._count, 0), paidKes: money(MONEY_IN), unpaidKes: money(['UNPAID']) },
        counts: Object.fromEntries(byStatus.map(g => [g.status, g._count])),
        lateCount,
    };
}

export type OptionCount = { value: string; count: number };

/** Riders per option of every tick list, each with all the other filters applied. */
export async function registrationOptions(q: ListQuery): Promise<Record<Ticked, OptionCount[]>> {
    const now = new Date();
    const where = (key: Ticked) => listWhere(q, now, key);

    const perColumn = async (key: Ticked, column: 'category' | 'gender' | 'tshirtSize') => {
        const rows = await prisma.registration.groupBy({ by: [column], where: where(key), _count: { _all: true } });
        return rows.flatMap(r => (r[column] ? [{ value: r[column], count: r._count._all }] : []));
    };
    // Circuit and type are the entry's.
    const perEntry = async (key: 'circuitId' | 'type') => {
        const riders = where(key);
        const entries = await prisma.registrationGroup.findMany({
            where: { registrations: { some: riders } },
            select: { circuitId: true, type: true, _count: { select: { registrations: { where: riders } } } },
        });
        const sum = new Map<string, number>();
        for (const e of entries) sum.set(e[key], (sum.get(e[key]) ?? 0) + e._count.registrations);
        return [...sum].map(([value, count]) => ({ value, count }));
    };
    const perChoice = async (key: Ticked, choices: readonly string[]) =>
        Promise.all(choices.map(async value => ({ value, count: await prisma.registration.count({ where: { AND: [where(key), TICKED[key]([value], now)] } }) })));

    const [circuitId, category, type, isMilitary, place, gender, age, kit, bike] = await Promise.all([
        perEntry('circuitId'), perColumn('category', 'category'), perEntry('type'), perChoice('isMilitary', ['true', 'false']), perChoice('place', PLACES),
        perColumn('gender', 'gender'), perChoice('age', AGE_BANDS.map(b => b.band)), perColumn('kit', 'tshirtSize'), perChoice('bike', ['true', 'false']),
    ]);
    return { circuitId, category, type, isMilitary, place, gender, age, kit, bike };
}
