/**
 * The logged-in participant's own data. Everything here is scoped to the
 * session's account, so nothing is masked.
 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { writeAccountAudit } from '../middleware/adminAudit.js';
import { publicAccount } from '../services/accountService.js';
import { buildQuote, type PricingResult } from '../services/pricing.js';
import { requireUser, UserRequest } from '../middleware/userAuth.js';
import { paymentGateway } from '../services/paymentGateway.js';
import { attemptRefused, attemptSent, beginAttempt } from '../services/payments.js';
import { BIKES_SOLD_OUT, bikesLeft, eventForYear } from '../services/events.js';
import { syncRiderModel } from '../services/backfills/riderModel.js';
import { amountDue, entryCodeOf, getRider, OLD_RIDER_COLUMNS, PAID_STATUSES } from '../services/registrations/entries.js';
import { parseDob } from '../services/riderProfiles.js';
import { DraftError, withDraftById } from '../services/registrations/drafts.js';


export const meRouter = Router();
meRouter.use(requireUser);

type Reg = Omit<Prisma.RegistrationGetPayload<{ include: { bikeHire: true } }>, 'payload' | 'pricing' | 'classifications'>;
type GroupedReg = Reg & Prisma.RegistrationGetPayload<{ select: { registrationGroup: true } }>;

function riderView(r: Reg) {
    return {
        id: r.id,
        firstName: r.firstName,
        lastName: r.lastName,
        category: r.category,
        bibNumber: r.bibNumber,
        status: r.status,
        isCaptain: r.isCaptain,
        riderProfileId: r.riderProfileId,
        gender: r.gender,
        dob: r.dob,
        tshirtSize: r.tshirtSize,
        emergencyContactName: r.emergencyContactName,
        emergencyPhone: r.emergencyPhone,
        isMilitary: r.isMilitary,
        rank: r.rank,
        service: r.service,
        serviceNumber: r.serviceNumber,
        unit: r.unit,
        email: r.email,
        phoneNumber: r.phoneNumber,
        bikeHire: r.bikeHire ? { id: r.bikeHire.id, status: r.bikeHire.status, amount: r.bikeHire.amount } : null,
        // A team paying rider by rider: this rider's share and when their pay link went out.
        amountKes: r.amountKes,
        payLinkSentAt: r.payLinkSentAt,
    };
}

meRouter.get('/history', async (req: UserRequest, res, next) => {
    try {
        const accountId = req.account!.id;
        const yearParam = Number(req.query.year);

        // Which years has this person taken part in?
        const [regYears, ticketYears, donationYears] = await Promise.all([
            prisma.registration.findMany({ where: { OR: [{ accountId }, { participantAccountId: accountId }] }, select: { eventYear: true }, distinct: ['eventYear'] }),
            prisma.raffleTicket.findMany({ where: { accountId }, select: { eventYear: true }, distinct: ['eventYear'] }),
            prisma.donation.findMany({ where: { accountId }, select: { eventYear: true }, distinct: ['eventYear'] }),
        ]);
        const years = [...new Set([...regYears, ...ticketYears, ...donationYears].map(y => y.eventYear))].sort((a, b) => b - a);
        const year = Number.isInteger(yearParam) && yearParam > 2000 ? yearParam : (years[0] ?? new Date().getFullYear());

        const [owned, participating, tickets, donations] = await Promise.all([
            prisma.registration.findMany({ where: { accountId, eventYear: year }, omit: OLD_RIDER_COLUMNS, include: { bikeHire: true, registrationGroup: true }, orderBy: [{ createdAt: 'asc' }, { position: { sort: 'asc', nulls: 'last' } }] }),
            prisma.registration.findMany({ where: { participantAccountId: accountId, eventYear: year, NOT: { accountId } }, omit: OLD_RIDER_COLUMNS, include: { bikeHire: true, registrationGroup: true }, orderBy: { createdAt: 'asc' } }),
            prisma.raffleTicket.findMany({ where: { accountId, eventYear: year }, orderBy: { createdAt: 'asc' } }),
            prisma.donation.findMany({ where: { accountId, eventYear: year }, orderBy: { createdAt: 'asc' } }),
        ]);

        // Group the rows I own by entry (RegistrationGroup; family / team / individual).
        const groups = new Map<string, GroupedReg[]>();
        for (const r of owned) {
            const key = r.registrationGroupId || r.id;
            groups.set(key, [...(groups.get(key) ?? []), r]);
        }

        const registrations = [
            ...[...groups.values()].map((unordered) => {
                // Riders in entry order; the first (position 0) registered and pays.
                const rows = [...unordered].sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
                const primary = rows[0];
                const group = primary.registrationGroup;
                return {
                    groupId: group ? entryCodeOf(group, primary.id) : primary.id,
                    registrationGroupId: group?.id ?? null,
                    eventYear: primary.eventYear,
                    role: 'owner' as const,
                    type: group?.type ?? primary.type,
                    circuitId: group?.circuitId ?? primary.circuitId,
                    teamName: group?.teamName ?? null,
                    status: group?.status ?? primary.status,
                    payMode: group?.payMode ?? 'CAPTAIN',
                    splitStartedAt: group?.splitStartedAt ?? null,
                    // Payment is made against the primary row.
                    paymentRegistrationId: primary.id,
                    // What is charged: with the hire bike booked before paying.
                    totalAmount: group ? amountDue(group) : rows.reduce((sum, r) => sum + (r.amountKes ?? 0), 0),
                    createdAt: primary.createdAt,
                    riders: rows.map(riderView),
                };
            }),
            // Team members / riders registered by someone else: only their own entry.
            ...participating.map(r => ({
                groupId: r.registrationGroup ? entryCodeOf(r.registrationGroup, r.id) : r.id,
                registrationGroupId: r.registrationGroupId,
                eventYear: r.eventYear,
                role: 'participant' as const,
                type: r.registrationGroup?.type ?? r.type,
                circuitId: r.registrationGroup?.circuitId ?? r.circuitId,
                teamName: r.registrationGroup?.teamName ?? null,
                payMode: r.registrationGroup?.payMode ?? 'CAPTAIN',
                splitStartedAt: r.registrationGroup?.splitStartedAt ?? null,
                // A team paying rider by rider: this rider's own status.
                status: r.registrationGroup?.splitStartedAt ? r.status : r.registrationGroup?.status ?? r.status,
                paymentRegistrationId: null,
                totalAmount: null,
                createdAt: r.createdAt,
                riders: [riderView(r)],
            })),
        ];

        res.json({
            year,
            years: years.length ? years : [year],
            registrations,
            raffleTickets: tickets.map(t => ({ id: t.id, ticketNumber: t.ticketNumber, status: t.status, paymentFailed: t.paymentFailed, createdAt: t.createdAt })),
            donations: donations.map(d => ({ id: d.id, amount: d.amount, status: d.status, createdAt: d.createdAt })),
        });
    } catch (err) {
        next(err);
    }
});

// ─── Bike hire ────────────────────────────────────────────────────────────────

/**
 * POST /me/bike-hire { registrationId }
 * - Registration still unpaid: the bike is added to that registration's total
 *   and paid with it.
 * - Registration already paid: a separate bike-hire payment is needed
 *   (POST /me/bike-hire/:id/pay).
 */
meRouter.post('/bike-hire', async (req: UserRequest, res, next) => {
    try {
        const accountId = req.account!.id;
        const reg = await getRider(String(req.body?.registrationId || ''));
        const entry = reg?.registrationGroup;
        if (!reg || !entry || entry.accountId !== accountId) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Registration not found' } });
        }
        if (entry.status === 'CANCELLED' || reg.status === 'CANCELLED') {
            return res.status(400).json({ error: { code: 'CANCELLED', message: 'This registration is cancelled.' } });
        }
        if (reg.bikeHire) {
            return res.status(400).json({ error: { code: 'ALREADY_EXISTS', message: 'A bike is already booked for this registration.' } });
        }

        const split = !!entry.splitStartedAt;
        if (split && reg.status === 'UNPAID') {
            // The shares are fixed; a bike is booked on its own once the rider has paid.
            return res.status(409).json({ error: { code: 'PAY_SHARE_FIRST', message: 'Pay this rider\'s share first, then book the bike.' } });
        }
        const unpaid = entry.status === 'UNPAID' && !split;
        // The fee is the registration's event's bike hire price; its stock may be limited.
        const event = await eventForYear(reg.eventYear);
        if (await bikesLeft(event) === 0) return res.status(409).json({ error: BIKES_SOLD_OUT });
        const BIKE_HIRE_FEE = event.bikeHirePrice;
        const bikeHire = await prisma.bikeHire.create({
            data: { registrationId: reg.id, amount: BIKE_HIRE_FEE, status: 'PENDING', accountId, eventYear: reg.eventYear },
        });

        if (unpaid) {
            // Fold the fee into the entry's own payment. The rider's amount grows by the fee
            // (totalAmount is the old copy; the database splits a team's over its members).
            const pricing: Partial<PricingResult> = { ...((entry.pricing as Partial<PricingResult> | null) ?? {}) };
            pricing.totalAmount = amountDue(entry) + BIKE_HIRE_FEE;
            pricing.lineItems = [...(pricing.lineItems ?? []), { label: 'Bike Hire', amount: BIKE_HIRE_FEE }];
            await prisma.registrationGroup.update({ where: { id: entry.id }, data: { pricing: pricing as Prisma.InputJsonValue } });
            await prisma.registration.update({ where: { id: reg.id }, data: { totalAmount: reg.totalAmount + BIKE_HIRE_FEE } });
            await syncRiderModel([reg.id]);
        }

        res.status(201).json({ bikeHire, payWithRegistration: unpaid });
    } catch (err) {
        next(err);
    }
});

/** POST /me/bike-hire/:id/pay { phoneNumber } — M-Pesa prompt for a bike added after paying. */
meRouter.post('/bike-hire/:id/pay', async (req: UserRequest, res, next) => {
    try {
        const { phoneNumber } = req.body ?? {};
        if (!phoneNumber) return res.status(400).json({ error: { code: 'VALIDATION', message: 'phoneNumber is required' } });

        const bikeHire = await prisma.bikeHire.findUnique({ where: { id: req.params.id }, include: { registration: true } });
        if (!bikeHire || bikeHire.registration.accountId !== req.account!.id) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Bike hire not found' } });
        }
        if (bikeHire.status !== 'PENDING') {
            return res.status(400).json({ error: { code: 'ALREADY_PAID', message: 'This bike hire is already paid.' } });
        }
        if (bikeHire.registration.status === 'UNPAID') {
            return res.status(400).json({ error: { code: 'PAY_WITH_REGISTRATION', message: 'Pay for the registration; the bike is included.' } });
        }

        if (process.env.PAYMENT_MODE === 'simulate') {
            const simRef = `SIM-${Date.now()}`;
            await prisma.bikeHire.update({ where: { id: bikeHire.id }, data: { status: 'PAID', checkoutRequestId: simRef } });
            await prisma.payment.create({ data: { purpose: 'BIKE_HIRE', bikeHireId: bikeHire.id, registrationId: bikeHire.registrationId, checkoutRequestId: simRef, phone: phoneNumber, amount: bikeHire.amount, status: 'PAID', mpesaReceiptNumber: simRef } });
            return res.json({ success: true, transactionReference: simRef, message: 'Payment simulated successfully.' });
        }

        const target = { purpose: 'BIKE_HIRE' as const, bikeHireId: bikeHire.id, registrationId: bikeHire.registrationId };
        const attempt = await beginAttempt(target, bikeHire.amount, phoneNumber);
        if (attempt.state === 'busy') {
            return res.status(409).json({ error: { code: 'PAYMENT_IN_PROGRESS', message: 'An M-Pesa prompt was just sent. Complete it on your phone, or wait a minute and try again.', details: { retryAfterSeconds: attempt.retryAfterSeconds } } });
        }
        if (attempt.state === 'paid') {
            return res.status(400).json({ error: { code: 'ALREADY_PAID', message: 'This bike hire is already paid.' } });
        }
        const result = await paymentGateway.initiateStkPush({ registrationId: bikeHire.registrationId, amount: bikeHire.amount, phoneNumber }).catch(async (err) => {
            await attemptRefused(attempt.paymentId, (err as Error).message || 'Payment initiation failed');
            throw err;
        });
        if (!result.success || !result.transactionReference) {
            await attemptRefused(attempt.paymentId, result.message || 'STK push rejected');
            return res.status(502).json({ error: { code: 'PAYMENT_FAILED', message: result.message || 'Failed to trigger M-Pesa prompt.' } });
        }
        await attemptSent(attempt.paymentId, result.transactionReference);
        await prisma.bikeHire.update({ where: { id: bikeHire.id }, data: { checkoutRequestId: result.transactionReference } });
        res.json({ success: true, transactionReference: result.transactionReference, message: result.message });
    } catch (err) {
        next(err);
    }
});

/** GET /me/bike-hire/:id — status polling for the bike-hire payment. */
meRouter.get('/bike-hire/:id', async (req: UserRequest, res, next) => {
    try {
        const bikeHire = await prisma.bikeHire.findUnique({ where: { id: req.params.id }, include: { registration: { select: { accountId: true } } } });
        if (!bikeHire || bikeHire.registration.accountId !== req.account!.id) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Bike hire not found' } });
        }
        res.json({ bikeHire: { id: bikeHire.id, status: bikeHire.status, amount: bikeHire.amount } });
    } catch (err) {
        next(err);
    }
});

// ─── Profile editing ──────────────────────────────────────────────────────────
//
// Riders may edit their own details except the ID/passport number, which only
// an admin can change (PATCH /admin/registrations/:id/id-number). Every change
// writes an audit row. Email and phone change through /auth/contact/*.

const ID_LOCKED_MESSAGE = 'Your ID or passport number can only be changed by the organisers. Contact support.';

function validationError(res: Response, err: z.ZodError) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: err.issues[0]?.message ?? 'Invalid details', details: err.flatten() } });
}

/** Field-by-field before/after for the fields that actually change. */
function changes(before: Record<string, unknown>, after: Record<string, unknown>) {
    const out: Record<string, { from: unknown; to: unknown }> = {};
    for (const [k, v] of Object.entries(after)) {
        if (v !== undefined && (before[k] ?? null) !== (v ?? null)) out[k] = { from: before[k] ?? null, to: v ?? null };
    }
    return out;
}

const accountSchema = z.object({
    firstName: z.string().trim().min(1, 'First name is required').max(100).optional(),
    lastName: z.string().trim().max(100).optional(),
});

/** PATCH /me/account { firstName?, lastName? } — email and phone change via /auth/contact/*. */
meRouter.patch('/account', async (req: UserRequest, res, next) => {
    try {
        const body = accountSchema.safeParse(req.body ?? {});
        if (!body.success) return validationError(res, body.error);
        const before = await prisma.account.findUniqueOrThrow({ where: { id: req.account!.id } });
        const diff = changes(before, body.data);
        if (Object.keys(diff).length === 0) return res.json({ account: publicAccount(before) });

        const account = await prisma.account.update({ where: { id: before.id }, data: body.data });
        await writeAccountAudit({ account: before, action: 'account:update-account', entityId: account.id, ip: req.ip ?? null, details: diff });
        res.json({ account: publicAccount(account) });
    } catch (err) {
        next(err);
    }
});

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const kenyanPhone = /^(?:254|\+254|0)?(7|1)\d{8}$/;

/** What a rider may change about themselves. idNumber is refused (see ID_LOCKED_MESSAGE). */
export const riderUpdateSchema = z.object({
    idNumber: z.never({ message: ID_LOCKED_MESSAGE }).optional(),
    dob: z.string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
        .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date')
        .refine((v) => new Date(v) <= new Date(), 'Date of birth cannot be in the future')
        .refine((v) => new Date(v).getFullYear() >= 1900, 'Invalid date')
        .optional(),
    gender: z.enum(['male', 'female']).optional(),
    tshirtSize: z.string().trim().min(1).max(10).optional(),
    emergencyContactName: optionalText(120),
    emergencyPhone: z.string().transform((v) => v.replace(/\s+/g, ''))
        .refine((v) => v === '' || kenyanPhone.test(v), 'Invalid Kenyan phone number (e.g., 0712345678)')
        .nullable().optional(),
    isMilitary: z.boolean().optional(),
    rank: optionalText(100),
    service: optionalText(100),
    serviceNumber: optionalText(100),
    unit: optionalText(100),
});

/**
 * PATCH /me/riders/:id — a registration row the account owns or rides on.
 * Until RiderProfile exists, a "rider" is a Registration row.
 * - Paid entries keep their bib and category, whatever the new DOB.
 * - Unpaid individual entries are re-quoted: category and price follow the DOB.
 *   (Team and family prices don't depend on DOB.)
 */
meRouter.patch('/riders/:id', async (req: UserRequest, res, next) => {
    try {
        if (req.body && typeof req.body === 'object' && 'idNumber' in req.body) {
            return res.status(400).json({ error: { code: 'ID_NUMBER_LOCKED', message: ID_LOCKED_MESSAGE } });
        }
        const body = riderUpdateSchema.safeParse(req.body ?? {});
        if (!body.success) return validationError(res, body.error);
        const { idNumber: _locked, ...data } = body.data;

        const accountId = req.account!.id;
        const reg = await getRider(req.params.id);
        if (!reg || (reg.accountId !== accountId && reg.participantAccountId !== accountId)) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Rider not found' } });
        }
        const entry = reg.registrationGroup;
        if (reg.status === 'CANCELLED') {
            return res.status(400).json({ error: { code: 'CANCELLED', message: 'This registration is cancelled.' } });
        }

        const diff = changes(reg, data);
        if (Object.keys(diff).length === 0) return res.json({ rider: riderView(reg), requoted: false, totalAmount: reg.amountKes ?? 0 });

        const update: Record<string, unknown> = {};
        for (const k of Object.keys(diff)) update[k] = (data as Record<string, unknown>)[k];
        let requoted: { from: unknown; to: unknown } | null = null;

        const entryUpdate: Prisma.RegistrationGroupUpdateInput = {};
        // A saved draft is re-priced the way every draft change is (refreshDraft): the military,
        // family and team rules apply, and it waits while a prompt is out.
        const draft = entry?.draftKey && entry.status === 'UNPAID' ? entry : null;
        if (draft) {
            if ('dob' in update) update.dobDate = parseDob(update.dob as string);
            try {
                await withDraftById(draft.id, await eventForYear(draft.eventYear), tx =>
                    tx.registration.update({ where: { id: reg.id }, data: update as Prisma.RegistrationUncheckedUpdateInput }));
            } catch (err) {
                if (err instanceof DraftError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
                throw err;
            }
            await syncRiderModel([reg.id]);
            const after = await prisma.registrationGroup.findUniqueOrThrow({ where: { id: draft.id } });
            const updated = await prisma.registration.findUniqueOrThrow({ where: { id: reg.id }, omit: OLD_RIDER_COLUMNS, include: { bikeHire: true } });
            const changed = amountDue(after) !== amountDue(draft);
            await writeAccountAudit({
                account: req.account!, action: 'account:update-rider', entityId: reg.id, ip: req.ip ?? null,
                details: { changes: diff, status: reg.status, ...(changed ? { requoted: { from: amountDue(draft), to: amountDue(after) } } : {}) },
            });
            return res.json({ rider: riderView(updated), requoted: changed, totalAmount: updated.amountKes ?? 0 });
        }
        if (entry?.type === 'individual' && 'dob' in diff && !PAID_STATUSES.includes(entry.status)) {
            const after = { ...reg, ...update } as typeof reg;
            const riderDetails = {
                firstName: after.firstName, dob: after.dob ?? '', isMilitary: after.isMilitary,
                service: after.service ?? undefined, rank: after.rank ?? undefined, serviceNumber: after.serviceNumber ?? undefined,
            };
            const quote = await buildQuote({ event: await eventForYear(entry.eventYear), circuitId: entry.circuitId, type: 'individual', payload: { riderDetails } });
            const pricing = quote.pricing;
            // A bike booked with the entry (or added later) is part of this payment.
            if (reg.bikeHire) {
                pricing.lineItems.push({ label: 'Bike Hire', amount: reg.bikeHire.amount });
                pricing.totalAmount += reg.bikeHire.amount;
            }
            const category = quote.classifications[0]?.category ?? reg.category;
            update.category = category;
            update.totalAmount = pricing.totalAmount;
            entryUpdate.pricing = pricing as unknown as Prisma.InputJsonValue;
            entryUpdate.classifications = quote.classifications as unknown as Prisma.InputJsonValue;
            requoted = {
                from: { category: reg.category, totalAmount: amountDue(entry) },
                to: { category, totalAmount: pricing.totalAmount },
            };
        }
        // bibNumber and (for paid entries) category are never written here.

        if ('dob' in update) update.dobDate = parseDob(update.dob as string);
        const updated = await prisma.registration.update({ where: { id: reg.id }, data: update as Prisma.RegistrationUncheckedUpdateInput, omit: OLD_RIDER_COLUMNS, include: { bikeHire: true } });
        if (requoted && entry) {
            await prisma.registrationGroup.update({ where: { id: entry.id }, data: entryUpdate });
            await syncRiderModel([reg.id]);
        }
        await writeAccountAudit({
            account: req.account!,
            action: 'account:update-rider',
            entityId: reg.id,
            ip: req.ip ?? null,
            details: { changes: diff, status: reg.status, ...(requoted ? { requoted } : {}) },
        });
        res.json({ rider: riderView(updated), requoted: !!requoted, totalAmount: requoted ? Number(update.totalAmount) : (reg.amountKes ?? 0) });
    } catch (err) {
        next(err);
    }
});
