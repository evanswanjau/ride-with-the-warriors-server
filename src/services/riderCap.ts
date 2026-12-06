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

export class RiderCapReachedError extends Error {
    status = 409;
    code = 'RIDER_CAP_REACHED';
    constructor(public cap: number, held = false) {
        super(held
            ? 'All the places left are being paid for right now. If a payment does not go through, a place frees up: try again in a few minutes.'
            : `This event is full: all ${cap} places are taken.`);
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

/** Riders of other unpaid entries whose payment prompt holds their places now. */
function heldRiders(tx: Tx, eventYear: number, exceptEntryId: string, now: Date): Promise<number> {
    return tx.registration.count({
        where: {
            eventYear, status: 'UNPAID',
            registrationGroup: { id: { not: exceptEntryId }, status: 'UNPAID', placeHeldUntil: { gt: now } },
        },
    });
}

/**
 * Under the bib lock: refuses when the entry's riders do not fit next to the paid riders and the
 * places other entries' prompts hold.
 */
export async function assertRoomWithHolds(
    tx: Tx, event: { year: number; riderCap: number | null }, entryId: string, riders: number, now = new Date(),
): Promise<void> {
    if (event.riderCap === null) return;
    await assertRoom(tx, event, riders);
    const held = await heldRiders(tx, event.year, entryId, now);
    if (await paidRiders(tx, event.year) + held + riders > event.riderCap) throw new RiderCapReachedError(event.riderCap, true);
}

/** Before a payment prompt: assertRoomWithHolds, then holds the places for this entry. */
export async function holdPlaces(
    tx: Tx, event: { year: number; riderCap: number | null }, entryId: string, riders: number, now = new Date(),
): Promise<void> {
    if (event.riderCap === null) return;
    await assertRoomWithHolds(tx, event, entryId, riders, now);
    await tx.registrationGroup.update({ where: { id: entryId }, data: { placeHeldUntil: new Date(now.getTime() + PLACE_HOLD_MS) } });
}

/** The prompt failed or was refused: the places go back at once. */
export async function releasePlaces(entryId: string): Promise<void> {
    await prisma.registrationGroup.updateMany({ where: { id: entryId, placeHeldUntil: { not: null } }, data: { placeHeldUntil: null } });
}
