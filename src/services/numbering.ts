/**
 * Bib and raffle-ticket numbers are handed out only once something is paid
 * (or made complementary). Numbers come from the same ranges as before:
 *  - bibs: the PricingCategory.regRange for the rider's category
 *    (team members share a base: BASE-1..n)
 *  - raffle: AA001 → AZ999 → BA001 → BZ999
 * Both are scoped by event year: each year has its own PricingCategory rows, and
 * 2027 numbers start again from the bottom of each range. Bib ranges are compared
 * as numbers, never as strings.
 *
 * Every allocation runs in a transaction holding a Postgres advisory lock, so
 * two payment callbacks landing at the same moment can never get the same
 * number. Rows that already have a number are left alone, so repeated or late
 * callbacks are harmless.
 */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { linkLegacyRow } from './backfills/riderModel.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

// One lock per event year: numbering in one year never waits on another.
const bibLock = (year: number) => `rwtw:bib:${year}`;
const raffleLock = (year: number) => `rwtw:raffle:${year}`;

async function lock(tx: Tx, key: string) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text`;
}

/**
 * For a transaction that takes a numbering lock. In a burst of payments the transactions queue
 * on the lock one after another while each holds a connection, so Prisma's defaults (2 s to get
 * a connection, 5 s to finish) would fail callbacks that only had to wait their turn.
 */
export const LOCKED_TX = { maxWait: 20_000, timeout: 30_000 };

/** Holds the bib lock of an event year until the transaction ends (bibs and the rider cap). */
export const lockBibs = (tx: Tx, year: number) => lock(tx, bibLock(year));

// ─── Bibs ────────────────────────────────────────────────────────────────────

export type BibRange = { prefix: string; start: number; end: number };

/** "7001–7999" -> { prefix: '', start: 7001, end: 7999 }; "T101-T199" -> { prefix: 'T', ... }. Null when malformed. */
export function parseBibRange(regRange: string): BibRange | null {
    const parts = regRange.split(/[–-]/); // en-dash or hyphen
    if (parts.length !== 2) return null;
    const startStr = parts[0].trim();
    const endStr = parts[1].trim();
    const prefix = startStr.match(/^[A-Z]+/)?.[0] || '';
    if (prefix && !endStr.startsWith(prefix)) return null;
    const start = Number(startStr.slice(prefix.length));
    const end = Number(endStr.slice(prefix.length));
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    return { prefix, start, end };
}

/** The number a bib holds within a range: "7001-3" -> 7001, "T105" -> 105; NaN when it is not in that prefix. */
export function bibNumberValue(bib: string, prefix: string): number {
    if (prefix ? !bib.startsWith(prefix) : /^[A-Z]/.test(bib)) return NaN;
    const digits = bib.slice(prefix.length).match(/^\d+/)?.[0];
    return digits ? Number(digits) : NaN;
}

export function formatBib(n: number, prefix: string): string {
    return prefix ? `${prefix}${n}` : n.toString().padStart(4, '0');
}

/** The lowest free number in the range, compared as numbers (never as strings). */
export function lowestFreeBib(range: BibRange, taken: Iterable<string>): string | null {
    const used = new Set<number>();
    for (const b of taken) {
        const n = bibNumberValue(b, range.prefix);
        if (!isNaN(n) && n >= range.start && n <= range.end) used.add(n);
    }
    let n = range.start;
    while (used.has(n) && n <= range.end) n++;
    return n > range.end ? null : formatBib(n, range.prefix);
}

/**
 * The number after a full range: the first free one past its end that is not in another
 * category's range (99 Cubs C201–C299, then C300, then C1000 after the Champs' C301–C999).
 */
export function overflowBib(range: BibRange, others: BibRange[], taken: Iterable<string>): string {
    const used = new Set([...taken].map(b => bibNumberValue(b, range.prefix)));
    const same = others.filter(o => o.prefix === range.prefix);
    for (let n = range.end + 1; ; n++) {
        const other = same.find(o => n >= o.start && n <= o.end);
        if (other) n = other.end;
        else if (!used.has(n)) return formatBib(n, range.prefix);
    }
}

async function nextBibInRange(
    tx: Tx,
    eventYear: number,
    categoryName: string,
    eventCircuitId: string | null,
    type: string,
    reserved: Set<string>,
): Promise<string | null> {
    const cat = eventCircuitId ? await tx.pricingCategory.findFirst({ where: { eventYear, categoryName, eventCircuitId, type }, select: { regRange: true } }) : null;
    if (!cat) {
        console.error(`[Numbering] No ${eventYear} bib range for ${type}/${eventCircuitId ?? 'no circuit'}/${categoryName}`);
        return null;
    }
    const range = parseBibRange(cat.regRange);
    if (!range) {
        console.error(`[Numbering] Bad range "${cat.regRange}" for ${categoryName}`);
        return null;
    }

    // Only this event year's bibs count: 2027 reuses the same ranges as 2026.
    const taken = await tx.registration.findMany({
        where: { eventYear, bibNumber: range.prefix ? { startsWith: range.prefix } : { not: null } },
        select: { bibNumber: true },
    });
    const used = [...taken.map(t => t.bibNumber!), ...reserved];
    const bib = lowestFreeBib(range, used);
    if (bib) return bib;
    const others = await tx.pricingCategory.findMany({ where: { eventYear, regRange: { not: cat.regRange } }, select: { regRange: true } });
    const next = overflowBib(range, others.flatMap(o => parseBibRange(o.regRange) ?? []), used);
    console.warn(`[Numbering] ${eventYear} bib range ${cat.regRange} for ${categoryName} is full; gave ${next}`);
    return next;
}

/**
 * Assigns bibs to every rider of the registration's entry that doesn't have one (an unpaid
 * rider of a team paying rider by rider gets theirs when they pay).
 * Returns the entry's riders in position order (with bibNumber filled where possible).
 */
export async function assignBibs(registrationId: string) {
    // A row written before the entry model (or by a script) gets its entry first.
    const linked = await prisma.registration.findUnique({ where: { id: registrationId }, select: { registrationGroupId: true } });
    if (linked && !linked.registrationGroupId) await linkLegacyRow(registrationId);
    return prisma.$transaction(tx => assignBibsIn(tx, registrationId), LOCKED_TX);
}

/** Riders with a place and no bib (their category had no usable range when they paid). */
export const missingBibWhere = { bibNumber: null, status: { in: ['PAID', 'CONFIRMED', 'COMPLEMENTARY'] } } satisfies Prisma.RegistrationWhereInput;

/** Gives every such rider of a year their bib. */
export async function assignMissingBibs(eventYear: number): Promise<{ assigned: number; stillMissing: number }> {
    const where = { ...missingBibWhere, eventYear };
    const riders = await prisma.registration.findMany({ where, select: { id: true, registrationGroupId: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const entries = new Map(riders.map(r => [r.registrationGroupId ?? r.id, r.id]));
    for (const id of entries.values()) await assignBibs(id);
    const stillMissing = await prisma.registration.count({ where });
    return { assigned: Math.max(0, riders.length - stillMissing), stillMissing };
}

/** assignBibs inside the caller's transaction (the row must already belong to an entry). */
export async function assignBibsIn(tx: Tx, registrationId: string) {
    const found = await tx.registration.findUnique({ where: { id: registrationId }, select: { eventYear: true } });
    if (!found) throw new Error('Registration not found');
    await lockBibs(tx, found.eventYear);

    // Read again under the lock.
    const anchor = (await tx.registration.findUnique({ where: { id: registrationId }, include: { registrationGroup: true } }))!;
    const entry = anchor.registrationGroup;
    const rows = entry
        ? await tx.registration.findMany({
            where: { registrationGroupId: entry.id },
            orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
        })
        : [anchor];
    // A team paying rider by rider: an unpaid rider gets their bib when they pay.
    const split = !!entry?.splitStartedAt;
    const numbered = (r: { status: string }) => r.status !== 'CANCELLED' && !(split && r.status === 'UNPAID');
    const pending = rows.filter(r => !r.bibNumber && numbered(r));
    if (pending.length === 0) return rows;

    const type = entry?.type ?? anchor.type;
    const eventCircuitId = entry?.eventCircuitId ?? null;
    const reserved = new Set<string>();
    const assigned = new Map<string, string>();

    if (type === 'team') {
        // One base number for the whole team; members are BASE-1..n in position order.
        const existingBase = rows.find(r => r.bibNumber)?.bibNumber?.split('-')[0];
        const base = existingBase ?? await nextBibInRange(tx, anchor.eventYear, anchor.category || 'Team', eventCircuitId, 'team', reserved);
        if (base) {
            rows.forEach((r, i) => {
                if (!r.bibNumber && numbered(r)) assigned.set(r.id, `${base}-${i + 1}`);
            });
        }
    } else {
        for (const r of pending) {
            const bib = await nextBibInRange(tx, anchor.eventYear, r.category || 'Individual', eventCircuitId, type, reserved);
            if (bib) {
                reserved.add(bib);
                assigned.set(r.id, bib);
            }
        }
    }

    for (const [id, bibNumber] of assigned) {
        await tx.registration.update({ where: { id }, data: { bibNumber } });
    }
    return rows.map(r => ({ ...r, bibNumber: r.bibNumber ?? assigned.get(r.id) ?? null }));
}

// ─── Raffle tickets ──────────────────────────────────────────────────────────

const FIRST_LETTERS = ['A', 'B'];
const SECOND_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const MAX_DIGITS = 999;

function codeToOrdinal(code: string): number {
    const m = code.match(/^([AB])([A-Z])(\d{3})$/);
    if (!m) return 0;
    return FIRST_LETTERS.indexOf(m[1]) * SECOND_LETTERS.length * MAX_DIGITS
        + SECOND_LETTERS.indexOf(m[2]) * MAX_DIGITS
        + parseInt(m[3], 10);
}

function ordinalToCode(ordinal: number): string | null {
    const total = FIRST_LETTERS.length * SECOND_LETTERS.length * MAX_DIGITS;
    if (ordinal < 1 || ordinal > total) return null;
    const adj = ordinal - 1;
    const fi = Math.floor(adj / (SECOND_LETTERS.length * MAX_DIGITS));
    const rem = adj % (SECOND_LETTERS.length * MAX_DIGITS);
    const si = Math.floor(rem / MAX_DIGITS);
    const num = (rem % MAX_DIGITS) + 1;
    return `${FIRST_LETTERS[fi]}${SECOND_LETTERS[si]}${num.toString().padStart(3, '0')}`;
}

/**
 * Gives each listed ticket a ticket number if it doesn't have one.
 * Returns the tickets with their numbers.
 */
export async function assignTicketNumbers(ticketIds: string[]) {
    const years = await prisma.raffleTicket.findMany({ where: { id: { in: ticketIds } }, select: { eventYear: true }, distinct: ['eventYear'] });
    const out = [];
    for (const { eventYear } of years) out.push(...await assignTicketNumbersForYear(ticketIds, eventYear));
    return out;
}

/** Numbers are unique per event year; every year starts again at AA001. */
function assignTicketNumbersForYear(ticketIds: string[], eventYear: number) {
    return prisma.$transaction(tx => numberTickets(tx, ticketIds, eventYear), LOCKED_TX);
}

/** Holds the raffle numbers of the tickets' years until the transaction ends. Take it before locking tickets. */
export async function lockRaffles(tx: Tx, ticketIds: string[]) {
    const years = await tx.raffleTicket.findMany({ where: { id: { in: ticketIds } }, select: { eventYear: true }, distinct: ['eventYear'], orderBy: { eventYear: 'asc' } });
    for (const { eventYear } of years) await lock(tx, raffleLock(eventYear));
    return years.map(y => y.eventYear);
}

/** assignTicketNumbers inside the caller's transaction. */
export async function assignTicketNumbersIn(tx: Tx, ticketIds: string[]) {
    for (const year of await lockRaffles(tx, ticketIds)) await numberTickets(tx, ticketIds, year);
}

async function numberTickets(tx: Tx, ticketIds: string[], eventYear: number) {
    await lock(tx, raffleLock(eventYear));

    const tickets = await tx.raffleTicket.findMany({ where: { id: { in: ticketIds }, eventYear }, orderBy: { createdAt: 'asc' } });
    const pending = tickets.filter(t => !t.ticketNumber);
    if (pending.length === 0) return tickets;

    const taken = await tx.raffleTicket.findMany({ where: { eventYear, ticketNumber: { not: null } }, select: { ticketNumber: true } });
    const used = new Set(taken.map(t => codeToOrdinal(t.ticketNumber!)).filter(n => n > 0));

    const assigned = new Map<string, string>();
    let next = 1;
    for (const t of pending) {
        while (used.has(next)) next++;
        const code = ordinalToCode(next);
        if (!code) {
            console.error('[Numbering] Raffle ticket range is full');
            break;
        }
        used.add(next);
        assigned.set(t.id, code);
    }

    for (const [id, ticketNumber] of assigned) {
        await tx.raffleTicket.update({ where: { id }, data: { ticketNumber } });
    }
    return tickets.map(t => ({ ...t, ticketNumber: t.ticketNumber ?? assigned.get(t.id) ?? null }));
}

