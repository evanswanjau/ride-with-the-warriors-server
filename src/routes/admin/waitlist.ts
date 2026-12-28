/**
 * The waiting list (services/registrations/waitlist.ts): who asked for a place once the ride was full.
 *
 *   GET /api/v1/admin/waitlist?year=2027&page=1    in the order they joined, with who to contact
 *
 * Download: GET /api/v1/admin/exports/waitlist.csv?year=2027
 */
import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { pageOf } from '../../services/adminFilters.js';
import { currentEvent, yearParam } from '../../services/events.js';
import { listWaitlist, waitlistTotals } from '../../services/registrations/waitlist.js';

export const adminWaitlistRouter = Router();

adminWaitlistRouter.get('/', requireAdmin, async (req, res, next) => {
    try {
        const year = yearParam(req.query.year) ?? (await currentEvent()).year;
        const { skip, limit, answer } = pageOf(req.query, 50);
        const [entries, totals] = await Promise.all([listWaitlist(year, { skip, take: limit }), waitlistTotals(year)]);
        res.json({ year, riders: totals.riders, entries, pagination: answer(totals.entries) });
    } catch (err) {
        next(err);
    }
});
