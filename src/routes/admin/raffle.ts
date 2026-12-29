import { Router, type Response } from 'express';
import { requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { pageOf } from '../../services/adminFilters.js';
import { removeTicket, setTicketPaid, ticketList } from '../../services/adminRaffle.js';
import { HasPaymentError } from '../../services/handMarks.js';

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

const failed = (res: Response, error: unknown, what: string) => {
    if (error instanceof HasPaymentError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    console.error(`[Admin Raffle] ${what} failed:`, error);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. Try again.' } });
};
const notFound = (res: Response) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Raffle ticket not found' } });

// Update raffle ticket status. A ticket marked paid gets its number and is recorded as cash; nobody is messaged.
adminRaffleRouter.patch('/:id', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const status = String(req.body?.status).toUpperCase();
    if (status !== 'UNPAID' && status !== 'PAID') {
        return res.status(400).json({ error: { code: 'VALIDATION', message: 'Invalid status' } });
    }
    try {
        const ticket = await setTicketPaid(req.params.id, status === 'PAID', req.admin!.email);
        if (!ticket) return notFound(res);
        if (ticket.status === 'VOID') return res.status(409).json({ error: { code: 'TICKET_VOID', message: 'This ticket was cancelled. Sell a new one instead.' } });
        res.json({ ticket });
    } catch (error) {
        failed(res, error, 'Status change');
    }
});

// Removes a ticket: an unpaid one is deleted; one with a number or a payment is cancelled and kept, so
// its number is never given to someone else and its money stays in the books.
adminRaffleRouter.delete('/:id', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
        const result = await removeTicket(req.params.id, req.admin!.email);
        if (!result) return notFound(res);
        res.json({ ok: true, voided: result === 'voided' });
    } catch (error) {
        failed(res, error, 'Remove');
    }
});
