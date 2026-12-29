/**
 * Events: one row per yearly ride (prisma model Event).
 *
 * The current event (pickCurrent: the first ride still to come, else the newest) takes new
 * registrations, raffle tickets and bike hires; they belong to it and use its prices and its PricingCategory rows. Registration (or the raffle)
 * is open when its opensAt has passed and its closesAt has not; admins open and close them
 * from /api/v1/admin/events.
 *
 * Local and test runs may still force them open with REGISTRATION_OPEN=true / RAFFLE_OPEN=true
 * (the Playwright stack relies on this). UAT and production ignore those flags.
 */
import type { Event, Prisma } from '../generated/client/index.js';
import { appEnv } from '../config.js';
import { prisma } from '../storage/prisma.js';

export type EventRow = Event;

/** Where registration (or the raffle) stands, as the public pages show it (docs/EVENT_LIFECYCLE_PLAN.md). */
export type LifecycleState = 'upcoming' | 'open' | 'closed' | 'finished';

/** Used only when the Event table is empty (a fresh database before migrations seed it). */
export const FALLBACK_EVENT: EventRow = {
    year: 2026,
    name: 'Ride With The Warriors 2026',
    date: new Date('2026-07-05T00:00:00Z'),
    location: 'Ulinzi Sports Complex, Langata',
    registrationOpensAt: null,
    registrationClosesAt: new Date('2026-07-05T00:00:00Z'),
    raffleOpensAt: null,
    raffleClosesAt: new Date('2026-07-05T00:00:00Z'),
    rafflePrice: 1000,
    bikeHirePrice: 1500,
    bikeStock: null,
    riderCap: null,
    remindersOn: true,
    announcementsOn: false,
    openingSentAt: null,
    fewPlacesSentAt: null,
    thanksSentAt: null,
    feedbackOpensAt: null,
    feedbackClosesAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
};

/** True when `opensAt` has passed and `closesAt` (if set) has not. */
export function windowOpen(opensAt: Date | null, closesAt: Date | null, now: Date = new Date()): boolean {
    if (!opensAt || opensAt.getTime() > now.getTime()) return false;
    return !closesAt || now.getTime() < closesAt.getTime();
}

function envForcesOpen(flag: 'REGISTRATION_OPEN' | 'RAFFLE_OPEN', env: NodeJS.ProcessEnv): boolean {
    const where = appEnv(env);
    return (where === 'local' || where === 'test') && env[flag] === 'true';
}

export function registrationOpen(event: EventRow, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): boolean {
    return envForcesOpen('REGISTRATION_OPEN', env) || (!rideDayOver(event.date, now) && windowOpen(event.registrationOpensAt, event.registrationClosesAt, now));
}

export function raffleOpen(event: EventRow, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): boolean {
    return envForcesOpen('RAFFLE_OPEN', env) || (!rideDayOver(event.date, now) && windowOpen(event.raffleOpensAt, event.raffleClosesAt, now));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** True once the ride day (a date, UTC midnight) is over. */
export function rideDayOver(date: Date | null, now: Date = new Date()): boolean {
    return !!date && now.getTime() >= date.getTime() + DAY_MS;
}

/** The ride is over: nothing new may be paid for this event. Local and test runs may force it open. */
export function eventOver(event: Pick<EventRow, 'date'>, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): boolean {
    return rideDayOver(event.date, now) && !envForcesOpen('REGISTRATION_OPEN', env);
}

/**
 * finished once the ride day is over; open inside the window (or when forced open locally);
 * closed after closesAt; upcoming before opensAt or without one.
 */
export function lifecycleState(
    open: boolean,
    closesAt: Date | null,
    rideDay: Date | null,
    now: Date = new Date(),
): LifecycleState {
    if (rideDayOver(rideDay, now)) return 'finished';
    if (open) return 'open';
    if (closesAt && closesAt.getTime() <= now.getTime()) return 'closed';
    return 'upcoming';
}

/** ?year=2026 as a number; undefined when absent or not a plausible year. */
export function yearParam(v: unknown): number | undefined {
    const n = Number(v);
    return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : undefined;
}

/**
 * The current event: the first one whose ride day is not over yet, else the newest. So making
 * next year's event early changes nothing until this year's ride is done. An event without a
 * date counts as still to come unless its year has passed.
 */
export function pickCurrent<T extends Pick<EventRow, 'year' | 'date'>>(events: T[], now: Date = new Date()): T | null {
    const byYear = [...events].sort((a, b) => a.year - b.year);
    const toCome = byYear.find(e => (e.date ? !rideDayOver(e.date, now) : e.year >= now.getUTCFullYear()));
    return toCome ?? byYear.at(-1) ?? null;
}

export async function currentEvent(now: Date = new Date()): Promise<EventRow> {
    return pickCurrent(await prisma.event.findMany(), now) ?? FALLBACK_EVENT;
}

/** The event for a year; the fallback values when that year has no row. */
export async function eventForYear(year: number): Promise<EventRow> {
    const event = await prisma.event.findUnique({ where: { year } });
    return event ?? { ...FALLBACK_EVENT, year, name: `Ride With The Warriors ${year}` };
}

/** A hire holds its bike once it is paid, or while an M-Pesa prompt that pays for it is out. */
const holdingBikes = (year: number, now: Date): Prisma.BikeHireWhereInput => {
    const prompt = { some: { status: 'PENDING', createdAt: { gt: new Date(now.getTime() - BIKE_HOLD_MS) } } };
    return {
        eventYear: year,
        registration: { status: { not: 'CANCELLED' } },
        OR: [
            { status: { in: ['PAID', 'COLLECTED', 'RETURNED'] } },
            { status: 'PENDING', OR: [{ payments: prompt }, { registration: { registrationGroup: { payments: prompt } } }] },
        ],
    };
};
/** As long as a payment attempt counts as PENDING (EXPIRE_AFTER_MS in services/payments.ts). */
export const BIKE_HOLD_MS = 30 * 60_000;

/** Bikes still free to hire for an event; null when it has no limit. An unpaid hire holds none. */
export async function bikesLeft(event: Pick<EventRow, 'year' | 'bikeStock'>, now: Date = new Date()): Promise<number | null> {
    if (event.bikeStock === null || event.bikeStock === undefined) return null;
    return Math.max(0, event.bikeStock - await prisma.bikeHire.count({ where: holdingBikes(event.year, now) }));
}

/**
 * Inside the transaction that saves a payment: are there bikes for the hires it pays for? Payments
 * for bikes of one event wait for each other here, so two riders cannot both take the last one.
 */
export async function holdBikes(tx: Prisma.TransactionClient, year: number, mine: Prisma.BikeHireWhereInput, now: Date = new Date()): Promise<boolean> {
    const event = await tx.event.findUnique({ where: { year }, select: { bikeStock: true } });
    if (event?.bikeStock == null) return true;
    const hires = await tx.bikeHire.findMany({ where: mine, select: { id: true } });
    if (hires.length === 0) return true;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BIKE_LOCK}::int, ${year}::int)`;
    const taken = await tx.bikeHire.count({ where: { AND: [holdingBikes(year, now), { id: { notIn: hires.map(h => h.id) } }] } });
    return taken + hires.length <= event.bikeStock;
}
const BIKE_LOCK = 270_002;

export const BIKES_SOLD_OUT = { code: 'BIKES_SOLD_OUT', message: 'All hire bikes for this event are booked.' } as const;

/** What the public site needs to know about an event. */
export function publicEvent(event: EventRow, now: Date = new Date()) {
    return {
        year: event.year,
        name: event.name,
        date: event.date ? event.date.toISOString().slice(0, 10) : null,
        location: event.location,
        registrationOpen: registrationOpen(event, now),
        registrationState: lifecycleState(registrationOpen(event, now), event.registrationClosesAt, event.date, now),
        registrationOpensAt: event.registrationOpensAt,
        registrationClosesAt: event.registrationClosesAt,
        raffleOpen: raffleOpen(event, now),
        raffleState: lifecycleState(raffleOpen(event, now), event.raffleClosesAt, event.date, now),
        raffleOpensAt: event.raffleOpensAt,
        raffleClosesAt: event.raffleClosesAt,
        rafflePrice: event.rafflePrice,
        bikeHirePrice: event.bikeHirePrice,
        bikeStock: event.bikeStock,
        riderCap: event.riderCap,
        feedbackOpen: windowOpen(event.feedbackOpensAt, event.feedbackClosesAt, now),
    };
}
