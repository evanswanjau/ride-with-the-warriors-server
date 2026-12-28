/**
 * POST /api/v1/payment-reports: "I paid, but got no confirmation" (services/paymentReports/send.ts).
 * Names one item, as its payment route does: entryId, registrationId, raffleTicketIds or bikeHireId
 * (with a login), donationId (with its donationToken or a login), or payToken (from a pay link).
 */
import { Router } from 'express';
import { z } from 'zod';
import { reportIpLimiter, reportLimiter } from '../middleware/rateLimit.js';
import { optionalUser, type UserRequest } from '../middleware/userAuth.js';
import { ReportError, sendReport } from '../services/paymentReports/send.js';
import { normalizePhone } from '../utils/identity.js';
import { mpesaCode, wholeShillings } from '../validation/money.js';

export const paymentReportsRouter = Router();

const id = z.string().trim().min(1).max(100).optional();
const schema = z.object({
    entryId: id, registrationId: id, donationId: id, bikeHireId: id, payToken: id,
    raffleTicketIds: z.array(z.string().trim().min(1).max(100)).min(1).max(20).optional(),
    donationToken: z.string().max(200).optional(),
    mpesaCode,
    amountKes: wholeShillings,
    phone: z.string({ required_error: 'Enter the phone number that paid' }).transform((v, ctx) => normalizePhone(v) ?? (ctx.addIssue({ code: 'custom', message: 'Enter the phone number that paid, like 0712 345 678' }), z.NEVER)),
    note: z.string().trim().max(500, 'Keep the note under 500 letters').optional(),
}).strict().refine(v => [v.entryId, v.registrationId, v.donationId, v.bikeHireId, v.payToken, v.raffleTicketIds].filter(Boolean).length === 1, 'Say what you paid for');

paymentReportsRouter.post('/', reportIpLimiter, optionalUser, reportLimiter, async (req: UserRequest, res, next) => {
    try {
        const body = schema.safeParse(req.body ?? {});
        if (!body.success) return res.status(400).json({ error: { code: 'VALIDATION', message: body.error.issues[0]?.message ?? 'Invalid details' } });
        const { mpesaCode: code, amountKes, phone, note, ...item } = body.data;
        res.status(201).json({ report: await sendReport(item, req.account?.id ?? null, { mpesaCode: code, amountKes, phone, note: note || null }) });
    } catch (err) {
        if (err instanceof ReportError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
        next(err);
    }
});
