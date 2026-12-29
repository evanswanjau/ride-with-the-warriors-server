/**
 * Admin: yearly events (see services/events.ts).
 *
 *   GET    /api/v1/admin/events                         every event, newest first
 *   POST   /api/v1/admin/events                         create a year (copies the previous year's pricing and circuits)
 *   GET    /api/v1/admin/events/:year/readiness         what must be in place before registration opens
 *   PATCH  /api/v1/admin/events/:year                   edit name, date, prices, rider cap, open/close times
 *   POST   /api/v1/admin/events/:year/:what/open        what = registration | raffle | feedback; opens it now
 *   POST   /api/v1/admin/events/:year/:what/close       closes it now
 *
 * Changes need the Events and pricing area (middleware/adminAccess.ts).
 * Only the current event (services/events.ts pickCurrent) can open registration or the raffle: new entries always go to it.
 * Feedback can be opened for any year (it follows a ride that is over).
 * Opening registration keeps a closing time that is still ahead. While the opening message has not
 * gone, it also starts a new opening time, so that message waits its 15 minutes (services/announcements.ts).
 * Every change is written to the admin audit log by auditAdminChanges.
 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../storage/prisma.js';
import { can } from '../../services/adminAreas.js';
import { requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { zodToApiError } from '../../validation/zodError.js';
import { currentEvent, pickCurrent, publicEvent, raffleOpen, registrationOpen, type EventRow } from '../../services/events.js';
import { readiness } from '../../services/readiness.js';
import { clearPricingCache } from '../../services/pricing.js';
import { copyCircuits } from '../../services/circuits.js';

export const adminEventsRouter = Router();
adminEventsRouter.use(requireAdmin);

const yearSchema = z.coerce.number().int().min(2020).max(2100);
const money = z.number().int().min(0).max(1_000_000);
const optionalDate = z.coerce.date().nullable().optional();
// "2027-07-04": the ride day.
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional();

const editableFields = {
    name: z.string().trim().min(1).max(120).optional(),
    date: day,
    location: z.string().trim().max(200).nullable().optional(),
    rafflePrice: money.optional(),
    bikeHirePrice: money.optional(),
    bikeStock: z.number().int().min(0).max(100_000).nullable().optional(),
    riderCap: z.number().int().min(1).max(100_000).nullable().optional(),
    remindersOn: z.boolean().optional(),
    feedbackOpensAt: optionalDate,
    feedbackClosesAt: optionalDate,
    registrationOpensAt: optionalDate,
    registrationClosesAt: optionalDate,
    raffleOpensAt: optionalDate,
    raffleClosesAt: optionalDate,
};

const createSchema = z.object({
    year: yearSchema,
    ...editableFields,
    // Pricing categories (prices and bib ranges) and circuits to start from; the newest earlier year by default.
    copyPricingFrom: yearSchema.optional(),
}).strict();

// The switch for the announcements is not in createSchema: a new event never starts switched on.
const updateSchema = z.object({ ...editableFields, announcementsOn: z.boolean().optional() }).strict();

function adminView(event: EventRow, pricingCategories: number, current: boolean) {
    return {
        ...publicEvent(event), current, pricingCategories,
        remindersOn: event.remindersOn,
        announcementsOn: event.announcementsOn,
        feedbackOpensAt: event.feedbackOpensAt, feedbackClosesAt: event.feedbackClosesAt,
        createdAt: event.createdAt, updatedAt: event.updatedAt,
    };
}

function toData(input: z.infer<typeof updateSchema>) {
    const { date, ...rest } = input;
    return { ...rest, ...(date !== undefined ? { date: date ? new Date(`${date}T00:00:00Z`) : null } : {}) };
}

const DEFAULT_RIDER_CAP = 2000;

type Window = 'registration' | 'raffle' | 'feedback';
const WINDOW_KEYS = {
    registration: ['registrationOpensAt', 'registrationClosesAt'],
    raffle: ['raffleOpensAt', 'raffleClosesAt'],
    feedback: ['feedbackOpensAt', 'feedbackClosesAt'],
} as const satisfies Record<Window, readonly [string, string]>;

const NO_DATE = { error: { code: 'NO_DATE', message: 'Set the ride date first. Ages and categories are counted on it.' } };
const notFound = (res: Response, year: number) =>
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `There is no ${year} event.` } });

adminEventsRouter.get('/', async (req: AuthenticatedRequest, res, next) => {
    try {
        const [events, counts] = await Promise.all([
            prisma.event.findMany({ orderBy: { year: 'desc' } }),
            prisma.pricingCategory.groupBy({ by: ['eventYear'], _count: true }),
        ]);
        const countByYear = new Map(counts.map(c => [c.eventYear, c._count]));
        const current = pickCurrent(events);
        // The year menu is on every page; dates, prices and limits are for who sets them.
        if (!can(req.admin, 'events')) {
            const limit = can(req.admin, 'registrations');
            return res.json({ events: events.map(e => ({ year: e.year, name: e.name, date: publicEvent(e).date, current: e === current, ...(limit ? { riderCap: e.riderCap } : {}) })) });
        }
        res.json({ events: events.map(e => adminView(e, countByYear.get(e.year) ?? 0, e === current)) });
    } catch (err) {
        next(err);
    }
});

adminEventsRouter.post('/', async (req, res, next) => {
    try {
        const parsed = createSchema.safeParse(req.body ?? {});
        if (!parsed.success) return res.status(400).json(zodToApiError(parsed.error));
        const { year, copyPricingFrom, ...fields } = parsed.data;

        if (await prisma.event.findUnique({ where: { year } })) {
            return res.status(409).json({ error: { code: 'EXISTS', message: `The ${year} event already exists.` } });
        }
        const before = await prisma.event.findFirst({ where: copyPricingFrom ? { year: copyPricingFrom } : { year: { lt: year } }, orderBy: { year: 'desc' } });
        const source = copyPricingFrom ?? before?.year;
        // What the admin left out starts as the year before; the rider limit as decided for 2027.
        const start = { riderCap: DEFAULT_RIDER_CAP, ...(before ? { rafflePrice: before.rafflePrice, bikeHirePrice: before.bikeHirePrice } : {}) };

        const event = await prisma.$transaction(async (tx) => {
            const created = await tx.event.create({
                data: { year, name: fields.name ?? `Ride With The Warriors ${year}`, ...start, ...toData(fields) },
            });
            if (source !== undefined) {
                // Circuits first: their trigger links the copied prices to them.
                await copyCircuits(tx, source, year);
                const categories = await tx.pricingCategory.findMany({ where: { eventYear: source } });
                await tx.pricingCategory.createMany({
                    // The database trigger links each to the new year's circuit.
                    data: categories.map(({ id: _id, createdAt: _c, updatedAt: _u, eventCircuitId: _e, ...c }) => ({ ...c, eventYear: year })),
                    skipDuplicates: true,
                });
            }
            return created;
        });
        clearPricingCache();

        const pricingCategories = await prisma.pricingCategory.count({ where: { eventYear: year } });
        const current = (await currentEvent()).year === year;
        res.status(201).json({ event: adminView(event, pricingCategories, current), copiedPricingFrom: source ?? null });
    } catch (err) {
        next(err);
    }
});

adminEventsRouter.get('/:year/readiness', async (req, res, next) => {
    try {
        const year = yearSchema.safeParse(req.params.year);
        const event = year.success ? await prisma.event.findUnique({ where: { year: year.data } }) : null;
        if (!event) return notFound(res, Number(req.params.year));
        res.json(await readiness(event));
    } catch (err) {
        next(err);
    }
});

adminEventsRouter.patch('/:year', async (req, res, next) => {
    try {
        const year = yearSchema.safeParse(req.params.year);
        if (!year.success) return res.status(400).json(zodToApiError(year.error));
        const parsed = updateSchema.safeParse(req.body ?? {});
        if (!parsed.success) return res.status(400).json(zodToApiError(parsed.error));

        const was = await prisma.event.findUnique({ where: { year: year.data } });
        if (!was) return notFound(res, year.data);
        if (was.date && parsed.data.date === null && (registrationOpen(was) || raffleOpen(was))) return res.status(400).json(NO_DATE);
        const event = await prisma.event.update({ where: { year: year.data }, data: toData(parsed.data) });
        const pricingCategories = await prisma.pricingCategory.count({ where: { eventYear: year.data } });
        res.json({ event: adminView(event, pricingCategories, (await currentEvent()).year === year.data) });
    } catch (err) {
        next(err);
    }
});

adminEventsRouter.post('/:year/:what/:action', async (req, res, next) => {
    try {
        const year = yearSchema.safeParse(req.params.year);
        const what = req.params.what;
        const action = req.params.action;
        if (!year.success || !(what in WINDOW_KEYS) || (action !== 'open' && action !== 'close')) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
        }

        const event = await prisma.event.findUnique({ where: { year: year.data } });
        if (!event) return notFound(res, year.data);
        const current = await currentEvent();

        const [opensKey, closesKey] = WINDOW_KEYS[what as Window];
        const now = new Date();
        let data: Partial<Record<typeof opensKey | typeof closesKey, Date | null>>;

        if (action === 'open') {
            if (what !== 'feedback' && current.year !== event.year) {
                return res.status(400).json({ error: { code: 'NOT_CURRENT', message: `Only the current event (${current.year}) can be opened.` } });
            }
            if (what !== 'feedback' && !event.date) return res.status(400).json(NO_DATE);
            if (what === 'registration' && event.riderCap === null) {
                return res.status(400).json({ error: { code: 'NO_RIDER_CAP', message: 'Set the most riders you can take first. Without it, nothing stops payments when the ride is full.' } });
            }
            if (what === 'registration' && await prisma.pricingCategory.count({ where: { eventYear: event.year } }) === 0) {
                return res.status(400).json({ error: { code: 'NO_PRICING', message: `The ${event.year} event has no pricing categories yet.` } });
            }
            if (what === 'registration' && await prisma.eventCircuit.count({ where: { eventYear: event.year } }) === 0) {
                return res.status(400).json({ error: { code: 'NO_CIRCUITS', message: `The ${event.year} event has no circuits yet.` } });
            }
            const opensAt = event[opensKey];
            const closesAt = event[closesKey];
            // Its own dates only: REGISTRATION_OPEN forces it open on local and test runs.
            const startAgain = what === 'registration' && !event.openingSentAt && !registrationOpen(event, now, {});
            data = {
                [opensKey]: opensAt && opensAt <= now && !startAgain ? opensAt : now,
                [closesKey]: what === 'registration' && closesAt && closesAt > now ? closesAt : null,
            };
        } else {
            data = { [closesKey]: now };
        }

        const updated = await prisma.event.update({ where: { year: event.year }, data });
        const pricingCategories = await prisma.pricingCategory.count({ where: { eventYear: event.year } });
        res.json({ event: adminView(updated, pricingCategories, current.year === event.year) });
    } catch (err) {
        next(err);
    }
});
