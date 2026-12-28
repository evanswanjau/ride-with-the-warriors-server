/**
 * Bulk SMS and email from the admin's Communications page. planMessage() is the only reading of
 * who gets what: the number on the page, the preview and the real send all come from it, so they
 * can never be about different people.
 *
 * One address gets one text once. When a phone or an email repeats (a parent and three children),
 * it gets several messages only if the texts differ, because they use each rider's name or bib.
 */
import { together } from '../utils/together.js';
import { createHash } from 'crypto';
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { normalizeEmail, normalizePhone } from '../utils/identity.js';
import { listOf, type ListQuery } from './adminFilters.js';
import { sendBulkCustomEmail } from './emailService.js';
import { currentEvent, yearParam } from './events.js';
import { registrationWhere } from './registrations/adminList.js';
import { smsService } from './smsService.js';

export const MODES = ['sms', 'email', 'both'] as const;
export const GROUPS = ['cyclist', 'raffle', 'donor', 'notify', 'opening', 'custom', 'csv'] as const;
export type Mode = (typeof MODES)[number];
export type Group = (typeof GROUPS)[number];

export interface BulkRequest {
    mode: Mode;
    targetEntity: Group;
    /** all | paid | unpaid. For riders, `filters.status` wins over it. */
    targetStatus?: unknown;
    /** Riders only: the search and filters of the Registrations list, with the server's names. */
    filters?: ListQuery;
    /** Typed in, separated by commas or new lines. */
    customPhones?: unknown;
    customEmails?: unknown;
    csvRecipients?: unknown;
    message: string;
    subject: string;
    /** Only this event's riders, ticket buyers or donors; every year when absent. */
    year?: unknown;
}

interface Person {
    id: string;
    name: string;
    firstName: string;
    lastName: string;
    phone: string | null;
    email: string | null;
    /** What {bibNumber} becomes: a rider's bib, a buyer's ticket number. */
    number: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const NEWEST_LAST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/* ── Who ────────────────────────────────────────────────────────────── */

/** A rider with a place counts as paid: free entries and riders confirmed by hand too, as on Registrations. */
const RIDER_STATUS: Record<string, string> = { paid: 'PAID,COMPLEMENTARY,CONFIRMED', unpaid: 'UNPAID' };
const TICKET_STATUS: Record<string, string[]> = { paid: ['PAID'], unpaid: ['UNPAID'] };
const DONATION_STATUS: Record<string, string[]> = { paid: ['PAID'], unpaid: ['PENDING', 'FAILED'] };

/** The riders of a Registrations list. Cancelled riders are left out unless their status is asked for. */
function ridersWhere({ filters, targetStatus, year }: BulkRequest): Prisma.RegistrationWhereInput {
    const q: ListQuery = { ...filters, year: filters?.year ?? year };
    if (!listOf(q.status).length) q.status = RIDER_STATUS[text(targetStatus)] ?? '';
    const cancelledToo = listOf(q.status).includes('CANCELLED');
    return { AND: [registrationWhere(q), ...(cancelledToo ? [] : [{ status: { not: 'CANCELLED' as const } }])] };
}

const typedList = (v: unknown) => text(v).split(/[,;\t\r\n]+/).map(s => s.trim()).filter(Boolean);

async function chosenPeople(r: BulkRequest): Promise<Person[]> {
    const year = yearParam(r.year);
    const ofYear = year ? { eventYear: year } : {};

    if (r.targetEntity === 'cyclist') {
        const riders = await prisma.registration.findMany({
            where: ridersWhere(r), orderBy: NEWEST_LAST,
            select: { id: true, bibNumber: true, firstName: true, lastName: true, phoneNumber: true, email: true },
        });
        return riders.map(x => person(x.id, x.firstName, x.lastName, x.phoneNumber, x.email, x.bibNumber));
    }
    if (r.targetEntity === 'raffle') {
        const statuses = TICKET_STATUS[text(r.targetStatus)];
        const tickets = await prisma.raffleTicket.findMany({
            where: { ...ofYear, status: statuses ? { in: statuses } : { not: 'VOID' } }, orderBy: NEWEST_LAST,
            select: { id: true, ticketNumber: true, firstName: true, lastName: true, phoneNumber: true, email: true },
        });
        return tickets.map(x => person(x.id, x.firstName, x.lastName, x.phoneNumber, x.email, x.ticketNumber));
    }
    if (r.targetEntity === 'donor') {
        const statuses = DONATION_STATUS[text(r.targetStatus)];
        const donations = await prisma.donation.findMany({
            where: { ...ofYear, ...(statuses ? { status: { in: statuses } } : {}) }, orderBy: NEWEST_LAST,
            select: { id: true, name: true, email: true, phone: true },
        });
        return donations.map(x => {
            const [first = 'Donor', ...rest] = text(x.name).split(/\s+/).filter(Boolean);
            return person(x.id, first, rest.join(' '), x.phone, x.email);
        });
    }
    if (r.targetEntity === 'notify') return askedToBeTold(year ?? (await currentEvent()).year);
    if (r.targetEntity === 'opening') return openingPeople(year ?? (await currentEvent()).year);
    if (r.targetEntity === 'csv') {
        const rows = Array.isArray(r.csvRecipients) ? (r.csvRecipients as Record<string, unknown>[]) : [];
        return rows.map((x, i) => person(`csv-${i}`, text(x?.firstName) || 'Friend', text(x?.lastName), text(x?.phone), text(x?.email)));
    }
    // Typed numbers and emails are not pairs: each is someone of their own, shown as it was typed.
    return [
        ...(r.mode === 'email' ? [] : typedList(r.customPhones).map((phone, i) => ({ ...person(`phone-${i}`, 'Friend', '', phone, null), name: phone }))),
        ...(r.mode === 'sms' ? [] : typedList(r.customEmails).map((email, i) => ({ ...person(`email-${i}`, 'Friend', '', null, email), name: email }))),
    ];
}

/** People who asked to be told when registration for a year opens. */
async function askedToBeTold(year: number): Promise<Person[]> {
    const asked = await prisma.notifyInterest.findMany({ where: { eventYear: year }, orderBy: NEWEST_LAST });
    return asked.map(x => person(x.id, x.firstName || 'Friend', null, null, x.email));
}

/**
 * "Registration has opened": last year's riders and the people who asked, without anyone who has
 * entered this year already. One invitation per phone and per email, so a parent of three gets one.
 */
async function openingPeople(year: number): Promise<Person[]> {
    const contacts = { id: true, firstName: true, lastName: true, phoneNumber: true, email: true } as const;
    const active = { not: 'CANCELLED' as const };
    const [entered, before, asked] = await Promise.all([
        prisma.registration.findMany({ where: { eventYear: year, status: active }, select: contacts }),
        prisma.registration.findMany({ where: { eventYear: year - 1, status: active }, orderBy: NEWEST_LAST, select: contacts }),
        askedToBeTold(year),
    ]);
    const here = new Set(entered.flatMap(x => [smsNumber(x.phoneNumber), normalizeEmail(x.email)]).filter(Boolean));
    const seen = new Set<string | null>();
    const people: Person[] = [];
    for (const p of [...before.map(x => person(x.id, x.firstName, x.lastName, x.phoneNumber, x.email)), ...asked]) {
        const [phone, email] = [smsNumber(p.phone), normalizeEmail(p.email)];
        if (here.has(phone) || here.has(email)) continue;
        const fresh = { ...p, phone: phone && !seen.has(phone) ? phone : null, email: email && !seen.has(email) ? email : null };
        if (!fresh.phone && !fresh.email && (phone || email)) continue;
        seen.add(phone).add(email);
        people.push(fresh);
    }
    return people;
}

function person(id: string, first: string | null, last: string | null, phone: string | null, email: string | null, number?: string | null): Person {
    const [firstName, lastName] = [text(first), text(last)];
    return { id, name: `${firstName} ${lastName}`.trim(), firstName, lastName, phone, email, number: number ?? '' };
}

/** A number an SMS can go to: a Kenyan mobile, or a whole number of another country. Null for anything else. */
function smsNumber(raw: string | null): string | null {
    const kenyan = normalizePhone(raw);
    if (kenyan) return kenyan;
    const digits = (raw ?? '').replace(/\D/g, '');
    return digits.length >= 10 && !/^(0|254)/.test(digits) ? digits : null;
}

/* ── What ───────────────────────────────────────────────────────────── */

const PLACEHOLDER = /\{\s*(firstName|lastName|bibNumber)\s*\}/gi;

function fill(template: string, p: Person): string {
    const words: Record<string, string> = { firstname: p.firstName, lastname: p.lastName, bibnumber: p.number };
    return template.replace(PLACEHOLDER, (_all, name: string) => words[name.toLowerCase()]);
}

interface Receiver { person: Person; phone: string | null; email: string | null; subject: string; text: string }

/** Who gets which message, by which channel. Nothing is sent. */
export async function planMessage(r: BulkRequest) {
    const people = await chosenPeople(r);
    const usesNumber = /\{\s*bibNumber\s*\}/i.test(`${r.subject}${r.message}`);
    const sms: { to: string; text: string }[] = [];
    const emails: { to: string; subject: string; text: string }[] = [];
    const receivers: Receiver[] = [];
    const unreachable: Person[] = [];
    const seen = new Set<string>();
    const first = (...parts: string[]) => {
        const key = JSON.stringify(parts);
        return seen.has(key) ? false : !!seen.add(key);
    };

    for (const p of people) {
        const phone = r.mode === 'email' ? null : smsNumber(p.phone);
        const email = r.mode === 'sms' ? null : normalizeEmail(p.email);
        if (!phone && !email) { unreachable.push(p); continue; }

        const message = fill(r.message, p);
        const subject = fill(r.subject, p);
        const bySms = !!phone && first('sms', phone, message);
        const byEmail = !!email && first('email', email, subject, message);
        if (bySms) sms.push({ to: phone, text: message });
        if (byEmail) emails.push({ to: email, subject, text: message });
        if (bySms || byEmail) receivers.push({ person: p, phone: bySms ? phone : null, email: byEmail ? email : null, subject, text: message });
    }

    return {
        sms, emails, receivers,
        /** Fingerprint of every message: a send with an older one is refused, so nobody new slips in after the preview. */
        check: createHash('sha256').update(JSON.stringify([sms, emails])).digest('hex'),
        numbers: {
            /** People who get at least one message. */
            recipientsCount: receivers.length,
            smsCount: sms.length,
            emailCount: emails.length,
            /** Riders, tickets or donations chosen, before leaving anyone out. */
            chosenCount: people.length,
            /** Same phone or email as someone already in the list, with the same text. */
            repeatedCount: people.length - unreachable.length - receivers.length,
            unreachableCount: unreachable.length,
            unreachable: unreachable.slice(0, 5).map(({ id, name }) => ({ id, name })),
            /** The message uses {bibNumber}, and these have none. */
            noNumberCount: usesNumber ? receivers.filter(x => !x.person.number).length : 0,
        },
    };
}
export type MessagePlan = Awaited<ReturnType<typeof planMessage>>;

/* ── Send ───────────────────────────────────────────────────────────── */

/**
 * Queues every message of a plan. `sendId` comes from its preview: sending the same preview again
 * (a second click, a retry after a lost connection) queues only what is missing.
 */
export async function sendPlan({ sms, emails }: MessagePlan, sendId: string) {
    const keyOf = (channel: string, parts: string[]) => `bulk:${sendId}:${channel}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;
    const smsStats = { success: 0, failed: 0 };
    await together(sms, async (m) => {
        const result = await smsService.sendSMS([m.to], m.text, { template: 'sms:bulk', dedupeKey: keyOf('sms', [m.to, m.text]) });
        smsStats.success += result.successCount;
        smsStats.failed += result.failedCount;
    });
    const mail = await sendBulkCustomEmail(emails.map(m => ({ email: m.to, subject: m.subject, message: m.text, dedupeKey: keyOf('email', [m.to, m.subject, m.text]) })));
    return { smsStats, emailStats: { success: mail.successCount, failed: mail.failedCount } };
}
