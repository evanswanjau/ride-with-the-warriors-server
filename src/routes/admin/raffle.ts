import { Router } from 'express';
import { prisma } from '../../storage/prisma.js';
import { requireAdmin } from '../../middleware/auth.js';
import { pageOf } from '../../services/adminFilters.js';
import { ticketList } from '../../services/adminRaffle.js';
import { assignTicketNumbers } from '../../services/numbering.js';

export const adminRaffleRouter = Router();

// Raffle tickets, newest first, with the numbers for the page's tabs and filters. Takes year,
// status, referralCode, search, dateFrom, dateTo (services/adminRaffle.ts), page and limit.
adminRaffleRouter.get('/', requireAdmin, async (req, res) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 50);
        const list = await ticketList(req.query, skip, limit);
        res.json({ ...list, pagination: answer(list.totals.count) });
    } catch (error) {
        console.error('[Admin Raffle] Fetch error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch raffle tickets' } });
    }
});

// Update raffle ticket status. A ticket marked paid gets its number, as a paid one does; nobody is messaged.
adminRaffleRouter.patch('/:id', requireAdmin, async (req, res) => {
    const { status } = req.body;
    const { id } = req.params;

    if (!['UNPAID', 'PAID'].includes(String(status).toUpperCase())) {
        return res.status(400).json({ error: { code: 'VALIDATION', message: 'Invalid status' } });
    }

    try {
        const ticket = await prisma.raffleTicket.update({
            where: { id },
            data: { status: String(status).toUpperCase() },
        });
        const [numbered] = ticket.status === 'PAID' ? await assignTicketNumbers([id]) : [];
        res.json({ ticket: numbered ?? ticket });
    } catch (error) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Raffle ticket not found' } });
    }
});

// Delete raffle ticket
adminRaffleRouter.delete('/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await prisma.raffleTicket.delete({ where: { id } });
        res.json({ ok: true });
    } catch (error) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Raffle ticket not found' } });
    }
});
