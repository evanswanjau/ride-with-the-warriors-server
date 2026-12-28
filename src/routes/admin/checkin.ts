/**
 * Race-day check-in (services/checkIn.ts).
 *
 *   GET  /api/v1/admin/checkin?q=jane&year=2027     paid riders matching a name, phone, bib, team or scanned
 *                                                   code: the first 20, and `total`
 *   POST /api/v1/admin/checkin/:registrationId      { item: bib | tshirt | bike, given: boolean }
 *                                                   409 ALREADY_GIVEN { details: { at, by } }
 *   POST /api/v1/admin/checkin/entry/:entryId       { item: bib | tshirt }: the whole team at once
 *
 * Searching needs any admin role; marking needs admin. Every mark is in the admin audit log.
 */
import { can } from '../../services/adminAreas.js';
import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { noAccess, requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { currentEvent, yearParam } from '../../services/events.js';
import { CHECK_IN_ITEMS, CheckInError, markEntry, markItem, searchRiders, entryAtDesk, type CheckInItem } from '../../services/checkIn.js';

export const adminCheckInRouter = Router();
adminCheckInRouter.use(requireAdmin);

const markSchema = z.object({
    item: z.enum(CHECK_IN_ITEMS as [CheckInItem, ...CheckInItem[]]),
    given: z.boolean(),
}).strict();

function refuse(res: Response, next: NextFunction, err: unknown) {
    if (!(err instanceof CheckInError)) return next(err);
    res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
}

adminCheckInRouter.get('/', async (req: AuthenticatedRequest, res, next) => {
    try {
        const year = yearParam(req.query.year) ?? (await currentEvent()).year;
        const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
        res.json({ year, ...await searchRiders(q, year, { kits: can(req.admin, 'checkin'), bikes: can(req.admin, 'bikes'), phone: can(req.admin, 'registrations') }) });
    } catch (err) {
        next(err);
    }
});

adminCheckInRouter.post('/:registrationId', async (req: AuthenticatedRequest, res, next) => {
    try {
        const body = markSchema.safeParse(req.body ?? {});
        if (!body.success) return res.status(400).json({ error: { code: 'VALIDATION', message: 'Say which item (bib, tshirt or bike) and whether it was given' } });
        if (!can(req.admin, body.data.item === 'bike' ? 'bikes' : 'checkin')) return noAccess(res);
        const checkIn = await markItem(req.params.registrationId, body.data.item, body.data.given, req.admin!.email);
        res.json({ checkIn });
    } catch (err) {
        refuse(res, next, err);
    }
});

adminCheckInRouter.get('/entry/:entryId', async (req, res, next) => {
    try {
        res.json({ riders: await entryAtDesk(req.params.entryId) });
    } catch (err) {
        next(err);
    }
});

adminCheckInRouter.post('/entry/:entryId', async (req: AuthenticatedRequest, res, next) => {
    try {
        const body = z.object({ item: z.enum(['bib', 'tshirt']) }).strict().safeParse(req.body ?? {});
        if (!body.success) return res.status(400).json({ error: { code: 'VALIDATION', message: 'Say which item: bib or tshirt' } });
        res.json(await markEntry(req.params.entryId, body.data.item, req.admin!.email));
    } catch (err) {
        refuse(res, next, err);
    }
});
