/**
 * The rider cap of an event (Event.riderCap; null = no limit). Paid riders count: PAID,
 * CONFIRMED and COMPLEMENTARY rows that are not cancelled. Counted under the bib lock of the
 * year (services/numbering.ts), so two registrations at the same moment cannot both take the
 * last place.
 *
 * - A new unpaid entry is refused once the paid riders reach the cap.
 * - A payment prompt (or an entry that is free) is refused when its riders do not fit.
 * - While a prompt is out, its riders hold their places for PLACE_HOLD_MS (holdPlaces), so 200
 *   people paying at the same moment cannot take more places than the cap: the others are
 *   refused before any money is asked for. The hold lasts as long as the payment attempt counts
 *   as PENDING, so a late answer still has its place. A failed prompt gives the places back at once.
 * - A free entry (confirmed, or created paid) must fit next to the held places too.
 * - A payment that succeeds anyway (money was taken) is still settled; it is logged.
 */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { lockBibs } from './numbering.js';

type Tx = Prisma.TransactionClient;

export const PAID_RIDER_STATUSES = ['PAID', 'CONFIRMED', 'COMPLEMENTARY'] as const;

/**
 * As long as a payment attempt counts as PENDING (EXPIRE_AFTER_MS in services/payments.ts; a
 * test keeps the two equal), so a late success never finds its place taken.
 */
export const PLACE_HOLD_MS = 30 * 60_000;

/** The event is full: paid riders take every place. */
export class RiderCapReachedError extends Error {
    status = 409;
    code = 'RIDER_CAP_REACHED';
    constructor(public cap: number) {
        super(`This event is full: all ${cap} places are taken.`);
    }
}

/**
 * Not full, but the places left are held by other riders' open M-Pesa prompts. Answered as
 * 409 { error: { code: 'PLACES_HELD', message, details: { retryAfterSeconds } } }, where
 * retryAfterSeconds is the time until the earliest of those holds ends.
 */
export class PlacesHeldError extends Error {
    status = 409;
    code = 'PLACES_HELD';
    constructor(public retryAfterSeconds: number) {
        super('All the places left are being paid for right now. If a payment does not go through, a place frees up: try again in a few minutes.');
    }
    get details() {
        return { retryAfterSeconds: this.retryAfterSeconds };
    }
}

export function paidRiders(client: Pick<Tx, 'registration'>, eventYear: number): Promise<number> {
    return client.registration.count({ where: { eventYear, status: { in: [...PAID_RIDER_STATUSES] } } });
}

/** Places left; null when the event has no cap. */
export async function ridersLeft(event: { year: number; riderCap: number | null }, client: Pick<Tx, 'registration'> = prisma): Promise<number | null> {
    if (event.riderCap === null) return null;
    return Math.max(0, event.riderCap - await paidRiders(client, event.year));
}

/**
 * Inside a transaction: takes the year's bib lock and throws RiderCapReachedError when
 * `riders` more paid riders would not fit (riders = 0: refuses only a full event).
 */
export async function assertRoom(tx: Tx, event: { year: number; riderCap: number | null }, riders: number): Promise<void> {
    if (event.riderCap === null) return;
    await lockBibs(tx, event.year);
    const paid = await paidRiders(tx, event.year);
    if (paid >= event.riderCap || paid + riders > event.riderCap) throw new RiderCapReachedError(event.riderCap);
}

const heldEntries = (eventYear: number, exceptEntryId: string, now: Date) =>
    ({ eventYear, id: { not: exceptEntryId }, status: 'UNPAID' as const, placeHeldUntil: { gt: now } });

/** Team split payment: riders whose own prompt holds their place (Registration.placeHeldUntil). */
const heldOwnPlaces = (eventYear: number, exceptRiderId: string, now: Date) =>
    ({ eventYear, id: { not: exceptRiderId }, status: 'UNPAID' as const, placeHeldUntil: { gt: now } });

type Except = { entryId: string; riderId?: string };

/** Riders whose places a payment prompt holds now: their entry's, or their own (split payment). */
function heldRiders(tx: Tx, eventYear: number, except: Except, now: Date): Promise<number> {
    return tx.registration.count({
        where: {
            eventYear, status: 'UNPAID',
            OR: [
                { registrationGroup: heldEntries(eventYear, except.entryId, now) },
                heldOwnPlaces(eventYear, except.riderId ?? '', now),
            ],
        },
    });
}

/** Seconds until the earliest of those holds ends (at least 1). */
async function secondsUntilAHoldEnds(tx: Tx, eventYear: number, except: Except, now: Date): Promise<number> {
    const [entries, riders] = await Promise.all([
        tx.registrationGroup.aggregate({ where: heldEntries(eventYear, except.entryId, now), _min: { placeHeldUntil: true } }),
        tx.registration.aggregate({ where: heldOwnPlaces(eventYear, except.riderId ?? '', now), _min: { placeHeldUntil: true } }),
    ]);
    const ends = [entries._min.placeHeldUntil, riders._min.placeHeldUntil].filter((d): d is Date => !!d).map(d => d.getTime());
    return Math.max(1, Math.ceil(((ends.length ? Math.min(...ends) : now.getTime()) - now.getTime()) / 1000));
}

/**
 * Under the bib lock: refuses when the entry's riders do not fit next to the paid riders
 * (RiderCapReachedError) or only next to the places other prompts hold (PlacesHeldError).
 * `exceptRiderId`: a split-payment rider's own hold does not count against them.
 */
export async function assertRoomWithHolds(
    tx: Tx, event: { year: number; riderCap: number | null }, entryId: string, riders: number, now = new Date(), exceptRiderId?: string,
): Promise<void> {
    if (event.riderCap === null) return;
    await assertRoom(tx, event, riders);
    const except = { entryId, riderId: exceptRiderId };
    const held = await heldRiders(tx, event.year, except, now);
    if (await paidRiders(tx, event.year) + held + riders > event.riderCap) {
        throw new PlacesHeldError(await secondsUntilAHoldEnds(tx, event.year, except, now));
    }
}

/** Before a payment prompt: assertRoomWithHolds, then holds the places for this entry. */
export async function holdPlaces(
    tx: Tx, event: { year: number; riderCap: number | null }, entryId: string, riders: number, now = new Date(),
): Promise<void> {
    if (event.riderCap === null) return;
    await assertRoomWithHolds(tx, event, entryId, riders, now);
    await tx.registrationGroup.update({ where: { id: entryId }, data: { placeHeldUntil: new Date(now.getTime() + PLACE_HOLD_MS) } });
}

/** Team split payment: before one rider's prompt, holds that rider's place only. */
export async function holdRiderPlace(
    tx: Tx, event: { year: number; riderCap: number | null }, riderId: string, now = new Date(),
): Promise<void> {
    if (event.riderCap === null) return;
    await assertRoomWithHolds(tx, event, '', 1, now, riderId);
    await tx.registration.update({ where: { id: riderId }, data: { placeHeldUntil: new Date(now.getTime() + PLACE_HOLD_MS) } });
}

/** A split-payment rider's prompt failed or was refused: their place goes back at once. */
export async function releaseRiderPlace(riderId: string): Promise<void> {
    await prisma.registration.updateMany({ where: { id: riderId, placeHeldUntil: { not: null } }, data: { placeHeldUntil: null } });
}

/** The prompt failed or was refused: the places go back at once. */
export async function releasePlaces(entryId: string): Promise<void> {
    await prisma.registrationGroup.updateMany({ where: { id: entryId, placeHeldUntil: { not: null } }, data: { placeHeldUntil: null } });
}
