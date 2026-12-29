/**
 * Saved drafts: an account's entry for the current event, saved on the server step by step and
 * edited in place until it is paid. The draft is an ordinary UNPAID entry (RegistrationGroup)
 * with its rider rows; draftKey ("<accountId>:<eventYear>", unique) keeps it to one per account
 * per event, and is cleared when the entry is paid or cancelled. Ids never change: the entry id
 * and each rider's id stay the same from the first save to the paid entry.
 *
 * Every change runs in one transaction holding a row lock on the draft, re-prices the draft
 * (services/registrations/draftPricing.ts) and is refused while an M-Pesa prompt for it is in
 * progress (a late success would pay the old amount).
 */
import { DraftError } from './draftError.js';
import { randomUUID } from 'crypto';
import type { Prisma, RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { entryTypeError, entryTypeOf, findCircuit } from '../circuits.js';
import { BIKES_SOLD_OUT, bikesLeft, type EventRow } from '../events.js';
import { inFlightFor, IN_FLIGHT_MS } from '../payments.js';
import { hasOpenReport } from '../paymentReports/open.js';
import { entryCode, entryRiders } from './entries.js';
import { priceDraft, writeDraftPrice, ageOnRideDay } from './draftPricing.js';
import { checkDraft, draftWarnings, type Missing } from './draftCheck.js';
import type { DraftHeaderInput } from '../../validation/draftSchemas.js';
import { invitesOf, pendingInvitesOf } from './teamInviteViews.js';
import { waitlistPlace } from './waitlist.js';

type Tx = Prisma.TransactionClient;

/** A refusal with its HTTP status and code; routes send it as { error: { code, message, details } }. */
export { DraftError };

export const draftKeyOf = (accountId: string, eventYear: number) => `${accountId}:${eventYear}`;

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === 'P2002';

/** The account's draft for the event, or null. */
export function findDraft(accountId: string, eventYear: number) {
    return prisma.registrationGroup.findUnique({ where: { draftKey: draftKeyOf(accountId, eventYear) } });
}

/**
 * Refuses changes to an entry that is paid, was just sent an M-Pesa prompt, or has money (or a
 * rider's report of money, services/paymentReports) waiting for an admin. An older prompt nobody answered does not hold it: should its answer still come,
 * the money is compared with the new price (services/paymentEffects.ts). `byHand`: an admin records
 * money for it, which is how a report gets settled, so an open report does not stand in the way.
 */
export async function assertEditable(tx: Tx, entry: Pick<RegistrationGroup, 'id' | 'status'>, byHand = false) {
    if (entry.status !== 'UNPAID') throw new DraftError(409, 'ALREADY_PAID', 'This entry is paid and can no longer be changed.');
    const money = await tx.payment.findMany({
        where: {
            registrationGroupId: entry.id, bikeHireId: null,
            OR: [{ status: 'PENDING', createdAt: { gt: new Date(Date.now() - IN_FLIGHT_MS) } }, { status: 'FLAGGED' }, { status: 'PAID', problemResolvedAt: null }],
        },
        orderBy: { createdAt: 'desc' },
        select: { status: true, createdAt: true },
    });
    if (money.some(p => p.status !== 'PENDING') || (!byHand && await hasOpenReport(tx, { registrationGroupId: entry.id }))) throw new DraftError(409, 'PAYMENT_BEING_CHECKED', 'We are checking your payment, so the entry cannot be changed right now.');
    if (money.length) throw new DraftError(409, 'PAYMENT_IN_PROGRESS', 'An M-Pesa prompt for this entry was just sent. Complete it on your phone, or wait two minutes to change the entry.', { retryAfterSeconds: inFlightFor(money[0].createdAt) });
}

/** Riders in position order, as the pricing and the bike hire need them. */
const draftRows = (tx: Tx, entryId: string) => tx.registration.findMany({
    where: { registrationGroupId: entryId },
    orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, firstName: true, dob: true, isMilitary: true, service: true, rank: true, serviceNumber: true, bikeHire: { select: { id: true, status: true } } },
});

/**
 * A hire bike for the draft sits on its first rider (as in 2026). Moves or removes it to match
 * the draft's hireBike; a held bike counts against the event's stock.
 */
async function syncBikeHire(tx: Tx, entry: RegistrationGroup, rows: Awaited<ReturnType<typeof draftRows>>, event: Pick<EventRow, 'year' | 'bikeHirePrice'>) {
    const first = rows[0];
    // A cancelled hire (by an admin) is not one; its row is used again when a bike is asked for.
    const holder = rows.find(r => r.bikeHire && r.bikeHire.status !== 'CANCELLED');
    if (!entry.hireBike || !first) {
        if (holder) await tx.bikeHire.deleteMany({ where: { registrationId: holder.id, status: 'PENDING' } });
        return;
    }
    if (holder?.id === first.id) return;
    if (first.bikeHire) await tx.bikeHire.delete({ where: { registrationId: first.id } });
    if (holder) await tx.bikeHire.update({ where: { registrationId: holder.id }, data: { registrationId: first.id } });
    else await tx.bikeHire.create({ data: { registrationId: first.id, amount: event.bikeHirePrice, eventYear: event.year, accountId: entry.accountId, status: 'PENDING' } });
}

export type Guardian = { name: string; relationship: string | null; phone: string | null };

/** A family entry's guardian: the account holder, with the phone given on the draft (else the account's). */
export async function guardianOf(client: Pick<Tx, 'account'>, entry: Pick<RegistrationGroup, 'accountId' | 'guardianRelationship' | 'guardianPhone'>): Promise<Guardian> {
    const account = entry.accountId ? await client.account.findUnique({ where: { id: entry.accountId }, select: { firstName: true, lastName: true, phone: true } }) : null;
    return {
        name: account ? `${account.firstName} ${account.lastName}`.trim() : '',
        relationship: entry.guardianRelationship,
        phone: entry.guardianPhone ?? account?.phone ?? null,
    };
}

/**
 * Family riders carry the guardian on their rows (as in 2026): guardian name and relationship,
 * and the guardian as emergency contact where the rider has none of their own.
 */
async function applyGuardian(tx: Tx, entry: RegistrationGroup) {
    if (entry.type !== 'family') return;
    const g = await guardianOf(tx, entry);
    const rows = { registrationGroupId: entry.id };
    await tx.registration.updateMany({ where: rows, data: { guardianName: g.name || null, relationship: g.relationship } });
    await tx.registration.updateMany({ where: { ...rows, emergencyContactName: null }, data: { emergencyContactName: g.name || null } });
    if (g.phone) await tx.registration.updateMany({ where: { ...rows, emergencyPhone: null }, data: { emergencyPhone: g.phone } });
}

/** Re-prices the draft, fills in the family guardian, and keeps its bike hire on its first rider. */
export async function refreshDraft(tx: Tx, entryId: string, event: EventRow) {
    const entry = await tx.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
    await applyGuardian(tx, entry);
    const rows = await draftRows(tx, entryId);
    const price = await priceDraft(entry, rows, event, tx);
    await writeDraftPrice(tx, entry, rows.map(r => r.id), price);
    await syncBikeHire(tx, entry, rows, event);
}

/** What the draft still needs (services/registrations/draftCheck.ts). */
export async function draftMissing(entry: RegistrationGroup, event: Pick<EventRow, 'date'>): Promise<Missing[]> {
    const [riders, circuit, guardian, pendingInvites] = await Promise.all([
        entryRiders(entry.id), findCircuit(entry.eventYear, entry.circuitId),
        entry.type === 'family' ? guardianOf(prisma, entry) : Promise.resolve(null),
        entry.type === 'team' ? pendingInvitesOf(entry.id) : Promise.resolve([]),
    ]);
    return checkDraft({ ...entry, guardian, pendingInvites }, riders, circuit, event);
}

/**
 * Runs `change` on the account's draft inside a transaction that holds the draft's row lock,
 * then re-prices it. Throws NO_DRAFT when there is none.
 */
export function withDraft<T>(accountId: string, event: EventRow, change: (tx: Tx, entry: RegistrationGroup) => Promise<T>): Promise<{ entryId: string; result: T }> {
    const key = draftKeyOf(accountId, event.year);
    return lockedDraft(tx => tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "RegistrationGroup" WHERE "draftKey" = ${key} FOR UPDATE`, event, change);
}

/** withDraft for a draft known by its id (a team member joining the captain's draft). `byHand`: see assertEditable. */
export function withDraftById<T>(entryId: string, event: EventRow, change: (tx: Tx, entry: RegistrationGroup) => Promise<T>, byHand = false): Promise<{ entryId: string; result: T }> {
    return lockedDraft(tx => tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entryId} AND "draftKey" IS NOT NULL FOR UPDATE`, event, change, byHand);
}

async function lockedDraft<T>(lock: (tx: Tx) => Promise<{ id: string }[]>, event: EventRow, change: (tx: Tx, entry: RegistrationGroup) => Promise<T>, byHand = false) {
    return prisma.$transaction(async (tx) => {
        const locked = await lock(tx);
        if (locked.length === 0) throw new DraftError(404, 'NO_DRAFT', 'Start your entry first: choose a circuit and the entry type.');
        const entry = await tx.registrationGroup.findUniqueOrThrow({ where: { id: locked[0].id } });
        await assertEditable(tx, entry, byHand);
        const result = await change(tx, entry);
        await refreshDraft(tx, entry.id, event);
        return { entryId: entry.id, result };
    });
}

async function validateHeader(event: EventRow, input: DraftHeaderInput) {
    const circuit = await findCircuit(event.year, input.circuitId);
    if (!circuit) throw new DraftError(400, 'VALIDATION', `There is no ${input.circuitId} circuit in ${event.year}`);
    const refused = entryTypeError(circuit, input.type);
    if (refused) throw new DraftError(400, 'VALIDATION', refused);
    return circuit;
}

/**
 * Starts the account's draft, or changes what it enters (circuit, type, team name, hire bike).
 * Returns the entry id and whether it was created.
 */
export async function saveDraftHeader(accountId: string, event: EventRow, input: DraftHeaderInput): Promise<{ entryId: string; created: boolean }> {
    const circuit = await validateHeader(event, input);
    const family = input.type === 'family';
    // Left out: kept. null: cleared. A team name belongs to team entries only.
    const guardian = input.guardian === null ? { relationship: null, phone: null } : input.guardian;
    const header = {
        circuitId: input.circuitId, eventCircuitId: circuit.id, type: input.type, entryType: entryTypeOf(input.type),
        ...(input.type !== 'team' ? { teamName: null } : input.teamName !== undefined ? { teamName: input.teamName } : {}),
        ...(input.hireBike !== undefined ? { hireBike: input.hireBike ?? false } : {}),
        ...(input.isMilitary !== undefined ? { declaredMilitary: input.isMilitary ?? false } : {}),
        // Only a team pays rider by rider (services/registrations/splitPayment.ts).
        ...(input.type !== 'team' ? { payMode: 'CAPTAIN' } : input.payMode !== undefined ? { payMode: input.payMode ?? 'CAPTAIN' } : {}),
        ...(family && guardian?.relationship !== undefined ? { guardianRelationship: guardian.relationship } : {}),
        ...(family && guardian?.phone !== undefined ? { guardianPhone: guardian.phone } : {}),
    };
    const wantsBike = async (entry: Pick<RegistrationGroup, 'id' | 'hireBike'> | null) => {
        if (!input.hireBike || entry?.hireBike) return;
        if (await bikesLeft(event) === 0) throw new DraftError(409, BIKES_SOLD_OUT.code, BIKES_SOLD_OUT.message);
    };

    const existing = await findDraft(accountId, event.year);
    if (existing) {
        await wantsBike(existing);
        const { entryId } = await withDraft(accountId, event, async (tx, entry) => {
            // Riders whose emergency phone was the guardian's take the new one.
            const before = await guardianOf(tx, entry);
            const updated = await tx.registrationGroup.update({ where: { id: entry.id }, data: header });
            // No longer a team: members still to join are not.
            if (updated.type !== 'team') await tx.teamInvite.updateMany({ where: { entryId: entry.id, status: 'PENDING' }, data: { status: 'REVOKED' } });
            const after = await guardianOf(tx, updated);
            if (before.phone && before.phone !== after.phone) {
                await tx.registration.updateMany({ where: { registrationGroupId: entry.id, emergencyPhone: before.phone }, data: { emergencyPhone: null } });
            }
        });
        return { entryId, created: false };
    }
    await wantsBike(null);
    const id = randomUUID();
    try {
        await prisma.$transaction(async (tx) => {
            await tx.registrationGroup.create({
                data: { id, legacyGroupId: entryCode(), eventYear: event.year, accountId, status: 'UNPAID', draftKey: draftKeyOf(accountId, event.year), ...header },
            });
            await refreshDraft(tx, id, event);
        });
        return { entryId: id, created: true };
    } catch (err) {
        // Two first saves at once: the other one made the draft; apply this one to it.
        if (isUniqueViolation(err)) return saveDraftHeader(accountId, event, input);
        throw err;
    }
}

/** What the screens show of an entry (a draft or a paid one). */
export async function entryView(entryId: string, event: EventRow) {
    const entry = await prisma.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
    const riders = await entryRiders(entry.id);
    const missing: Missing[] = entry.status === 'UNPAID' ? await draftMissing(entry, event) : [];
    const guardian = entry.type === 'family' ? await guardianOf(prisma, entry) : null;
    const pricing = entry.pricing as { totalAmount?: number; currency?: string; lineItems?: unknown[] } | null;
    return {
        id: entry.id,
        code: entry.legacyGroupId,
        eventYear: entry.eventYear,
        isDraft: !!entry.draftKey,
        status: entry.status,
        circuitId: entry.circuitId,
        type: entry.type,
        teamName: entry.teamName,
        hireBike: entry.hireBike,
        isMilitary: entry.declaredMilitary,
        payMode: entry.payMode,
        splitStartedAt: entry.splitStartedAt,
        guardian,
        invites: entry.type === 'team' ? await invitesOf(entry.id) : [],
        waitlist: entry.status === 'UNPAID' ? await waitlistPlace(entry.id) : null,
        paymentFailed: entry.paymentFailed,
        paymentFailureReason: entry.paymentFailureReason,
        pricing: pricing ? { currency: pricing.currency ?? 'KES', totalAmount: Math.round(Number(pricing.totalAmount ?? 0)), lineItems: pricing.lineItems ?? [] } : null,
        riders: riders.map(r => ({
            id: r.id,
            position: r.position,
            riderProfileId: r.riderProfileId,
            firstName: r.firstName,
            lastName: r.lastName,
            dob: r.dob,
            ageOnRideDay: ageOnRideDay(r.dob, event),
            gender: r.gender,
            idNumber: r.idNumber,
            email: r.email,
            phoneNumber: r.phoneNumber,
            tshirtSize: r.tshirtSize,
            emergencyContactName: r.emergencyContactName,
            emergencyPhone: r.emergencyPhone,
            isMilitary: r.isMilitary,
            rank: r.rank,
            service: r.service,
            serviceNumber: r.serviceNumber,
            unit: r.unit,
            isCaptain: r.isCaptain,
            category: r.category,
            amount: r.amountKes ?? 0,
            bibNumber: r.bibNumber,
            status: r.status,
            payLinkSentAt: r.payLinkSentAt,
        })),
        ready: entry.status === 'UNPAID' && missing.length === 0,
        missing,
        warnings: entry.status === 'UNPAID' ? draftWarnings(riders) : [],
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
    };
}

