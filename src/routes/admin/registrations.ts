import { Router, type Response } from 'express';
import { currentEvent } from '../../services/events.js';
import { prisma } from '../../storage/prisma.js';
import { z } from 'zod';
import { can } from '../../services/adminAreas.js';
import { requireAdmin, AuthenticatedRequest } from '../../middleware/auth.js';
import { writeAudit } from '../../middleware/adminAudit.js';
import { getRider, OLD_RIDER_COLUMNS, setEntryStatus } from '../../services/registrations/entries.js';
import {
    RegistrationActionError, addRefundNote, cancelEntry, cancelRider, editRiderDetails, moveRider, payShareInCash, registrationHistory, riderWithEntry,
} from '../../services/adminRegistrations.js';
import { MoneyError } from '../../services/moneyTools.js';
import { DraftError } from '../../services/registrations/drafts.js';
import { correctProfile } from '../../services/riderProfiles.js';
import { HasPaymentError } from '../../services/handMarks.js';
import { registrationNumbers, registrationOptions, registrationOrder, registrationWhere } from '../../services/registrations/adminList.js';
import { normalizePhone } from '../../utils/identity.js';
import { yearParam } from '../../services/events.js';
import { registrationTotals } from '../../services/dashboardStats.js';
import { idNumberString } from '../../validation/idNumber.js';
import { militaryEntries } from '../../services/registrations/militaryEntries.js';

export const adminRegistrationsRouter = Router();

/** The order by amount says who paid most, so without Money it is the usual order. */
const sortFor = (req: AuthenticatedRequest) => (req.query.sort === 'amount' && !can(req.admin, 'money') ? { ...req.query, sort: undefined, dir: undefined } : req.query);

// Registrations with pagination, search, filters and sorting (services/registrations/adminList.ts).
// ?year=2026 limits the list to one event; every year by default.
adminRegistrationsRouter.get('/', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
        const page = Number(req.query.page) || 1;
        const limit = Number(req.query.limit) || 20;
        const skip = (page - 1) * limit;

        // Rider rows with their entry's price and categories (the entry holds them now). The
        // stored form (payload) is not returned.
        const [rows, numbers] = await Promise.all([
            prisma.registration.findMany({
                where: registrationWhere(req.query),
                skip,
                take: limit,
                orderBy: registrationOrder(sortFor(req)),
                omit: OLD_RIDER_COLUMNS,
                include: { registrationGroup: { select: { pricing: true, classifications: true } } },
            }),
            registrationNumbers(req.query),
        ]);
        const total = numbers.totals.riders;
        const registrations = rows.map(({ registrationGroup, ...reg }) => ({
            ...reg,
            pricing: registrationGroup?.pricing ?? null,
            classifications: registrationGroup?.classifications ?? null,
        }));

        res.json({
            registrations,
            // totals: the filtered list; counts and lateCount: the same filters without the status.
            ...numbers,
            pagination: {
                total,
                pages: Math.ceil(total / limit),
                page,
                limit
            }
        });
    } catch (error) {
        console.error('Admin Fetch error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch registrations' } });
    }
});

/** The filters; without Registrations the search does not find anyone by ID number. */
const asked = (req: AuthenticatedRequest) => ({ ...req.query, withoutId: !can(req.admin, 'registrations') });

// How many riders the same query finds, per status, without the riders.
adminRegistrationsRouter.get('/counts', requireAdmin, async (req: AuthenticatedRequest, res, next) => {
    try {
        res.json(await registrationNumbers(asked(req)));
    } catch (error) {
        next(error);
    }
});

// Riders per option of each filter's tick list; takes the same query as the list.
adminRegistrationsRouter.get('/options', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
        res.json({ options: await registrationOptions(asked(req)) });
    } catch (error) {
        console.error('Admin filter options error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to count the filter options' } });
    }
});

// Change a rider's ID/passport number. Riders can't change it themselves
// (PATCH /me/riders/:id refuses it), so this is the only way, and it is audited
// with the old and new value on top of the generic admin audit row.
const idNumberSchema = z.object({
    idNumber: idNumberString().refine(v => v !== '', 'Enter the ID or passport number'),
    reason: z.string().trim().min(3, 'Give a reason for the change').max(500),
});

adminRegistrationsRouter.patch('/:id/id-number', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const body = idNumberSchema.safeParse(req.body ?? {});
    if (!body.success) {
        return res.status(400).json({ error: { code: 'VALIDATION', message: body.error.issues[0]?.message ?? 'Invalid details' } });
    }
    const { idNumber, reason } = body.data;
    try {
        const reg = await prisma.registration.findUnique({ where: { id: req.params.id }, select: { id: true, idNumber: true, eventYear: true, riderProfileId: true, dob: true } });
        if (!reg) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Registration not found' } });
        if (reg.idNumber === idNumber) return res.json({ registration: { id: reg.id, idNumber: reg.idNumber } });

        const clash = await prisma.registration.findFirst({
            where: { idNumber, eventYear: reg.eventYear, id: { not: reg.id }, status: { not: 'CANCELLED' } },
            select: { id: true },
        });
        if (clash) {
            return res.status(409).json({ error: { code: 'ID_IN_USE', message: `Another ${reg.eventYear} registration (${clash.id}) already uses that ID number.` } });
        }

        const updated = await prisma.$transaction(async (tx) => {
            await correctProfile(tx, reg, { idNumber });
            return tx.registration.update({ where: { id: reg.id }, data: { idNumber } });
        });
        await writeAudit({
            adminId: req.admin!.id,
            adminEmail: req.admin!.email,
            action: 'registration:change-id-number',
            entityId: reg.id,
            status: 200,
            ip: req.ip ?? null,
            details: { from: reg.idNumber, to: idNumber, reason },
        });
        res.json({ registration: { id: updated.id, idNumber: updated.idNumber } });
    } catch (error) {
        console.error('[Admin] ID number change failed:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Could not change the ID number' } });
    }
});

// What an admin does to a rider (services/adminRegistrations.ts). Each writes an audit row with the
// reason and the old and new values, on top of the generic admin audit row.
const reason = z.string().trim().min(3, 'Give a reason').max(500);
const optionalPhone = z.string().trim().max(30).nullable().optional().transform((v, ctx) => {
    if (!v) return v === undefined ? undefined : null;
    const phone = normalizePhone(v);
    if (!phone) ctx.addIssue({ code: 'custom', message: 'Enter a Kenyan phone number, like 0712 345 678' });
    return phone;
});
const optionalText = (max: number) => z.string().trim().max(max).transform(v => v || null).nullable().optional();
const detailsSchema = z.object({
    firstName: z.string().trim().min(1).max(80).optional(),
    lastName: z.string().trim().min(1).max(80).optional(),
    email: z.string().trim().toLowerCase().email().max(200).nullable().optional(),
    phoneNumber: optionalPhone,
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional(),
    gender: z.enum(['male', 'female']).nullable().optional(),
    tshirtSize: optionalText(10),
    emergencyContactName: optionalText(120),
    emergencyPhone: optionalPhone,
    /** Give the rider the category of their birth date, with a bib of it. */
    applyCategory: z.boolean().optional(),
    reason,
}).strict();
const moveSchema = z.object({ toRegistrationId: z.string().trim().min(1), reason }).strict();
const cancelSchema = z.object({ reason }).strict();
const refundSchema = z.object({ note: z.string().trim().min(3, 'Write the note').max(1000), amountKes: z.number().int().min(0).max(10_000_000).nullable().optional() }).strict();

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<unknown>;
/** Runs an action, turning RegistrationActionError into its own status. */
const action = (fn: Handler) => async (req: AuthenticatedRequest, res: Response) => {
    try {
        await fn(req, res);
    } catch (err) {
        if (err instanceof RegistrationActionError || err instanceof HasPaymentError || err instanceof MoneyError || err instanceof DraftError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
        console.error('[Admin] Registration action failed:', err);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. Try again.' } });
    }
};
const audit = (req: AuthenticatedRequest, what: string, entityId: string, details: unknown) => writeAudit({
    adminId: req.admin!.id, adminEmail: req.admin!.email, action: `registration:${what}`, entityId, status: 200, ip: req.ip ?? null, details,
});
const invalid = (res: Response, error: z.ZodError) =>
    res.status(400).json({ error: { code: 'VALIDATION', message: error.issues[0]?.message ?? 'Invalid details' } });

const STATUS_CHANGES = ['UNPAID', 'PAID', 'CONFIRMED', 'COMPLEMENTARY'] as const;
const statusSchema = z.object({ status: z.enum(STATUS_CHANGES, { errorMap: () => ({ message: 'Invalid status' }) }), reason: reason.optional() });
adminRegistrationsRouter.patch('/:id', requireAdmin, action(async (req, res) => {
    // Cancelling keeps who, when and why, so it only goes through POST /:id/cancel.
    if (req.body?.status === 'CANCELLED') {
        return res.status(400).json({ error: { code: 'USE_CANCEL', message: 'Use Cancel entry, with a reason, to cancel.' } });
    }
    const body = statusSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    // The whole entry (team / family) takes the status.
    const row = await getRider(req.params.id);
    if (!row?.registrationGroupId) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Registration not found' } });
    const riders = await setEntryStatus(row.registrationGroupId, body.data.status, req.admin!.email);
    await audit(req, 'change-status', row.id, { from: row.status, to: body.data.status, reason: body.data.reason });
    res.json({ registration: riders.find(r => r.id === row.id) ?? riders[0] });
}));

adminRegistrationsRouter.patch('/:id/details', requireAdmin, action(async (req, res) => {
    const body = detailsSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const { reason: why, applyCategory, ...edit } = body.data;
    const { rider, changes, categoryNow } = await editRiderDetails(req.params.id, edit, applyCategory);
    if (Object.keys(changes).length) await audit(req, 'edit-details', rider.id, { changes, reason: why });
    res.json({ registration: rider, changed: Object.keys(changes), categoryNow });
}));

adminRegistrationsRouter.post('/:id/move', requireAdmin, action(async (req, res) => {
    const body = moveSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const moved = await moveRider(req.params.id, body.data.toRegistrationId);
    await audit(req, 'move', req.params.id, { from: moved.fromEntryId, to: moved.toEntryId, fromTeam: moved.fromTeam, toTeam: moved.toTeam, reason: body.data.reason });
    res.json({ registration: moved.rider });
}));

// Cancels the rider's whole entry (family / team). Rows, bibs and payment history are kept.
adminRegistrationsRouter.post('/:id/cancel', requireAdmin, action(async (req, res) => {
    const body = cancelSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const result = await cancelEntry(req.params.id, req.admin?.email ?? 'admin');
    await audit(req, 'cancel', req.params.id, { entry: result.entryId, cancelled: result.cancelled, reason: body.data.reason });
    res.json({ ok: true, cancelled: result.cancelled });
}));

// One rider only: cancelled, or taken off an entry still being made.
adminRegistrationsRouter.post('/:id/cancel-rider', requireAdmin, action(async (req, res) => {
    const body = cancelSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const result = await cancelRider(req.params.id, req.admin!.email);
    await audit(req, 'cancel-rider', req.params.id, { entry: result.entryId, removed: result.removed, reason: body.data.reason });
    res.json({ ok: true, removed: result.removed });
}));

// One rider's share of a team whose riders pay one by one, received in cash.
adminRegistrationsRouter.post('/:id/pay-share', requireAdmin, action(async (req, res) => {
    const body = cancelSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const rider = await payShareInCash(req.params.id, req.admin!.email, body.data.reason);
    await audit(req, 'pay-share', rider.id, { amountKes: rider.amountKes, reason: body.data.reason });
    res.json({ registration: rider });
}));

adminRegistrationsRouter.post('/:id/refund-notes', requireAdmin, action(async (req, res) => {
    const body = refundSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(res, body.error);
    const note = await addRefundNote(req.params.id, body.data, req.admin!);
    await audit(req, 'refund-note', req.params.id, { note: note.note, amountKes: note.amountKes });
    res.status(201).json({ note });
}));

// Military entries (free when declared), read only: GET ?year=2027 (the current event by default)
// lists them with their riders (services/registrations/militaryEntries.ts).
const militaryListSchema = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });
adminRegistrationsRouter.get('/military', requireAdmin, action(async (req, res) => {
    const q = militaryListSchema.safeParse({ year: req.query.year });
    if (!q.success) return invalid(res, q.error);
    const year = q.data.year ?? (await currentEvent()).year;
    res.json({ year, ...await militaryEntries(year) });
}));

adminRegistrationsRouter.get('/:id/history', requireAdmin, action(async (req, res) => {
    res.json(await registrationHistory(req.params.id, can(req.admin, 'money')));
}));

// One rider with everyone in their entry, for the rider page and the cancel window.
adminRegistrationsRouter.get('/:id', requireAdmin, action(async (req, res) => {
    res.json(await riderWithEntry(req.params.id));
}));

// Statistics
// ?year=2026 for one event's riders; every year by default. Counts are riders (rows);
// circuit and type come from each rider's entry.
adminRegistrationsRouter.get('/stats/summary', requireAdmin, async (req, res) => {
    try {
        const year = yearParam(req.query.year);
        const totals = await registrationTotals(year);
        const perEntry = await prisma.$queryRaw<{ circuitId: string; type: string; n: number }[]>`
            SELECT g."circuitId", g."type", COUNT(*)::int AS n
            FROM "Registration" r JOIN "RegistrationGroup" g ON g."id" = r."registrationGroupId"
            WHERE ${year ?? null}::int IS NULL OR r."eventYear" = ${year ?? null}::int
            GROUP BY 1, 2`;
        const count = (key: 'circuitId' | 'type') => {
            const m = new Map<string, number>();
            for (const row of perEntry) m.set(row[key], (m.get(row[key]) ?? 0) + row.n);
            return [...m].map(([value, n]) => ({ [key]: value, _count: n }));
        };

        res.json({
            summary: {
                total: totals.total,
                // Riders who paid; complimentary riders are counted on their own.
                paid: totals.paid - totals.complimentary - totals.confirmed,
                unpaid: totals.unpaid,
                cancelled: totals.cancelled,
                complimentary: totals.complimentary,
                revenue: totals.revenue
            },
            byCircuit: count('circuitId'),
            byType: count('type')
        });
    } catch (error) {
        console.error('Stats error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch statistics' } });
    }
});
