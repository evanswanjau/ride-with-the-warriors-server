/** The admin Feedback list: one reading of its search and filters for the answers, the ratings and the CSV export. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { createdWhere, listOf, searchTerms, type ListQuery } from './adminFilters.js';
import { yearParam } from './events.js';

type Where = Prisma.EventFeedbackWhereInput;

function feedbackWhere(q: ListQuery, without?: 'rating' | 'role'): Where {
    const year = yearParam(q.year);
    const roles = listOf(q.role).map(s => s.toUpperCase());
    const ratings = listOf(q.rating);
    return {
        AND: [
            year ? { eventYear: year } : {},
            ...searchTerms(q.search).map((term): Where => {
                const has = { contains: term, mode: 'insensitive' as const };
                return { OR: [{ firstName: has }, { lastName: has }, { highlights: has }, { improvements: has }] };
            }),
            ...createdWhere(q),
            ...(roles.length && without !== 'role' ? [{ role: { in: roles } }] : []),
            // Anything that is not a rating matches nobody.
            ...(ratings.length && without !== 'rating' ? [{ rating: { in: ratings.map(Number).filter(Number.isInteger) } }] : []),
        ],
    };
}

const NEWEST = [{ createdAt: 'desc' as const }, { id: 'asc' as const }];

export async function feedbackList(q: ListQuery, skip: number, take: number) {
    const where = feedbackWhere(q);
    const [entries, count, byRating, byRole] = await Promise.all([
        prisma.eventFeedback.findMany({ where, skip, take, orderBy: NEWEST }),
        prisma.eventFeedback.count({ where }),
        prisma.eventFeedback.groupBy({ by: ['rating'], where: feedbackWhere(q, 'rating'), _count: { _all: true } }),
        prisma.eventFeedback.groupBy({ by: ['role'], where: feedbackWhere(q, 'role'), _count: { _all: true } }),
    ]);
    const total = byRating.reduce((n, g) => n + g._count._all, 0);
    return {
        entries, count,
        /** Every answer with the other filters applied, whatever rating is chosen; the average is theirs. */
        total,
        averageRating: total ? Math.round((byRating.reduce((n, g) => n + g.rating * g._count._all, 0) / total) * 10) / 10 : 0,
        ratings: byRating.map(g => ({ value: String(g.rating), count: g._count._all })),
        roles: byRole.map(g => ({ value: g.role, count: g._count._all })),
    };
}

export const feedbackForExport = (q: ListQuery) => prisma.eventFeedback.findMany({ where: feedbackWhere(q), orderBy: NEWEST });
