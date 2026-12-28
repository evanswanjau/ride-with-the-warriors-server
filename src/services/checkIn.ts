/**
 * Race-day check-in: find a rider by name, phone, bib or team (or the code on their bib or phone),
 * and mark the bib, T-shirt and hire bike
 * as handed out, with who and when. An item is given once: the second desk is told who gave it.
 * A mark can be undone (a mistake at the desk).
 *
 * Handing out the hire bike also moves the bike hire to COLLECTED (and back to PAID on undo), so
 * the Bike hires page agrees with the desk.
 */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { PAID_STATUSES } from './registrations/entries.js';

export type CheckInItem = 'bib' | 'tshirt' | 'bike';
export const CHECK_IN_ITEMS: readonly CheckInItem[] = ['bib', 'tshirt', 'bike'];
const SEARCH_LIMIT = 20;

export class CheckInError extends Error {
    constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
        super(message);
    }
}

const FIELDS: Record<CheckInItem, { at: 'bibGivenAt' | 'tshirtGivenAt' | 'bikeGivenAt'; by: 'bibGivenBy' | 'tshirtGivenBy' | 'bikeGivenBy' }> = {
    bib: { at: 'bibGivenAt', by: 'bibGivenBy' },
    tshirt: { at: 'tshirtGivenAt', by: 'tshirtGivenBy' },
    bike: { at: 'bikeGivenAt', by: 'bikeGivenBy' },
};

const riderSelect = {
    id: true, registrationGroupId: true, eventYear: true, bibNumber: true, firstName: true, lastName: true, phoneNumber: true, circuitId: true, category: true,
    teamName: true, tshirtSize: true, status: true, idNumber: true,
    bikeHire: { select: { status: true, bikeType: true } },
} as const;

/**
 * What the desk types: a bib ("1024"), a phone ("0712 345 678", "+254712345678") or a name
 * ("jane", "jane wanjiru"), a team ("falcons", or "7001" for 7001-1, 7001-2, ...), or what the
 * scanner reads from the code in the rider's account ("RWTW:2027:7001-3:<id>"). Paid and complimentary riders of the year only.
 */
export function searchWhere(query: string, eventYear: number): Prisma.RegistrationWhereInput | null {
    const q = query.trim();
    if (q.length < 2) return null;
    const paid = { eventYear, status: { in: PAID_STATUSES } };
    const code = q.match(/^RWTW:\d{4}:[^:]*:(.+)$/i);
    if (code) return { ...paid, id: code[1] };
    const or: Prisma.RegistrationWhereInput[] = [
        { bibNumber: { equals: q, mode: 'insensitive' } },
        { bibNumber: { startsWith: `${q}-`, mode: 'insensitive' } },
        { teamName: { contains: q, mode: 'insensitive' } },
        { registrationGroup: { teamName: { contains: q, mode: 'insensitive' } } },
    ];
    const digits = q.replace(/\D/g, '');
    // Phones are stored as 07…, 2547… or +2547…: the last nine digits are the same in all of them.
    if (digits.length >= 6 && digits.length === q.replace(/[\s+()-]/g, '').length) {
        or.push({ phoneNumber: { contains: digits.slice(-9) } });
    }
    const words = q.split(/\s+/).filter(w => w.length > 0 && !/^\d+$/.test(w));
    if (words.length) {
        or.push({ AND: words.map(w => ({ OR: [{ firstName: { contains: w, mode: 'insensitive' as const } }, { lastName: { contains: w, mode: 'insensitive' as const } }] })) });
    }
    return { ...paid, OR: or };
}

/** What each desk needs to see: the kits' desk checks who it is, the bikes' desk only sees the bike. */
export interface DeskSees { kits: boolean; bikes: boolean; phone: boolean }

/** The first SEARCH_LIMIT riders that match, and how many match in all. */
export async function searchRiders(query: string, eventYear: number, sees: DeskSees) {
    const where = searchWhere(query, eventYear);
    if (!where) return { riders: [], total: 0 };
    const [riders, total] = await Promise.all([
        prisma.registration.findMany({ where, select: riderSelect, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }], take: SEARCH_LIMIT }),
        prisma.registration.count({ where }),
    ]);
    const marks = await prisma.riderCheckIn.findMany({ where: { registrationId: { in: riders.map(r => r.id) } } });
    const byRider = new Map(marks.map(m => [m.registrationId, m]));
    return { riders: riders.map(({ registrationGroupId, idNumber, tshirtSize, phoneNumber, bikeHire, ...r }) => ({
        ...r,
        ...(sees.kits ? { idNumber, tshirtSize } : {}),
        ...(sees.phone ? { phoneNumber } : {}),
        ...(sees.bikes ? { bikeHire } : {}),
        entryId: registrationGroupId, checkIn: byRider.get(r.id) ?? null,
    })), total };
}

/** Marks one item as handed out (given = true) or takes the mark back. Returns the rider's marks. */
export async function markItem(registrationId: string, item: CheckInItem, given: boolean, by: string, now = new Date()) {
    const rider = await prisma.registration.findUnique({ where: { id: registrationId }, select: { id: true, eventYear: true, status: true, bikeHire: { select: { id: true, status: true } } } });
    if (!rider) throw new CheckInError(404, 'NOT_FOUND', 'Rider not found');
    if (!PAID_STATUSES.includes(rider.status)) throw new CheckInError(409, 'NOT_PAID', 'This rider has not paid, so nothing can be handed out.');
    if (item === 'bike' && (!rider.bikeHire || !['PAID', 'COLLECTED'].includes(rider.bikeHire.status))) {
        throw new CheckInError(409, 'NO_BIKE_HIRE', 'This rider has no paid bike hire.');
    }

    const { at, by: byField } = FIELDS[item];
    return prisma.$transaction(async (tx) => {
        await tx.riderCheckIn.createMany({ data: { registrationId, eventYear: rider.eventYear }, skipDuplicates: true });
        // Only an item nobody has given: two desks at once cannot both hand it out.
        const { count } = await tx.riderCheckIn.updateMany({
            where: { registrationId, ...(given ? { [at]: null } : {}) },
            data: given ? { [at]: now, [byField]: by } : { [at]: null, [byField]: null },
        });
        const marks = await tx.riderCheckIn.findUniqueOrThrow({ where: { registrationId } });
        if (count === 0) throw await alreadyGiven(marks[at], marks[byField]);
        if (item === 'bike') {
            await tx.bikeHire.update({ where: { id: rider.bikeHire!.id }, data: { status: given ? 'COLLECTED' : 'PAID' } });
        }
        return marks;
    });
}

async function alreadyGiven(at: Date | null, by: string | null) {
    const admin = by ? await prisma.admin.findUnique({ where: { email: by }, select: { name: true } }) : null;
    const time = at?.toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi', hour: 'numeric', minute: '2-digit' });
    return new CheckInError(409, 'ALREADY_GIVEN', `Already given at ${time} by ${admin?.name || by}.`, { at, by });
}

/** Everyone of an entry who has a place, to name them before the whole team gets an item. */
export async function entryAtDesk(entryId: string) {
    const riders = await prisma.registration.findMany({
        where: { registrationGroupId: entryId, status: { in: PAID_STATUSES } },
        select: { id: true, firstName: true, lastName: true, bibNumber: true, tshirtSize: true }, orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { bibNumber: 'asc' }, { id: 'asc' }],
    });
    const marks = new Map((await prisma.riderCheckIn.findMany({ where: { registrationId: { in: riders.map(r => r.id) } } })).map(m => [m.registrationId, m]));
    return riders.map(r => ({ ...r, checkIn: marks.get(r.id) ?? null }));
}

/** Gives one item to every paid rider of an entry who does not have it yet (a team at the desk). */
export async function markEntry(entryId: string, item: 'bib' | 'tshirt', by: string, now = new Date()) {
    const riders = await prisma.registration.findMany({ where: { registrationGroupId: entryId, status: { in: PAID_STATUSES } }, select: { id: true, eventYear: true } });
    if (riders.length === 0) throw new CheckInError(404, 'NOT_FOUND', 'This entry has no paid riders.');
    const { at, by: byField } = FIELDS[item];
    const { count } = await prisma.$transaction(async (tx) => {
        await tx.riderCheckIn.createMany({ data: riders.map(r => ({ registrationId: r.id, eventYear: r.eventYear })), skipDuplicates: true });
        return tx.riderCheckIn.updateMany({ where: { registrationId: { in: riders.map(r => r.id) }, [at]: null }, data: { [at]: now, [byField]: by } });
    });
    return { given: count, already: riders.length - count, checkIns: await prisma.riderCheckIn.findMany({ where: { registrationId: { in: riders.map(r => r.id) } } }) };
}
