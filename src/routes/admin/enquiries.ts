/**
 * Contact form messages (services/enquiries.ts).
 *
 *   GET   /api/v1/admin/enquiries?state=waiting    newest first, with how many wait for an answer
 *   PATCH /api/v1/admin/enquiries/:id              { done: true | false }
 */
import { Router } from 'express';
import { z } from 'zod';
import { requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { pageOf } from '../../services/adminFilters.js';
import { enquiryList, setEnquiryDone } from '../../services/enquiries.js';
import { zodToApiError } from '../../validation/zodError.js';

export const adminEnquiriesRouter = Router();
adminEnquiriesRouter.use(requireAdmin);

adminEnquiriesRouter.get('/', async (req, res, next) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 25);
        const { count, ...list } = await enquiryList(req.query, skip, limit);
        res.json({ ...list, pagination: answer(count) });
    } catch (err) {
        next(err);
    }
});

adminEnquiriesRouter.patch('/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
        const body = z.object({ done: z.boolean() }).strict().safeParse(req.body ?? {});
        if (!body.success) return res.status(400).json(zodToApiError(body.error));
        const enquiry = await setEnquiryDone(req.params.id, body.data.done, req.admin!.email);
        if (!enquiry) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Message not found' } });
        res.json({ enquiry });
    } catch (err) {
        next(err);
    }
});
