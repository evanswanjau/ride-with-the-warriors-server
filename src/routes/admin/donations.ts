import { Router } from 'express';
import { prisma } from '../../storage/prisma.js';
import { requireAdmin } from '../../middleware/auth.js';
import { pageOf } from '../../services/adminFilters.js';
import { donationList } from '../../services/adminDonations.js';
import { yearParam } from '../../services/events.js';

export const adminDonationsRouter = Router();

// Donations, newest first, with the numbers for the page's tabs. Takes year, status, search,
// dateFrom, dateTo (services/adminDonations.ts), page and limit.
adminDonationsRouter.get('/', requireAdmin, async (req, res) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 20);
        const list = await donationList(req.query, skip, limit);
        res.json({ ...list, pagination: answer(list.totals.count) });
    } catch (error) {
        console.error('[Admin Donations] Fetch error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch donations' } });
    }
});

// Statistics for donations
// ?year=2026 for one event's donations; every year by default.
adminDonationsRouter.get('/stats/summary', requireAdmin, async (req, res) => {
    try {
        const year = yearParam(req.query.year);
        const where = year ? { eventYear: year } : {};
        const [totalCount, paidCount, revenueResult] = await Promise.all([
            prisma.donation.count({ where }),
            prisma.donation.count({ where: { ...where, state: 'PAID' } }),
            prisma.donation.aggregate({ where: { ...where, state: 'PAID' }, _sum: { amountKes: true } }),
        ]);
        const unpaidCount = totalCount - paidCount;

        res.json({
            summary: {
                totalCount,
                paidCount,
                unpaidCount,
                totalAmount: revenueResult._sum.amountKes ?? 0,
            },
        });
    } catch (error) {
        console.error('[Admin Donations] Stats error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch donation stats' } });
    }
});

// Delete a donation
adminDonationsRouter.delete('/:id', requireAdmin, async (req, res) => {
    try {
        await prisma.donation.delete({ where: { id: req.params.id } });
        res.json({ success: true });
    } catch (error) {
        console.error('[Admin Donations] Delete error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to delete donation' } });
    }
});
