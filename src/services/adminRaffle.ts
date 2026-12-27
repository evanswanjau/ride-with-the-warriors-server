/** The admin Raffle list: one reading of its search and filters for the list, its numbers and the CSV export. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { recordMarkedPaid, undoMarkedPaid } from './handMarks.js';
import { assignTicketNumbersIn, lockRaffles, LOCKED_TX } from './numbering.js';
import { createdWhere, known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { FALLBACK_EVENT, yearParam } from './events.js';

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
            ...(statuses.length && without !== 'status' ? [{ status: { in: known(statuses, ['PAID', 'UNPAID', 'VOID']) } }] : []),
            ...(codes.length && without !== 'referralCode' ? [codeWhere(codes)] : []),
        ],
    };
}

export async function ticketList(q: ListQuery, skip: number, take: number) {
    const where = ticketWhere(q);
    const year = yearParam(q.year);
    const [rows, count, paid, unpriced, byStatus, byCode, sold] = await Promise.all([
        prisma.raffleTicket.findMany({ where, skip, take, omit: { paymentDetails: true }, include: { _count: { select: { payments: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
        prisma.raffleTicket.count({ where }),
        prisma.raffleTicket.aggregate({ where: { AND: [where, { status: 'PAID' }] }, _sum: { priceKes: true } }),
        prisma.raffleTicket.count({ where: { AND: [where, { status: 'PAID', priceKes: null }] } }),
        prisma.raffleTicket.groupBy({ by: ['status'], where: ticketWhere(q, 'status'), _count: true }),
        prisma.raffleTicket.groupBy({ by: ['referralCode'], where: ticketWhere(q, 'referralCode'), _count: { _all: true } }),
        prisma.raffleTicket.count({ where: { ...(year ? { eventYear: year } : {}), status: 'PAID' } }),
    ]);
    return {
        tickets: rows.map(({ _count, ...t }) => ({ ...t, hasPayment: _count.payments > 0 })),
        totals: {
            count,
            // Each ticket at the price it was sold for, as on the Overview.
            paidKes: (paid._sum.priceKes ?? 0) + unpriced * FALLBACK_EVENT.rafflePrice,
            /** Paid tickets of the whole year, whatever the filters. */
            sold,
        },
        counts: Object.fromEntries(byStatus.map(g => [g.status, g._count])),
        referrals: byCode.map(g => ({ value: g.referralCode ?? NO_CODE, count: g._count._all })).sort((a, b) => b.count - a.count),
    };
}

export const ticketsForExport = (q: ListQuery) =>
    prisma.raffleTicket.findMany({ where: ticketWhere(q), orderBy: [{ eventYear: 'desc' }, { createdAt: 'asc' }] });

const paymentsOf = (id: string): Prisma.PaymentWhereInput => ({ raffleTicketIds: { has: id } });

/** Marks a ticket paid (recorded as cash, and numbered) or not paid. A void ticket is returned as it is. */
export async function setTicketPaid(id: string, paid: boolean, by: string) {
    return prisma.$transaction(async (tx) => {
        await lockRaffles(tx, [id]);
        await tx.$queryRaw`SELECT "id" FROM "RaffleTicket" WHERE "id" = ${id} FOR UPDATE`;
        const ticket = await tx.raffleTicket.findUnique({ where: { id } });
        if (!ticket || ticket.status === 'VOID') return ticket;
        if (!paid) await undoMarkedPaid(tx, paymentsOf(id), by);
        else if (ticket.status !== 'PAID') await recordMarkedPaid(tx, { purpose: 'RAFFLE', raffleTicketIds: [id] }, ticket.priceKes ?? FALLBACK_EVENT.rafflePrice, by);
        await tx.raffleTicket.update({ where: { id }, data: { status: paid ? 'PAID' : 'UNPAID' } });
        if (paid) await assignTicketNumbersIn(tx, [id]);
        return tx.raffleTicket.findUnique({ where: { id } });
    }, LOCKED_TX);
}

/** Null when there is no such ticket. A paid ticket's money then waits under "To sort out". */
export async function removeTicket(id: string, by: string): Promise<'deleted' | 'voided' | null> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "RaffleTicket" WHERE "id" = ${id} FOR UPDATE`;
        const ticket = await tx.raffleTicket.findUnique({ where: { id } });
        if (!ticket) return null;
        if (ticket.status === 'VOID') return 'voided';
        const live = await tx.payment.count({ where: { ...paymentsOf(id), status: { in: ['PAID', 'PENDING', 'FLAGGED'] } } });
        if (ticket.status === 'UNPAID' && !ticket.ticketNumber && live === 0) {
            await tx.raffleTicket.delete({ where: { id } });
            return 'deleted';
        }
        await tx.raffleTicket.update({ where: { id }, data: { status: 'VOID', voidedAt: new Date(), voidedBy: by } });
        await tx.payment.updateMany({ where: { ...paymentsOf(id), status: 'PAID', problem: null }, data: { problem: 'CANCELLED', problemAt: new Date() } });
        return 'voided';
    }, LOCKED_TX);
}
