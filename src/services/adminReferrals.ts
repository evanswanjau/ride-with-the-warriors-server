/** The admin Referrals list: one reading of its search and tab for the list, its numbers and the CSV export. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { yearParam } from './events.js';

/** Every word has to match something: code, name, email or phone. */
const searchWhere = (search: unknown): Prisma.ReferralWhereInput => ({
    AND: searchTerms(search).map((term): Prisma.ReferralWhereInput => {
        const has = { contains: term, mode: 'insensitive' as const };
        return {
            OR: [
                { code: has }, { influencerName: has }, { influencerEmail: has }, { influencerPhone: has },
                ...phoneStarts(term).map(start => ({ influencerPhone: { startsWith: start } })),
            ],
        };
    }),
});

/** Codes with their tickets of the year, in the order asked for: ?sort=name | clicks | tickets | paid with ?dir; newest first by default. */
async function matching(q: ListQuery) {
    const year = yearParam(q.year);
    const [referrals, groups] = await Promise.all([
        prisma.referral.findMany({ where: searchWhere(q.search), orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
        prisma.raffleTicket.groupBy({ by: ['referralCode', 'status'], where: { referralCode: { not: null }, ...(year ? { eventYear: year } : {}) }, _count: { _all: true } }),
    ]);
    const tickets = new Map<string, { all: number; paid: number }>();
    for (const g of groups) {
        const t = tickets.get(g.referralCode!) ?? { all: 0, paid: 0 };
        t.all += g._count._all;
        if (g.status === 'PAID') t.paid += g._count._all;
        tickets.set(g.referralCode!, t);
    }
    const rows = referrals.map(r => ({ ...r, totalTickets: tickets.get(r.code)?.all ?? 0, paidTickets: tickets.get(r.code)?.paid ?? 0 }));

    type Row = (typeof rows)[number];
    const orders: Record<string, (a: Row, b: Row) => number> = {
        name: (a, b) => a.influencerName.localeCompare(b.influencerName),
        clicks: (a, b) => a.clicks - b.clicks,
        tickets: (a, b) => a.totalTickets - b.totalTickets,
        paid: (a, b) => a.paidTickets - b.paidTickets,
    };
    const order = orders[String(q.sort ?? '')];
    if (order) rows.sort((a, b) => (q.dir === 'desc' ? order(b, a) : order(a, b)));
    return rows;
}

const inTab = (status: unknown) => {
    const [tab] = listOf(status).map(s => s.toLowerCase());
    return (r: { isActive: boolean }) => (tab === 'active' ? r.isActive : tab === 'inactive' ? !r.isActive : true);
};

export async function referralList(q: ListQuery, skip: number, take: number) {
    const all = await matching(q);
    const rows = all.filter(inTab(q.status));
    const sum = (key: 'clicks' | 'totalTickets' | 'paidTickets') => rows.reduce((n, r) => n + r[key], 0);
    return {
        referrals: rows.slice(skip, skip + take),
        count: rows.length,
        /** Codes per tab, whatever the tab. */
        counts: { active: all.filter(r => r.isActive).length, inactive: all.filter(r => !r.isActive).length },
        /** Clicks are counted over every year; tickets follow ?year. */
        totals: { clicks: sum('clicks'), tickets: sum('totalTickets'), paid: sum('paidTickets') },
    };
}

/** The list's codes, and every ticket of the year bought with one of them. */
export async function referralsForExport(q: ListQuery) {
    const year = yearParam(q.year);
    const referrals = (await matching(q)).filter(inTab(q.status));
    const tickets = await prisma.raffleTicket.findMany({
        where: { referralCode: { in: referrals.map(r => r.code) }, ...(year ? { eventYear: year } : {}) },
        orderBy: { createdAt: 'desc' },
    });
    return { referrals, tickets };
}
