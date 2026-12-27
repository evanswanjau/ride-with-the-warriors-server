/** The admin Raffle list: one reading of its search and filters for the list, its numbers and the CSV export. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { createdWhere, known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { raffleTotals } from './dashboardStats.js';
import { yearParam } from './events.js';

type Where = Prisma.RaffleTicketWhereInput;
/** ?referralCode=NONE: tickets bought without a code. */
const NO_CODE = 'NONE';

const codeWhere = (codes: string[]): Where => ({ OR: codes.map(c => (c === NO_CODE ? { referralCode: null } : { referralCode: c })) });

function searchWhere(search: unknown): Where[] {
    return searchTerms(search).map((term): Where => {
        const has = { contains: term, mode: 'insensitive' as const };
        return {
            OR: [
                // Whole ids only, for links from other pages: a ticket's, or a payment's for all its tickets.
                { id: { equals: term, mode: 'insensitive' } },
                { payments: { some: { paymentId: { equals: term, mode: 'insensitive' } } } },
                { ticketNumber: has },
                { mpesaCode: has },
                { firstName: has },
                { lastName: has },
                { email: has },
                { phoneNumber: has },
                ...phoneStarts(term).map(start => ({ phoneNumber: { startsWith: start } })),
            ],
        };
    });
}

function ticketWhere(q: ListQuery, without?: 'status' | 'referralCode'): Where {
    const year = yearParam(q.year);
    const statuses = listOf(q.status).map(s => s.toUpperCase());
    const codes = listOf(q.referralCode).map(s => s.toUpperCase());
    return {
        AND: [
            year ? { eventYear: year } : {},
            ...searchWhere(q.search),
            ...createdWhere(q),
            ...(statuses.length && without !== 'status' ? [{ status: { in: known(statuses, ['PAID', 'UNPAID']) } }] : []),
            ...(codes.length && without !== 'referralCode' ? [codeWhere(codes)] : []),
        ],
    };
}

export async function ticketList(q: ListQuery, skip: number, take: number) {
    const where = ticketWhere(q);
    const [rows, byYear, byStatus, byCode, all] = await Promise.all([
        prisma.raffleTicket.findMany({ where, skip, take, omit: { paymentDetails: true }, include: { _count: { select: { payments: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
        prisma.raffleTicket.groupBy({ by: ['eventYear', 'status'], where, _count: true }),
        prisma.raffleTicket.groupBy({ by: ['status'], where: ticketWhere(q, 'status'), _count: true }),
        prisma.raffleTicket.groupBy({ by: ['referralCode'], where: ticketWhere(q, 'referralCode'), _count: { _all: true } }),
        raffleTotals(yearParam(q.year)),
    ]);
    return {
        tickets: rows.map(({ _count, ...t }) => ({ ...t, hasPayment: _count.payments > 0 })),
        totals: {
            count: byYear.reduce((n, g) => n + g._count, 0),
            // Each ticket at its own year's price, as on the Overview.
            paidKes: byYear.filter(g => g.status === 'PAID').reduce((n, g) => n + g._count * all.priceFor(g.eventYear), 0),
            /** Paid tickets of the whole year, whatever the filters. */
            sold: all.paid,
        },
        counts: Object.fromEntries(byStatus.map(g => [g.status, g._count])),
        referrals: byCode.map(g => ({ value: g.referralCode ?? NO_CODE, count: g._count._all })).sort((a, b) => b.count - a.count),
    };
}

export const ticketsForExport = (q: ListQuery) =>
    prisma.raffleTicket.findMany({ where: ticketWhere(q), orderBy: [{ eventYear: 'desc' }, { createdAt: 'asc' }] });
