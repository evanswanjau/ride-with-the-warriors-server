/**
 * The admin Payments list: one reading of its search and filters for the list, its tabs, its totals
 * and the CSV export, and what a row says about who paid and for what.
 */
import type { PaymentState, Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { createdWhere, known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { yearParam } from './events.js';
import { registrationOrder, registrationWhere } from './registrations/adminList.js';
import { dueFor } from './registrations/splitPayment.js';
import { refundedKes } from './moneyTools.js';
import { paymentProblems, plainReason, PROBLEM_KINDS, type ProblemKind } from './paymentProblems.js';

type Where = Prisma.PaymentWhereInput;
const STATES: PaymentState[] = ['PENDING', 'PAID', 'FAILED', 'EXPIRED', 'FLAGGED'];

/** What a payment was for, read from its links: old rows have no `purpose`. */
const PURPOSES = {
    registration: { donationId: null, bikeHireId: null, OR: [{ registrationId: { not: null } }, { registrationGroupId: { not: null } }] },
    raffle: { OR: [{ raffleTicketIds: { isEmpty: false } }, { purpose: 'RAFFLE' }] },
    donation: { OR: [{ donationId: { not: null } }, { purpose: 'DONATION' }] },
    bike: { bikeHireId: { not: null } },
} satisfies Record<string, Where>;
export type PaidFor = keyof typeof PURPOSES;
const PAID_FOR = Object.keys(PURPOSES) as PaidFor[];

export function paidFor(p: { purpose: string | null; bikeHireId: string | null; donationId: string | null; raffleTicketIds: string[]; registrationId: string | null; registrationGroupId: string | null }): PaidFor | null {
    if (p.bikeHireId) return 'bike';
    if (p.donationId || p.purpose === 'DONATION') return 'donation';
    if (p.raffleTicketIds.length || p.purpose === 'RAFFLE') return 'raffle';
    return p.registrationId || p.registrationGroupId ? 'registration' : null;
}

/** Payments of one event year; kept on the payment, so a deleted item's money stays in its year. */
export const paymentYearWhere = (year: number | undefined): Where => (year ? { eventYear: year } : {});

/** Every word has to match: the payer or their team, a phone, the M-Pesa code, a bib or a ticket number. */
async function searchWhere(search: unknown): Promise<Where[]> {
    return Promise.all(searchTerms(search).map(async (term): Promise<Where> => {
        const has = { contains: term, mode: 'insensitive' as const };
        const is = { equals: term, mode: 'insensitive' as const };
        const starts = phoneStarts(term);
        const person = [{ firstName: has }, { lastName: has }];
        // A payment that does not match has its code only in the flag until someone accepts it.
        const flagged = term.length < 6 ? [] : await prisma.paymentFlag.findMany({ where: { details: { path: ['receipt'], string_contains: term.toUpperCase() } }, select: { paymentId: true } });
        return {
            OR: [
                // Whole ids only, for links from other pages.
                { id: is },
                { registrationId: is },
                { donationId: is },
                { mpesaReceiptNumber: has },
                { id: { in: flagged.map(f => f.paymentId) } },
                { phone: { contains: term } },
                ...starts.map(start => ({ phone: { startsWith: start } })),
                { registrationGroup: { OR: [{ teamName: has }, { registrations: { some: { OR: [...person, { bibNumber: is }, ...starts.map(start => ({ phoneNumber: { startsWith: start } }))] } } }] } },
                { raffleTickets: { some: { raffleTicket: { OR: [...person, { id: is }, { ticketNumber: is }] } } } },
                { donation: { name: has } },
            ],
        };
    }));
}

/** Everything but the tab (status or problem). */
async function baseWhere(q: ListQuery): Promise<Where[]> {
    return [
        paymentYearWhere(yearParam(q.year)),
        ...(q.registrationId ? [{ registrationId: String(q.registrationId) }] : []),
        ...await searchWhere(q.search),
        ...createdWhere(q),
    ];
}

const purposeWhere = (values: string[]): Where => (values.length ? { OR: known(values, PAID_FOR).map(p => PURPOSES[p]) } : {});

/**
 * The filters of a query. `?status` takes stored statuses; `?problem=ALL|FLAGGED|FAILED|EXPIRED` takes
 * only what still needs someone, as the Overview counts it, and wins over the status.
 */
async function readQuery(q: ListQuery) {
    const [base, problems] = await Promise.all([baseWhere(q), paymentProblems(yearParam(q.year))]);
    const kind = q.problem ? String(q.problem).toUpperCase() : null;
    const statuses = listOf(q.status).map(s => s.toUpperCase());
    const tab: Where = kind ? { id: { in: problems.filter(p => kind === 'ALL' || p.kind === kind).map(p => p.id) } }
        : statuses.length ? { state: { in: known(statuses, STATES) } } : {};
    return { base, tab, purpose: purposeWhere(listOf(q.purpose)), problems };
}

/** The list's rows with who paid, what for and what went wrong. */
const ROW = {
    omit: { paymentDetails: true },
    include: {
        raffleTickets: { select: { raffleTicket: { select: { id: true, ticketNumber: true, firstName: true, lastName: true } } }, orderBy: { raffleTicket: { ticketNumber: 'asc' } } },
        donation: { select: { name: true } },
        registrationGroup: { select: { teamName: true } },
    },
} satisfies Prisma.PaymentDefaultArgs;
type Row = Prisma.PaymentGetPayload<typeof ROW>;

const REJECTED = 'Rejected by admin: ';

function reasonOf(p: Pick<Row, 'failureReason' | 'flagReason' | 'state' | 'problem' | 'problemResolution'>): string | null {
    if (p.problem) {
        const what = plainReason({ kind: 'FLAGGED', failureReason: null, flagReason: null, problem: p.problem });
        return p.problemResolution === 'REFUNDED' ? `${what}; given back` : p.problemResolution ? `${what}; accepted` : what;
    }
    // The admin's own words, unless none were given and the flag's text stands there.
    if (p.failureReason?.startsWith(REJECTED)) {
        const note = p.failureReason.slice(REJECTED.length);
        return /expected \{|^callback did not match$/.test(note) ? 'Rejected by an admin' : `Rejected: ${note}`;
    }
    const kind = PROBLEM_KINDS.find(k => k === p.state) as ProblemKind | undefined;
    return kind ? plainReason({ kind, failureReason: p.failureReason, flagReason: p.flagReason }) : null;
}

async function describe(rows: Row[]) {
    const riderIds = [...new Set(rows.flatMap(p => p.registrationId ?? []))];
    const flaggedIds = rows.filter(p => p.state === 'FLAGGED').map(p => p.id);
    const [riders, flags] = await Promise.all([
        riderIds.length ? prisma.registration.findMany({ where: { id: { in: riderIds } }, select: { id: true, firstName: true, lastName: true, bibNumber: true } }) : [],
        flaggedIds.length ? prisma.paymentFlag.findMany({ where: { paymentId: { in: flaggedIds }, resolvedAt: null }, orderBy: { createdAt: 'asc' } }) : [],
    ]);
    const riderById = new Map(riders.map(r => [r.id, r]));
    // The newest flag is the one an admin's decision settles.
    const flagById = new Map(flags.map(f => [f.paymentId, f]));

    return rows.map(({ raffleTickets, donation, registrationGroup, ...p }) => {
        const what = paidFor(p);
        const rider = p.registrationId ? riderById.get(p.registrationId) : undefined;
        const tickets = raffleTickets.map(j => j.raffleTicket);
        const flag = flagById.get(p.id);
        const page = (path: string, search: string) => `/admin/${path}?search=${encodeURIComponent(search)}`;
        const payer = rider ? { name: `${rider.firstName} ${rider.lastName}`.trim(), link: `/admin/registrations/${encodeURIComponent(rider.id)}` }
            // Several tickets are found together by their payment.
            : tickets.length ? { name: `${tickets[0].firstName} ${tickets[0].lastName}`.trim(), link: page('raffle', tickets.length > 1 ? p.id : tickets[0].ticketNumber ?? tickets[0].id) }
                : p.donationId ? { name: donation?.name?.trim() || 'Anonymous', link: page('donations', p.donationId) } : null;
        return {
            ...p,
            paidFor: what,
            payer,
            teamName: registrationGroup?.teamName ?? null,
            bibNumber: rider?.bibNumber ?? null,
            ticketNumbers: tickets.flatMap(t => t.ticketNumber ?? []),
            reason: reasonOf(p),
            mismatch: flag ? { expected: flag.expected, received: flag.received, receipt: (flag.details as { receipt?: string | null } | null)?.receipt ?? null } : null,
        };
    });
}

export async function paymentList(q: ListQuery, skip: number, take: number) {
    const { base, tab, purpose, problems } = await readQuery(q);
    const where: Where = { AND: [...base, tab, purpose] };
    const tabs: Where = { AND: [...base, purpose] };
    const [rows, count, paid, byState, open, refunded, purposes] = await Promise.all([
        prisma.payment.findMany({ ...ROW, where, skip, take, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
        prisma.payment.count({ where }),
        prisma.payment.aggregate({ where: { AND: [where, { state: 'PAID' }] }, _sum: { amountKes: true } }),
        prisma.payment.groupBy({ by: ['state'], where: tabs, _count: true }),
        prisma.payment.findMany({ where: { AND: [tabs, { id: { in: problems.map(p => p.id) } }] }, select: { id: true } }),
        refundedKes({ AND: [where, { state: 'PAID' }] }),
        Promise.all(PAID_FOR.map(async value => ({ value, count: await prisma.payment.count({ where: { AND: [...base, tab, PURPOSES[value]] } }) }))),
    ]);
    const paidKes = paid._sum.amountKes ?? 0;
    const shown = new Set(open.map(p => p.id));
    return {
        payments: await describe(rows),
        totals: { count, paidKes, refundedKes: refunded, netKes: paidKes - refunded },
        // For the tabs, with the other filters applied.
        counts: Object.fromEntries(byState.map(g => [g.state ?? 'OTHER', g._count])),
        problems: Object.fromEntries(PROBLEM_KINDS.map(kind => [kind, problems.filter(p => p.kind === kind && shown.has(p.id)).length])),
        purposes,
    };
}

/** Every payment the list's filters match, oldest first like the other exports. */
export async function paymentsForExport(q: ListQuery) {
    const { base, tab, purpose } = await readQuery(q);
    return describe(await prisma.payment.findMany({ ...ROW, where: { AND: [...base, tab, purpose] }, orderBy: { createdAt: 'asc' } }));
}

const FOUND = 10;

/** Riders by the search of the Registrations list, with what is still to be paid for each: the entry (or their share) and a hire bike booked on its own. */
export async function ridersToPay(search: string, year: number) {
    const riders = await prisma.registration.findMany({
        where: { AND: [registrationWhere({ search, year, withoutId: true })] },
        // UNPAID is the first status and CANCELLED the last: who still has to pay is among the ones shown.
        orderBy: [{ status: 'asc' }, ...registrationOrder({ sort: 'name' })], take: FOUND,
        select: { id: true, firstName: true, lastName: true, bibNumber: true, teamName: true, status: true, registrationGroup: true, bikeHire: { select: { id: true, status: true, amount: true } } },
    });
    return Promise.all(riders.map(async ({ registrationGroup: entry, bikeHire, ...r }) => ({
        ...r,
        teamName: entry?.teamName ?? r.teamName,
        due: entry ? await dueFor(entry, r.id) : null,
        // With an unpaid entry the bike is part of what is due.
        bike: bikeHire?.status === 'PENDING' && !['UNPAID', 'CANCELLED'].includes(r.status) ? { id: bikeHire.id, amountKes: Math.round(bikeHire.amount) } : null,
    })));
}
