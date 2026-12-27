/**
 * What a settled payment does to the item it pays for (services/payments.ts decides when):
 * a success pays the entry, raffle tickets, donation or bike hire and confirms it; a failure
 * flags it so the payment page can say so.
 */
import type { Payment } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { amountDue } from './registrations/amounts.js';
import { settleEntryPaid, settleRiderPaid } from './registrations/settlement.js';
import { releaseRiderPlace } from './riderCap.js';
import { assignTicketNumbersIn, lockRaffles, LOCKED_TX } from './numbering.js';
import { smsService } from './smsService.js';
import { sendRaffleConfirmationEmail } from './emailService.js';
import type { PaymentPurpose } from './payments.js';

/** Why money that landed could not do its job. Shown to admins until they sort it out. */
export type MoneyProblem = 'DUPLICATE' | 'CANCELLED' | 'NO_ITEM' | 'SHORT' | 'EXTRA';

async function markProblem(p: Payment, problem: MoneyProblem) {
    await prisma.payment.updateMany({ where: { id: p.id, problem: null }, data: { problem, problemAt: new Date() } });
    console.warn(`[Payments] payment ${p.id} needs an admin: ${problem}`);
}

/**
 * `repeat`: a repeated success for a payment already PAID (services/payments.ts): what was done
 * stays, what is missing is finished. `accepted`: an admin accepts the money as it is, so an
 * amount below the price pays the item too.
 */
export async function applySuccess(p: Payment, purpose: PaymentPurpose | null, receipt: string | null, opts: { repeat?: boolean; accepted?: boolean } = {}): Promise<MoneyProblem | null> {
    const problem = purpose ? await payItem(p, purpose, receipt, opts) : 'NO_ITEM';
    if (problem) await markProblem(p, problem);
    return problem;
}

/** Compares the money with what the item costs now (the price may have changed since the prompt). */
const compare = (p: Payment, due: number, accepted?: boolean): 'SHORT' | 'EXTRA' | null =>
    accepted || Math.round(p.amount) === due ? null : Math.round(p.amount) < due ? 'SHORT' : 'EXTRA';

/** Pays and confirms the item. Answers with a problem when the money did not (fully) fit it. */
async function payItem(p: Payment, purpose: PaymentPurpose, receipt: string | null, opts: { repeat?: boolean; accepted?: boolean }): Promise<MoneyProblem | null> {
    const kes = Math.round(p.amount);
    switch (purpose) {
        case 'REGISTRATION': {
            const entry = p.registrationGroupId ? await prisma.registrationGroup.findUnique({ where: { id: p.registrationGroupId } }) : null;
            if (!entry) return 'NO_ITEM';
            if (p.riderShare && p.registrationId) {
                // Team split payment: this rider's share (services/registrations/splitPayment.ts).
                const share = await prisma.registration.findUnique({ where: { id: p.registrationId }, select: { status: true, amountKes: true } });
                if (!share) return 'NO_ITEM';
                if (share.status !== 'UNPAID') return opts.repeat ? null : share.status === 'CANCELLED' ? 'CANCELLED' : 'DUPLICATE';
                const fit = compare(p, share.amountKes ?? 0, opts.accepted);
                if (fit === 'SHORT') return fit;
                const rider = await settleRiderPaid(p.registrationId, receipt);
                if (!rider) return opts.repeat ? null : 'DUPLICATE';
                if (rider.phoneNumber) await confirmBySms(p, rider, kes);
                return fit;
            }
            if (entry.status !== 'UNPAID') return opts.repeat ? null : entry.status === 'CANCELLED' ? 'CANCELLED' : 'DUPLICATE';
            // A team that turned to paying rider by rider owes only what its unpaid riders do.
            const owed = entry.splitStartedAt
                ? (await prisma.registration.aggregate({ where: { registrationGroupId: entry.id, status: 'UNPAID' }, _sum: { amountKes: true } }))._sum.amountKes ?? 0
                : amountDue(entry);
            const fit = compare(p, owed, opts.accepted);
            if (fit === 'SHORT') return fit;
            // Bibs, a confirmation email per rider and a bundled bike hire marked paid.
            if (!await settleEntryPaid(entry.id, { receipt })) return opts.repeat ? null : 'DUPLICATE';
            const first = await prisma.registration.findFirst({
                where: { registrationGroupId: entry.id, status: { not: 'CANCELLED' } },
                orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
                select: { firstName: true, phoneNumber: true, bibNumber: true },
            });
            if (first?.phoneNumber) await confirmBySms(p, first, kes);
            return fit;
        }
        case 'RAFFLE': {
            const ids = p.raffleTicketIds;
            const done = await payTickets(p, ids, receipt);
            if (done.tickets.length === 0) return done.problem;
            const numbers = done.tickets.map(t => t.ticketNumber ?? t.id);
            const first = done.tickets[0];
            if (first.phoneNumber) {
                await smsService.sendSMS([first.phoneNumber], `Hi ${first.firstName}, payment received for your ${numbers.length} raffle ticket(s) (Nos: ${numbers.join(', ')}). Thank you for supporting Ride With The Warriors!`, { template: 'sms:raffle-paid', dedupeKey: `sms:raffle-paid:${p.id}` });
            }
            if (first.email) {
                await sendRaffleConfirmationEmail({
                    id: numbers[0], ids: numbers, firstName: first.firstName, lastName: first.lastName,
                    email: first.email, phoneNumber: first.phoneNumber, quantity: numbers.length, totalAmount: p.amount, eventYear: first.eventYear,
                }, { dedupeKey: `email:raffle-confirmation:${p.id}` }).catch(err => console.error(`[Payments] Raffle confirmation email failed for ${first.id}:`, err));
            }
            return done.problem;
        }
        case 'DONATION': {
            const paid = p.donationId ? await prisma.donation.updateMany({
                where: { id: p.donationId, status: { not: 'PAID' } },
                data: { status: 'PAID', failureReason: null, mpesaCode: receipt, checkoutRequestId: p.checkoutRequestId },
            }) : { count: 0 };
            const d = p.donationId ? await prisma.donation.findUnique({ where: { id: p.donationId } }) : null;
            if (!d) return 'NO_ITEM';
            if (paid.count === 0) return opts.repeat ? null : 'DUPLICATE';
            if (d.phone) {
                const hi = d.name ? `Hi ${d.name.split(' ')[0]}, t` : 'T';
                await smsService.sendSMS([d.phone], `${hi}hank you for your donation of KES ${d.amount} to Ride With The Warriors. Your support is deeply appreciated!`, { template: 'sms:donation-paid', dedupeKey: `sms:donation-paid:${p.id}` });
            }
            return null;
        }
        case 'BIKE_HIRE': {
            const hire = p.bikeHireId ? await prisma.bikeHire.findUnique({ where: { id: p.bikeHireId }, include: { registration: true } }) : null;
            if (!hire) return 'NO_ITEM';
            if (hire.status === 'CANCELLED' || hire.registration.status === 'CANCELLED') return 'CANCELLED';
            const fit = compare(p, Math.round(hire.amount), opts.accepted);
            if (fit === 'SHORT') return fit;
            const paid = await prisma.bikeHire.updateMany({ where: { id: hire.id, status: 'PENDING' }, data: { status: 'PAID' } });
            if (paid.count === 0) return opts.repeat ? null : 'DUPLICATE';
            if (hire.registration.phoneNumber) {
                await smsService.sendSMS([hire.registration.phoneNumber], `Hi ${hire.registration.firstName}, your bike hire payment of KES ${hire.amount} for Ride With The Warriors is confirmed. Thank you!`, { template: 'sms:bike-hire-paid', dedupeKey: `sms:bike-hire-paid:${p.id}` });
            }
            return fit;
        }
    }
}

function confirmBySms(p: Payment, rider: { firstName: string; phoneNumber: string | null; bibNumber: string | null }, kes: number) {
    return smsService.sendSMS([rider.phoneNumber!], `Hi ${rider.firstName}, your payment of KES ${kes} for Ride With The Warriors cycling registration (${rider.bibNumber ? `BIB: ${rider.bibNumber}` : 'your BIB number is coming soon'}) is confirmed. Thank you!`, { template: 'sms:registration-paid', dedupeKey: `sms:registration-paid:${p.id}` });
}

/** Marks the tickets paid and gives them their numbers together, so no buyer is left without one. */
async function payTickets(p: Payment, ids: string[], receipt: string | null) {
    const tickets = await prisma.$transaction(async (tx) => {
        await lockRaffles(tx, ids);
        await tx.$queryRaw`SELECT "id" FROM "RaffleTicket" WHERE "id" = ANY (${ids}) ORDER BY "id" FOR UPDATE`;
        await tx.raffleTicket.updateMany({
            where: { id: { in: ids }, status: 'UNPAID' },
            data: { status: 'PAID', paymentFailed: false, failureReason: null, mpesaCode: receipt, checkoutRequestId: p.checkoutRequestId },
        });
        // This payment's tickets only: ones another payment paid for are not ours to confirm.
        const mine = (await tx.raffleTicket.findMany({ where: { id: { in: ids }, status: 'PAID', checkoutRequestId: p.checkoutRequestId }, select: { id: true } })).map(t => t.id);
        if (mine.length) await assignTicketNumbersIn(tx, mine);
        return tx.raffleTicket.findMany({ where: { id: { in: mine } }, orderBy: { ticketNumber: 'asc' } });
    }, LOCKED_TX);
    if (tickets.length === ids.length) return { tickets, problem: null };
    const others = await prisma.raffleTicket.findMany({ where: { id: { in: ids, notIn: tickets.map(t => t.id) } }, select: { status: true } });
    const problem: MoneyProblem = others.some(t => t.status === 'PAID') ? 'DUPLICATE' : others.length ? 'CANCELLED' : 'NO_ITEM';
    return { tickets, problem };
}

export async function applyFailure(p: Payment, purpose: PaymentPurpose, reason: string) {
    switch (purpose) {
        case 'REGISTRATION':
            if (p.riderShare && p.registrationId) {
                await releaseRiderPlace(p.registrationId);
                return;
            }
            if (p.registrationGroupId) {
                await prisma.registrationGroup.updateMany({
                    where: { id: p.registrationGroupId, status: 'UNPAID' },
                    // The prompt failed: its riders' places go back (services/riderCap.ts).
                    data: { paymentFailed: true, paymentFailureReason: reason, placeHeldUntil: null },
                });
            }
            return;
        case 'RAFFLE':
            await prisma.raffleTicket.updateMany({
                where: { id: { in: p.raffleTicketIds }, status: 'UNPAID' },
                data: { paymentFailed: true, failureReason: reason },
            });
            return;
        case 'DONATION':
            if (p.donationId) {
                await prisma.donation.updateMany({ where: { id: p.donationId, status: { not: 'PAID' } }, data: { status: 'FAILED', failureReason: reason } });
            }
            return;
        case 'BIKE_HIRE':
            return; // the bike hire stays PENDING and can be paid again
    }
}

