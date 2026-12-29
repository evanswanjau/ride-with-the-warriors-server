/**
 * The words of the 2027 announcements, as approved in docs/redesign-2027/MESSAGES-2027.md.
 * Only text is built here; nothing is sent. The date, place, rider limit, closing day and places left
 * come from the event. A sentence whose fact is missing is left out.
 */
import { escapeHtml, getEmailTemplate, renderButton, renderChecklist, renderHeading, renderText, type MailEvent } from './emailLayout.js';
import { websiteUrl } from '../utils/siteUrl.js';

export type AnnouncementKind = 'opening' | 'fewPlaces' | 'lastWeek' | 'thanks';
export type AnnouncementFacts = { event: MailEvent; closesAt: Date | null; riderCap: number | null; placesLeft: number | null };

/** One piece of an email, as HTML and as plain text. */
type Block = { html: string; text: string };

const ROUTES: [name: string, rest: string][] = [
    ['Blitz Circuit', '120 km, competitive'],
    ['Recon Circuit', '60 km, competitive'],
    ['Corporate Challenge', '30 km, non-competitive'],
    ['Family Fun Ride', '5 km, for all the family'],
];

const count = (n: number) => n.toLocaleString('en-US');

const dateText = (date: Date, timeZone: string, parts: Intl.DateTimeFormatOptions) =>
    date.toLocaleDateString('en-GB', { ...parts, day: 'numeric', month: 'long', timeZone }).replace(',', '');

/** The ride day is stored as midnight UTC: "Sunday 9 May". */
const rideDay = (date: Date, year?: 'numeric') => dateText(date, 'UTC', { weekday: 'long', year });

/** The last day to register, in Kenya: midnight at the start of 10 April reads "9 April". */
const closingDay = (closesAt: Date, weekday?: 'long') => dateText(new Date(closesAt.getTime() - 60_000), 'Africa/Nairobi', { weekday });

const paragraph = (text: string): Block => ({ html: renderText(escapeHtml(text)), text });

const heading = (text: string): Block => ({ html: renderHeading(escapeHtml(text)), text });

const button = (label: string, path: string): Block => {
    const url = `${websiteUrl()}${path}`;
    return { html: renderButton(url, label), text: `${label}: ${url}` };
};

/** "When: ..." lines, one under another. */
function details(rows: [label: string, value: string | false | null | undefined][]): Block | null {
    const known = rows.filter((row): row is [string, string] => !!row[1]);
    if (!known.length) return null;
    return {
        html: renderText(known.map(([label, value]) => `<strong>${label}:</strong> ${escapeHtml(value)}`).join('<br>')),
        text: known.map(([label, value]) => `${label}: ${value}`).join('\n'),
    };
}

const routeList: Block = {
    html: renderChecklist(ROUTES.map(([name, rest]) => `<strong>${name}</strong>, ${rest}`)),
    text: ROUTES.map(([name, rest]) => `- ${name}, ${rest}`).join('\n'),
};

type Draft = {
    subject: string;
    /** Missing only when it would need a number we do not have. */
    title?: string;
    /** The first sentence of the body. */
    preheader: string;
    blocks: (Block | null)[];
};

const whenAndWhere = ({ event }: AnnouncementFacts): [string, string | null][] => [
    ['When', event.date && rideDay(event.date, 'numeric')],
    ['Where', event.location],
];

function opening(firstName: string, facts: AnnouncementFacts): Draft {
    const { event, closesAt, riderCap } = facts;
    const first = `Registration for Ride With The Warriors ${event.year} is open.`;
    return {
        subject: `We are back: registration for RWTW ${event.year} is open`,
        title: `We are back, ${firstName}.`,
        preheader: first,
        blocks: [
            paragraph(first),
            paragraph("This year we are Riding for the Warrior Within, to raise awareness of soldiers' mental health."),
            details([...whenAndWhere(facts), ['Places', riderCap !== null && `${count(riderCap)} riders`]]),
            paragraph('Pick your ride:'),
            routeList,
            closesAt && paragraph(`Registration closes on ${closingDay(closesAt)}.`),
            button('Register now', '/register'),
            paragraph('Not riding this year? You can still support the cause.'),
            button('Donate', '/donate'),
        ],
    };
}

/** What "few places left" and "one week left" share, after their first paragraph. */
const registerRest = (facts: AnnouncementFacts): (Block | null)[] => [
    details(whenAndWhere(facts)),
    paragraph('Your place is confirmed only when you have paid. If you have started an entry, log in and finish it.'),
    button('Register now', '/register'),
];

function fewPlaces(firstName: string, facts: AnnouncementFacts): Draft {
    const { event, riderCap, placesLeft } = facts;
    const left = placesLeft === null ? null : count(placesLeft);
    const first = `Ride With The Warriors ${event.year} is filling up.`;
    const full = riderCap === null ? '' : ` When all ${count(riderCap)} places are taken, registration closes.`;
    return {
        subject: left === null ? event.name : `Only ${left} places left for RWTW ${event.year}`,
        title: left === null ? undefined : `${left} places left, ${firstName}.`,
        preheader: first,
        blocks: [paragraph(`${first}${full}`), ...registerRest(facts)],
    };
}

function lastWeek(firstName: string, facts: AnnouncementFacts): Draft {
    const { event, closesAt } = facts;
    const closes = closesAt && `Registration for Ride With The Warriors ${event.year} closes on ${closingDay(closesAt, 'long')}.`;
    return {
        subject: `One week left to register for RWTW ${event.year}`,
        title: `One week left, ${firstName}.`,
        preheader: closes || 'Your place is confirmed only when you have paid.',
        blocks: [closes ? paragraph(closes) : null, ...registerRest(facts)],
    };
}

function thanks(firstName: string, { event }: AnnouncementFacts): Draft {
    const first = `Thank you for being part of Ride With The Warriors ${event.year}.`;
    return {
        subject: 'Thank you for riding with us',
        title: `Thank you, ${firstName}.`,
        preheader: first,
        blocks: [
            paragraph(`${first} You helped raise awareness of soldiers' mental health.`),
            paragraph('The results and photos are ready:'),
            button('See the results', '/results'),
            button('See the photos', '/gallery'),
            paragraph('How was your day? Tell us what went well and what we should do better next year. It takes a few minutes.'),
            button('Give feedback', '/feedback'),
            paragraph(`See you in ${event.year + 1}.`),
        ],
    };
}

const DRAFTS: Record<AnnouncementKind, (firstName: string, facts: AnnouncementFacts) => Draft> = { opening, fewPlaces, lastWeek, thanks };

/** The small print: why this person gets it. */
const why = (kind: AnnouncementKind, year: number) => (kind === 'thanks'
    ? `You received this because you registered for Ride With The Warriors ${year}.`
    : 'You received this because you have been in touch with Ride With The Warriors before.');

export function announcementEmail(kind: AnnouncementKind, firstName: string, facts: AnnouncementFacts, unsubscribeUrl: string): { subject: string; html: string; text: string } {
    const { subject, title, preheader, blocks } = DRAFTS[kind](firstName, facts);
    const body = [title ? heading(title) : null, ...blocks].filter((block): block is Block => !!block);
    const reason = why(kind, facts.event.year);
    return {
        subject,
        html: getEmailTemplate(body.map(block => block.html).join(''), escapeHtml(subject), escapeHtml(preheader), facts.event, reason, unsubscribeUrl),
        text: [...body.map(block => block.text), `${reason}\nUnsubscribe: ${unsubscribeUrl}`].join('\n\n'),
    };
}

/** Plain ASCII, so an SMS stays short: "Zoë" becomes "Zoe", and curly quotes and long dashes become plain ones. */
const ascii = (text: string) => text.replace(/[‘’ʼ“”]/g, "'").replace(/[–—]/g, '-').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').trim();

export function announcementSms(kind: AnnouncementKind, firstName: string, facts: AnnouncementFacts, link: string, stopLink: string): string {
    const { event, closesAt, riderCap, placesLeft } = facts;
    const day = event.date && rideDay(event.date);
    const onDay = day ? ` on ${day}` : '';
    const stop = ` Stop: ${stopLink}`;
    const hi = `Hi ${ascii(firstName) || 'Friend'},`;
    switch (kind) {
        case 'opening': {
            // The place without its town: "Ulinzi Sports Complex".
            const where = [day, ascii(event.location?.split(',')[0] ?? '')].filter(Boolean).join(', ');
            const places = riderCap === null ? '' : ` Only ${count(riderCap)} places.`;
            return `${hi} we are back! Registration for Ride With The Warriors ${event.year} is open.${where && ` ${where}.`}${places} Register: ${link}${stop}`;
        }
        case 'fewPlaces':
            return placesLeft === null
                ? `${hi} register and pay to keep yours: ${link}${stop}`
                : `${hi} only ${count(placesLeft)} places left for Ride With The Warriors${onDay}. Register and pay to keep yours: ${link}${stop}`;
        case 'lastWeek': {
            const closes = closesAt ? `. Registration closes on ${closingDay(closesAt, 'long')}` : '';
            return `${hi} one week left to register for Ride With The Warriors${onDay}${closes}: ${link}${stop}`;
        }
        case 'thanks':
            return `${hi} thank you for riding with the Warriors! See the results and photos, and tell us how it was: ${link}${stop}`;
    }
}
