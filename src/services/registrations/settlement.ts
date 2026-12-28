/**
 * What happens when an entry is paid (or created paid, or made paid by an admin): bibs for its
 * riders, a confirmation email to every rider with an email, and a bike hire bundled with it
 * marked paid. Safe to run again: riders with a bib keep it, emails are de-duplicated by the
 * outbox, and a paid bike hire stays paid.
 */
import type { Prisma, Registration } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { normalizeEmail, normalizePhone } from '../../utils/identity.js';
import { amountDue } from './amounts.js';
import type { RegistrationData } from '../emailLayout.js';
import { assignBibsIn, lockBibs, LOCKED_TX } from '../numbering.js';
import { sendConfirmationEmail } from '../emailService.js';
import { paidRiders } from '../riderCap.js';
import { linkGroupParticipants } from '../accountService.js';

/** A payment that lands after the event filled up is still settled (money was taken): say so. */
async function warnOverCap(eventYear: number | undefined) {
    if (eventYear === undefined) return;
    const event = await prisma.event.findUnique({ where: { year: eventYear }, select: { riderCap: true } });
    if (event?.riderCap == null) return;
    const paid = await paidRiders(prisma, eventYear);
    if (paid > event.riderCap) console.warn(`[RiderCap] ${eventYear} has ${paid} paid riders, over its cap of ${event.riderCap}`);
}

/** What a confirmation needs of the entry. */
export const CONFIRMED_ENTRY = {
    circuitId: true, teamName: true, type: true, splitStartedAt: true, pricing: true, totalAmount: true,
    account: { select: { email: true, phone: true } },
} as const;
type ConfirmedEntry = Prisma.RegistrationGroupGetPayload<{ select: typeof CONFIRMED_ENTRY }>;

/**
 * What this rider paid: their own share when each rider pays, else the whole entry for the person
 * whose account it is. Undefined when it was free or somebody else paid.
 */
function amountPaid(r: Registration, entry: ConfirmedEntry, riders: Registration[]): number | undefined {
    if (r.status !== 'PAID') return undefined;
    if (entry.splitStartedAt) return r.amountKes || undefined;
    const { email, phone } = entry.account ?? {};
    const theirs = riders.length === 1 || (!!email && normalizeEmail(r.email) === normalizeEmail(email)) || (!!phone && normalizePhone(r.phoneNumber) === normalizePhone(phone));
    return (theirs && amountDue(entry)) || undefined;
}

/** The confirmation of one rider; `riders` are everyone on the entry. */
export function confirmationOf(r: Registration, entry: ConfirmedEntry, riders: Registration[]): RegistrationData {
    const live = riders.filter(x => x.status !== 'CANCELLED');
    return {
        id: r.id,
        eventYear: r.eventYear,
        bibNumber: r.bibNumber,
        firstName: r.firstName,
        lastName: r.lastName,
        email: r.email ?? '',
        circuitId: entry.circuitId,
        totalAmount: r.amountKes ?? 0,
        amountPaid: amountPaid(r, entry, live),
        status: r.status,
        teamName: entry.teamName || undefined,
        family: entry.type === 'family' ? live.map(x => ({ name: `${x.firstName} ${x.lastName}`, bibNumber: x.bibNumber })) : undefined,
        tshirtSize: r.tshirtSize,
    };
}

/** A confirmation email to each listed rider with an email (de-duplicated by the outbox). */
async function confirmRiders(entryId: string, riders: Registration[]) {
    const entry = await prisma.registrationGroup.findUniqueOrThrow({ where: { id: entryId }, select: { ...CONFIRMED_ENTRY, accountId: true } });
    // Riders the captain typed in who have an account of their own see their place there.
    if (entry.accountId) await linkGroupParticipants(entryId, entry.accountId);
    await Promise.allSettled(riders.filter(r => r.email && r.status !== 'CANCELLED' && r.status !== 'UNPAID').map(r =>
        sendConfirmationEmail(confirmationOf(r, entry, riders)).catch(err => console.error(`[Email] Failed to send confirmation to ${r.id}:`, err))));
}

/**
 * Team split payment: one rider's share is paid. The rider becomes PAID and gets their bib and
 * confirmation; the entry becomes PAID once no rider is left unpaid. Same lock order as
 * settleEntryPaid. Returns the rider, or null when they were not UNPAID.
 */
export async function settleRiderPaid(riderId: string, receipt: string | null): Promise<Registration | null> {
    const done = await prisma.$transaction(async (tx) => {
        const row = await tx.registration.findUnique({ where: { id: riderId }, select: { eventYear: true, registrationGroupId: true } });
        if (!row?.registrationGroupId) return null;
        await lockBibs(tx, row.eventYear);
        const moved = await tx.registration.updateMany({
            where: { id: riderId, status: 'UNPAID' },
            // The pay link stays: its page shows the paid share and the bib.
            data: { status: 'PAID', placeHeldUntil: null, ...(receipt ? { mpesaCode: receipt } : {}) },
        });
        if (moved.count === 0) return null;
        // The hire bike is part of its own rider's share (splitPayment.fixTeam).
        await tx.bikeHire.updateMany({ where: { registrationId: riderId, status: 'PENDING' }, data: { status: 'PAID' } });
        const left = await tx.registration.count({ where: { registrationGroupId: row.registrationGroupId, status: 'UNPAID' } });
        if (left === 0) {
            await tx.registrationGroup.updateMany({
                where: { id: row.registrationGroupId, status: 'UNPAID' },
                data: { status: 'PAID', paymentFailed: false, paymentFailureReason: null, draftKey: null, placeHeldUntil: null },
            });
        }
        const riders = await assignBibsIn(tx, riderId);
        return { entryId: row.registrationGroupId, rider: riders.find(r => r.id === riderId)!, whole: left === 0 };
    }, LOCKED_TX);
    if (!done) return null;
    if (done.whole) {
        await prisma.waitlistEntry.updateMany({ where: { entryId: done.entryId, status: 'WAITING' }, data: { status: 'PAID' } });
    }
    await warnOverCap(done.rider.eventYear);
    await confirmRiders(done.entryId, [done.rider]);
    return done.rider;
}

/**
 * Marks an UNPAID entry and its riders PAID (when `pay` is given: a successful payment), then
 * numbers and confirms it. Returns false when the entry was not UNPAID to pay.
 */
export async function settleEntryPaid(entryId: string, pay: { receipt?: string | null } | { bikes?: boolean }): Promise<boolean> {
    // Paid and numbered in one transaction: a rider is never left paid without a bib when the
    // numbering fails (a payment callback that errors is retried and settles it then).
    const riders = await prisma.$transaction(async (tx) => {
        // The year's bib lock first, then the entry row: the same order as a payment prompt
        // (riderCap.holdPlaces), so a settle and a second "Pay" on the same entry cannot deadlock.
        const year = await tx.registrationGroup.findUnique({ where: { id: entryId }, select: { eventYear: true } });
        if (!year) return null;
        await lockBibs(tx, year.eventYear);
        if ('receipt' in pay) {
            const entry = await tx.registrationGroup.updateMany({
                where: { id: entryId, status: 'UNPAID' },
                // A paid draft is no longer the account's draft (services/registrations/drafts.ts).
                data: { status: 'PAID', paymentFailed: false, paymentFailureReason: null, draftKey: null, placeHeldUntil: null },
            });
            if (entry.count === 0) return null;
            await tx.registration.updateMany({ where: { registrationGroupId: entryId, status: 'UNPAID' }, data: { status: 'PAID' } });
            if (pay.receipt) {
                const first = await tx.registration.findFirst({
                    where: { registrationGroupId: entryId },
                    orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
                    select: { id: true },
                });
                if (first) await tx.registration.update({ where: { id: first.id }, data: { mpesaCode: pay.receipt } });
            }
        }
        // The hire bike is part of the entry's price; one added after paying is paid on its own.
        if ('receipt' in pay || ('bikes' in pay && pay.bikes)) {
            await tx.bikeHire.updateMany({ where: { registration: { registrationGroupId: entryId }, status: 'PENDING' }, data: { status: 'PAID' } });
        }
        const anchor = await tx.registration.findFirst({ where: { registrationGroupId: entryId }, select: { id: true } });
        return anchor ? assignBibsIn(tx, anchor.id) : null;
    }, LOCKED_TX);
    if (!riders) return false;
    await warnOverCap(riders[0]?.eventYear);
    await confirmRiders(entryId, riders);
    // Paid after all (places freed up): no longer on the waitlist (services/registrations/waitlist.ts).
    await prisma.waitlistEntry.updateMany({ where: { entryId, status: 'WAITING' }, data: { status: 'PAID' } });
    return true;
}
