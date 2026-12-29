import { Router } from 'express';
import { noAccess, requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { can } from '../../services/adminAreas.js';
import { BIKE_HIRE_STATUSES, bikeHireList, setBikeHireStatus } from '../../services/adminBikeHires.js';
import { HasPaymentError } from '../../services/handMarks.js';
import { DraftError } from '../../services/registrations/drafts.js';
import { pageOf } from '../../services/adminFilters.js';

export const bikeHiresRouter = Router();

// Every route in this router is admin-only.
bikeHiresRouter.use(requireAdmin);

// Bike hires, newest first, with how many are in each tab. Takes year, status, search, page and limit.
bikeHiresRouter.get('/', async (req: AuthenticatedRequest, res, next) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 25);
        const { count, ...list } = await bikeHireList(req.query, skip, limit, can(req.admin, 'registrations'));
        res.json({ ...list, pagination: answer(count) });
    } catch (error) {
        next(error);
    }
});

bikeHiresRouter.post('/:id/status', async (req: AuthenticatedRequest, res, next) => {
    try {
        const status = BIKE_HIRE_STATUSES.find(s => s === req.body?.status);
        if (!status) return res.status(400).json({ error: { code: 'VALIDATION', message: 'Invalid status' } });
        // Cancelling changes what the rider booked.
        if (status === 'CANCELLED' && !can(req.admin, 'registrations')) return noAccess(res);
        const bikeHire = await setBikeHireStatus(req.params.id, status, req.admin!.email, can(req.admin, 'money'));
        if (!bikeHire) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Bike hire not found' } });
        res.json(bikeHire);
    } catch (error) {
        if (error instanceof DraftError || error instanceof HasPaymentError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        next(error);
    }
});
