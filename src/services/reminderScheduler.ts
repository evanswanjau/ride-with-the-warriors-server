/**
 * Automatic reminders for the current event (services/jobs.ts decides when they run):
 *   - to pay: the person who pays for a finished entry, or each rider of a team whose riders pay
 *     their own share, every third day for a month; and buyers of unpaid raffle tickets;
 *   - to ride: every rider with a place, 7 days before, the day before and on the ride day.
 *
 * The day comes from the Events page and is counted in Kenyan time. Without a ride date, or with
 * the event's reminders switched off, nothing is sent. Each reminder has its own key in the outbox,
 * so running this again, or twice at once, sends it once. People of earlier years are never
 * reminded: inviting them is a message an admin sends (services/bulkMessages.ts, "opening").
 */
import { prisma } from '../storage/prisma.js';
import { normalizeEmail, normalizePhone } from '../utils/identity.js';
import { together } from '../utils/together.js';
import { websiteUrl } from '../utils/siteUrl.js';
import { bibText, mailEvent, startTimes, type EmailType, type MailEvent } from './emailLayout.js';
import { sendEmail, sendRaffleEmail } from './emailService.js';
import { currentEvent, raffleOpen, type EventRow } from './events.js';
import { queuedKeys } from './outbox.js';
import { amountDue } from './registrations/amounts.js';
import { missingForPayment } from './registrations/entryPayment.js';
import { makePayLink } from './registrations/payLater.js';
import { isSplit, makeShareLink } from './registrations/splitPayment.js';
import { PAID_RIDER_STATUSES, ridersLeft } from './riderCap.js';
import { smsService } from './smsService.js';

const DAY_MS = 24 * 3600_000;
const NAIROBI_MS = 3 * 3600_000;
/** The calendar day in Kenya, as a number. */
const dayOf = (when: Date) => Math.floor((when.getTime() + NAIROBI_MS) / DAY_MS);

const EVERY_DAYS = 3;
const MOST_REMINDERS = 10;
/** Which reminder to pay is due (1, 2, ...) for something made `days` ago; null for none (any more). */
function reminderNumber(days: number): number | null {
    const n = Math.floor(days / EVERY_DAYS);
    return n >= 1 && n <= MOST_REMINDERS ? n : null;
}

const kes = (amount: number) => `KES ${amount.toLocaleString('en-KE')}`;

type RideReminder = { days: number; type: EmailType; when: string; close: string };
const RIDE_REMINDERS: RideReminder[] = [
    { days: 7, type: 'reminder_7d', when: 'is just 7 days away', close: 'See you there!' },
    { days: 1, type: 'reminder_1d', when: 'is tomorrow', close: 'Get your gear ready!' },
    { days: 0, type: 'reminder_day', when: 'is today', close: 'Have an amazing ride!' },
];

type Payer = { id: string; firstName: string; lastName: string; phone: string | null; email: string | null };
type Due = { payer: Payer; amount: number; circuitId: string; what: string; key: string; link: () => Promise<string> };

/** One SMS and one email asking for one payment. Not sent more than a day late: by then it may be paid. The link is only renewed when something is sent. */
async function askToPay({ payer, amount, circuitId, what, key, link }: Due, mail: MailEvent, expiresAt: Date) {
    if (!payer.phone && !payer.email) return;
    if ((await queuedKeys([`sms:${key}`, `email:${key}`])).size) return;
    const payUrl = await link();
    if (payer.phone) {
        await smsService.sendSMS([payer.phone], `Hi ${payer.firstName}, ${what} for ${mail.name} is waiting for payment of ${kes(amount)}. Pay here: ${payUrl}`, { template: 'sms:payment-reminder', dedupeKey: `sms:${key}`, expiresAt });
    }
    if (payer.email) {
        await sendEmail(payer.id, 'payment_reminder_periodic', {
            id: payer.id, firstName: payer.firstName, lastName: payer.lastName, email: payer.email, circuitId, totalAmount: amount, status: 'UNPAID',
        }, { event: mail, payUrl, dedupeKey: `email:${key}`, expiresAt });
    }
}

async function remindToPay(event: EventRow, mail: MailEvent, today: number, now: Date) {
    const expiresAt = new Date(now.getTime() + DAY_MS);
    // Full: nobody can pay, so nobody is asked to.
    if (await ridersLeft(event) === 0) return;
    const entries = await prisma.registrationGroup.findMany({
        where: {
            eventYear: event.year, status: 'UNPAID', registrations: { some: { status: 'UNPAID' } },
            // Money for it is on its way, or waits for an admin.
            payments: { none: { bikeHireId: null, riderShare: false, OR: [{ status: { in: ['PENDING', 'FLAGGED'] } }, { status: 'PAID', problemResolvedAt: null }] } },
        },
        include: {
            account: { select: { firstName: true, lastName: true, phone: true, email: true } },
            payments: { where: { riderShare: true, status: { in: ['PENDING', 'FLAGGED'] } }, select: { registrationId: true } },
            registrations: { where: { status: 'UNPAID' }, orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], select: { id: true, firstName: true, lastName: true, phoneNumber: true, email: true, amountKes: true } },
        },
    });
    // A rider's word that it is paid, waiting for an admin (services/paymentReports).
    const reported = await prisma.paymentReport.findMany({ where: { eventYear: event.year, status: 'OPEN', purpose: 'REGISTRATION' }, select: { registrationGroupId: true, registrationId: true, riderShare: true } });
    for (const { account, payments: shares, registrations: riders, ...entry } of entries) {
        if (reported.some(r => !r.riderShare && r.registrationGroupId === entry.id)) continue;
        const n = reminderNumber(today - dayOf(entry.splitStartedAt ?? entry.createdAt));
        if (!n) continue;
        const { circuitId } = entry;
        if (entry.splitStartedAt) {
            for (const r of riders) {
                // Their own share is being paid or checked; the rest of the team still hears.
                if (!r.amountKes || shares.some(p => p.registrationId === r.id) || reported.some(x => x.riderShare && x.registrationId === r.id)) continue;
                await askToPay({
                    payer: { ...r, phone: r.phoneNumber }, amount: r.amountKes, circuitId, what: `your share${entry.teamName ? ` of team ${entry.teamName}` : ''}`,
                    key: `payment-reminder:${r.id}:${n}`, link: () => makeShareLink(r.id),
                }, mail, expiresAt);
            }
            continue;
        }
        const amount = amountDue(entry);
        // A team that has not sent its riders their links, a free entry or an unfinished one has nothing to pay yet.
        if (isSplit(entry) || !amount || (await missingForPayment(entry, event)).length) continue;
        const first = riders[0];
        const payer = account?.phone || account?.email ? { ...account, id: first.id } : { ...first, phone: first.phoneNumber };
        await askToPay({ payer, amount, circuitId, what: 'your entry', key: `payment-reminder:${entry.id}:${n}`, link: () => makePayLink(entry.id) }, mail, expiresAt);
    }
}

async function remindRaffleBuyers(event: EventRow, mail: MailEvent, today: number, now: Date) {
    if (!raffleOpen(event, now)) return;
    const expiresAt = new Date(now.getTime() + DAY_MS);
    const unpaid = await prisma.raffleTicket.findMany({ where: { eventYear: event.year, status: 'UNPAID', voidedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const reports = await prisma.paymentReport.findMany({ where: { eventYear: event.year, status: 'OPEN', purpose: 'RAFFLE' }, select: { raffleTicketIds: true } });
    const reported = new Set(reports.flatMap(r => r.raffleTicketIds));
    const buyers = new Map<string, typeof unpaid>();
    for (const t of unpaid) {
        if (reported.has(t.id)) continue;
        const who = t.accountId ?? normalizeEmail(t.email) ?? normalizePhone(t.phoneNumber);
        if (who) buyers.set(who, [...(buyers.get(who) ?? []), t]);
    }
    for (const tickets of buyers.values()) {
        const [first] = tickets;
        const n = reminderNumber(today - dayOf(first.createdAt));
        if (!n) continue;
        const key = `raffle-payment-reminder:${first.id}:${n}`;
        const totalAmount = tickets.reduce((sum, t) => sum + (t.priceKes ?? event.rafflePrice), 0);
        const payUrl = `${websiteUrl()}/account`;
        const phone = tickets.find(t => t.phoneNumber)?.phoneNumber;
        if (phone) {
            const what = tickets.length === 1 ? 'your raffle ticket' : `your ${tickets.length} raffle tickets`;
            await smsService.sendSMS([phone], `Hi ${first.firstName}, ${what} for ${mail.name} ${tickets.length === 1 ? 'is' : 'are'} not paid yet (${kes(totalAmount)}). Log in to pay: ${payUrl}`, { template: 'sms:raffle-payment-reminder', dedupeKey: `sms:${key}`, expiresAt });
        }
        if (first.email) {
            await sendRaffleEmail(first.id, 'raffle_payment_reminder_periodic', { firstName: first.firstName, email: first.email, ticketCount: tickets.length, totalAmount, payUrl }, { event: mail, dedupeKey: `email:${key}`, expiresAt });
        }
    }
}

async function remindRiders(event: EventRow, mail: MailEvent, daysLeft: number) {
    const reminder = RIDE_REMINDERS.find(r => r.days === daysLeft);
    if (!reminder) return;
    const { type, when, close } = reminder;
    const day = event.date!.toISOString().slice(0, 10);
    // "Tomorrow" and "today" are only true until midnight in Kenya.
    const expiresAt = new Date(event.date!.getTime() - (daysLeft - 1) * DAY_MS - NAIROBI_MS);
    const riders = await prisma.registration.findMany({
        where: { eventYear: event.year, status: { in: [...PAID_RIDER_STATUSES] } },
        select: {
            id: true, bibNumber: true, firstName: true, lastName: true, email: true, phoneNumber: true, category: true, amountKes: true, status: true, gender: true, dob: true,
            idNumber: true, tshirtSize: true, emergencyContactName: true, emergencyPhone: true, circuitId: true,
            registrationGroup: { select: { circuitId: true, teamName: true, account: { select: { phone: true, email: true } } } },
        },
    });
    const keyOf = (channel: 'sms' | 'email', riderId: string) => `${channel}:${type}:${riderId}:${day}`;
    const done = await queuedKeys(riders.flatMap(r => [keyOf('sms', r.id), keyOf('email', r.id)]));
    await together(riders, async ({ registrationGroup: entry, ...r }) => {
        // A rider with no phone or email of their own: whoever entered them.
        const own = r.phoneNumber || r.email;
        const phone = own ? r.phoneNumber : entry?.account?.phone;
        const email = own ? r.email : entry?.account?.email;
        const circuitId = entry?.circuitId ?? r.circuitId;
        if (phone && !done.has(keyOf('sms', r.id))) {
            const times = startTimes(mail, circuitId);
            const start = !times ? '' : circuitId === 'family' ? ` Starts from ${times.flagOff}.` : ` Call to riders ${times.callToRiders}, flag off ${times.flagOff}.`;
            await smsService.sendSMS([phone], `Hi ${r.firstName}, ${mail.name} ${when}! ${r.bibNumber ? `Your bib is ${r.bibNumber}.` : `Bib: ${bibText().toLowerCase()}.`}${start} ${close}`, { template: `sms:${type}`, dedupeKey: keyOf('sms', r.id), expiresAt });
        }
        if (email && !done.has(keyOf('email', r.id))) {
            await sendEmail(r.id, type, { ...r, email, circuitId, totalAmount: r.amountKes ?? 0, category: r.category || undefined, teamName: entry?.teamName || undefined }, { event: mail, dedupeKey: keyOf('email', r.id), expiresAt });
        }
    });
}

/** Everything due now; with `only: 'ride-day'` just the message for the morning of the ride. */
export async function runReminders({ now = new Date(), only }: { now?: Date; only?: 'ride-day' } = {}): Promise<void> {
    const event = await currentEvent(now);
    if (!event.date || !event.remindersOn) return;
    const today = dayOf(now);
    const daysLeft = Math.round(event.date.getTime() / DAY_MS) - today;
    if (daysLeft < 0) return;
    const mail = await mailEvent(event.year);

    // One kind that fails must not stop the others.
    const step = (name: string, run: () => Promise<void>) => run().catch(err => console.error(`[Reminders] ${name} failed:`, err));
    if (!only || daysLeft === 0) await step('riders', () => remindRiders(event, mail, daysLeft));
    if (only || daysLeft === 0) return;
    await step('payments', () => remindToPay(event, mail, today, now));
    await step('raffle', () => remindRaffleBuyers(event, mail, today, now));
}
