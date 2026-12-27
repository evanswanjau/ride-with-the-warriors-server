/** The admin Donations list: one reading of its search and filters for the list, its numbers and the CSV export. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { createdWhere, known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { yearParam } from './events.js';

type Where = Prisma.DonationWhereInput;

function donationWhere(q: ListQuery, without?: 'status'): Where {
    const year = yearParam(q.year);
    const statuses = listOf(q.status).map(s => s.toUpperCase());
    return {
        AND: [
            year ? { eventYear: year } : {},
            ...searchTerms(q.search).map((term): Where => {
                const has = { contains: term, mode: 'insensitive' as const };
                return {
                    OR: [
                        // A whole id only, for links from Payments.
                        { id: { equals: term, mode: 'insensitive' } },
                        { name: has },
                        { email: has },
                        { mpesaCode: has },
                        { phone: has },
                        ...phoneStarts(term).map(start => ({ phone: { startsWith: start } })),
                    ],
                };
            }),
            ...createdWhere(q),
            ...(statuses.length && without !== 'status' ? [{ status: { in: known(statuses, ['PENDING', 'PAID', 'FAILED']) } }] : []),
        ],
    };
}

export async function donationList(q: ListQuery, skip: number, take: number) {
    const where = donationWhere(q);
    const [rows, count, paid, byStatus] = await Promise.all([
        prisma.donation.findMany({ where, skip, take, omit: { paymentDetails: true }, include: { _count: { select: { payments: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
        prisma.donation.count({ where }),
        prisma.donation.aggregate({ where: { AND: [where, { status: 'PAID' }] }, _sum: { amountKes: true } }),
        prisma.donation.groupBy({ by: ['status'], where: donationWhere(q, 'status'), _count: true }),
    ]);
    return {
        donations: rows.map(({ _count, ...d }) => ({ ...d, hasPayment: _count.payments > 0 })),
        totals: { count, paidKes: paid._sum.amountKes ?? 0 },
        counts: Object.fromEntries(byStatus.map(g => [g.status, g._count])),
    };
}

export const donationsForExport = (q: ListQuery) =>
    prisma.donation.findMany({ where: donationWhere(q), orderBy: [{ eventYear: 'desc' }, { createdAt: 'asc' }] });
