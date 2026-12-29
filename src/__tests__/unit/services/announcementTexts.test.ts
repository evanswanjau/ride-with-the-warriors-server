/** The 2027 announcements say what was approved (docs/redesign-2027/MESSAGES-2027.md), word for word. */
import { describe, it, expect } from 'vitest';
import { announcementEmail, announcementSms, type AnnouncementFacts, type AnnouncementKind } from '../../../services/announcementTexts.js';
import { getEmailTemplate } from '../../../services/emailLayout.js';
import { websiteUrl } from '../../../utils/siteUrl.js';

const facts: AnnouncementFacts = {
    event: { year: 2027, name: 'Ride With The Warriors 2027', date: new Date('2027-05-09T00:00:00Z'), location: "Ulinzi Sports Complex, Lang'ata", starts: {}, routes: {} },
    closesAt: new Date('2027-04-09T21:00:00Z'),
    riderCap: 2000,
    placesLeft: 400,
};
const KINDS: AnnouncementKind[] = ['opening', 'fewPlaces', 'lastWeek', 'thanks'];
const UNSUB = 'https://api.example/u/abc123';
const LINK = 'https://x.example/s/abc';
const STOP = 'https://x.example/u/xyz';
const site = websiteUrl();

const email = (kind: AnnouncementKind, f = facts, name = 'Jane') => announcementEmail(kind, name, f, UNSUB);
const sms = (kind: AnnouncementKind, f = facts, name = 'Jane', link = LINK, stop = STOP) => announcementSms(kind, name, f, link, stop);
/** What a reader sees of the email's own content. */
const words = (html: string) => html.replace(/<!--[\s\S]*?-->|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'").replace(/\s+/g, ' ').replace(/ ([,.])/g, '$1');
const preheader = (html: string) => words(/<div style="display:none[^>]*>([\s\S]*?)&nbsp;/.exec(html)![1]).trim();

const BEEN_IN_TOUCH = `You received this because you have been in touch with Ride With The Warriors before.
Unsubscribe: ${UNSUB}`;

const FEW_PLACES_REST = `When: Sunday 9 May 2027
Where: Ulinzi Sports Complex, Lang'ata

Your place is confirmed only when you have paid. If you have started an entry, log in and finish it.

Register now: ${site}/register

${BEEN_IN_TOUCH}`;

const EMAILS: Record<AnnouncementKind, { subject: string; heading: string; preheader: string; text: string }> = {
    opening: {
        subject: 'We are back: registration for RWTW 2027 is open',
        heading: 'We are back, Jane.',
        preheader: 'Registration for Ride With The Warriors 2027 is open.',
        text: `We are back, Jane.

Registration for Ride With The Warriors 2027 is open.

This year we are Riding for the Warrior Within, to raise awareness of soldiers' mental health.

When: Sunday 9 May 2027
Where: Ulinzi Sports Complex, Lang'ata
Places: 2,000 riders

Pick your ride:

- Blitz Circuit, 120 km, competitive
- Recon Circuit, 60 km, competitive
- Corporate Challenge, 30 km, non-competitive
- Family Fun Ride, 5 km, for all the family

Registration closes on 9 April.

Register now: ${site}/register

Not riding this year? You can still support the cause.

Donate: ${site}/donate

${BEEN_IN_TOUCH}`,
    },
    fewPlaces: {
        subject: 'Only 400 places left for RWTW 2027',
        heading: '400 places left, Jane.',
        preheader: 'Ride With The Warriors 2027 is filling up.',
        text: `400 places left, Jane.

Ride With The Warriors 2027 is filling up. When all 2,000 places are taken, registration closes.

${FEW_PLACES_REST}`,
    },
    lastWeek: {
        subject: 'One week left to register for RWTW 2027',
        heading: 'One week left, Jane.',
        preheader: 'Registration for Ride With The Warriors 2027 closes on Friday 9 April.',
        text: `One week left, Jane.

Registration for Ride With The Warriors 2027 closes on Friday 9 April.

${FEW_PLACES_REST}`,
    },
    thanks: {
        subject: 'Thank you for riding with us',
        heading: 'Thank you, Jane.',
        preheader: 'Thank you for being part of Ride With The Warriors 2027.',
        text: `Thank you, Jane.

Thank you for being part of Ride With The Warriors 2027. You helped raise awareness of soldiers' mental health.

The results and photos are ready:

See the results: ${site}/results

See the photos: ${site}/gallery

How was your day? Tell us what went well and what we should do better next year. It takes a few minutes.

Give feedback: ${site}/feedback

See you in 2028.

You received this because you registered for Ride With The Warriors 2027.
Unsubscribe: ${UNSUB}`,
    },
};

const SMS: Record<AnnouncementKind, string> = {
    opening: `Hi Jane, we are back! Registration for Ride With The Warriors 2027 is open. Sunday 9 May, Ulinzi Sports Complex. Only 2,000 places. Register: ${LINK} Stop: ${STOP}`,
    fewPlaces: `Hi Jane, only 400 places left for Ride With The Warriors on Sunday 9 May. Register and pay to keep yours: ${LINK} Stop: ${STOP}`,
    lastWeek: `Hi Jane, one week left to register for Ride With The Warriors on Sunday 9 May. Registration closes on Friday 9 April: ${LINK} Stop: ${STOP}`,
    thanks: `Hi Jane, thank you for riding with the Warriors! See the results and photos, and tell us how it was: ${LINK} Stop: ${STOP}`,
};

describe.each(KINDS)('the %s email', kind => {
    const { subject, html, text } = email(kind);

    it('has the approved subject, heading and words', () => {
        expect(subject).toBe(EMAILS[kind].subject);
        expect(words(html)).toContain(EMAILS[kind].heading);
        expect(text).toBe(EMAILS[kind].text);
        expect(preheader(html)).toBe(EMAILS[kind].preheader);
    });

    it('shows the same words, in the same order, in the html', () => {
        const seen = words(html);
        let from = seen.indexOf(EMAILS[kind].heading);
        for (const line of text.split('\n').filter(Boolean)) {
            // A button shows its label only; a list line has a dash of its own.
            const shown = line.replace(/:? https?:\/\/\S+$/, '').replace(/^- /, '');
            const at = seen.indexOf(shown, from);
            expect(at, shown).toBeGreaterThanOrEqual(from);
            from = at + shown.length;
        }
    });

    it('carries every link, and unsubscribe', () => {
        const links = [...text.matchAll(/https?:\/\/\S+/g)].map(m => m[0]);
        expect(links).toContain(UNSUB);
        for (const link of links) expect(html).toContain(`href="${link}"`);
    });
});

describe.each(KINDS)('the %s SMS', kind => {
    it('is the approved text', () => expect(sms(kind)).toBe(SMS[kind]));

    it('fits two SMS, in plain ASCII', () => {
        const long = sms(kind, facts, 'Christophe', `https://x.example/${'a'.repeat(52)}`, `https://x.example/${'b'.repeat(32)}`);
        expect(long.length).toBeLessThanOrEqual(306);
        expect(sms(kind, { ...facts, event: { ...facts.event, location: 'Uwanja wa Ndégé, Lang’ata' } }, 'Zoë 🚴')).toMatch(/^[\x20-\x7e]+$/);
    });
});

describe('what the messages leave out and keep safe', () => {
    it('never mentions the raffle', () => {
        for (const kind of KINDS) {
            const { subject, html, text } = email(kind);
            for (const part of [subject, html, text, sms(kind)]) expect(part).not.toMatch(/raffle/i);
        }
    });

    it('escapes a name typed as html', () => {
        for (const kind of KINDS) {
            const { html } = email(kind, facts, '<b>Ann</b>');
            expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
            expect(html).not.toContain('<b>Ann');
        }
    });

    it('reduces accents in an SMS name, and calls a name with nothing left Friend', () => {
        expect(sms('thanks', facts, 'Zoë')).toMatch(/^Hi Zoe,/);
        expect(sms('thanks', facts, '李')).toMatch(/^Hi Friend,/);
    });

    it('keeps apostrophes and dashes of an SMS as plain ones', () => {
        expect(sms('thanks', facts, 'Ng\u2019ang\u2018a')).toMatch(/^Hi Ng'ang'a,/);
        const at = (location: string) => sms('opening', { ...facts, event: { ...facts.event, location } });
        expect(at('Lang\u2019ata \u2013 Gate\u20142')).toContain(", Lang'ata - Gate-2.");
        expect(at('The \u201cHangar\u201d')).toContain(", The 'Hangar'.");
    });

    it('takes the closing day from closesAt, one minute before, in Kenya', () => {
        const opening = email('opening').html;
        expect(opening).toContain('Registration closes on 9 April.');
        expect(opening).not.toContain('or earlier');
        expect(email('opening', { ...facts, closesAt: new Date('2027-04-09T21:01:00Z') }).text).toContain('closes on 10 April.');
    });

    it('leaves the closing sentence out without a closing time', () => {
        const none = { ...facts, closesAt: null };
        expect(email('opening', none).html).not.toContain('closes');
        const last = email('lastWeek', none);
        expect(last.html).not.toContain('closes');
        expect(preheader(last.html)).toBe('Your place is confirmed only when you have paid.');
        expect(sms('lastWeek', none)).toBe(`Hi Jane, one week left to register for Ride With The Warriors on Sunday 9 May: ${LINK} Stop: ${STOP}`);
    });

    it('leaves out what needs a date or a place that is missing', () => {
        const bare = { ...facts, event: { ...facts.event, date: null, location: null } };
        for (const kind of KINDS) expect(email(kind, bare).text).not.toMatch(/When:|Where:|null|undefined/);
        expect(sms('opening', bare)).toBe(`Hi Jane, we are back! Registration for Ride With The Warriors 2027 is open. Only 2,000 places. Register: ${LINK} Stop: ${STOP}`);
        expect(sms('fewPlaces', bare)).toBe(`Hi Jane, only 400 places left for Ride With The Warriors. Register and pay to keep yours: ${LINK} Stop: ${STOP}`);
        expect(sms('opening', { ...facts, event: { ...facts.event, date: null } })).toContain('is open. Ulinzi Sports Complex. Only');
    });

    it('leaves out what needs a rider limit when there is none', () => {
        const free = { ...facts, riderCap: null, placesLeft: null };
        for (const kind of KINDS) expect(`${email(kind, free).text} ${sms(kind, free)}`).not.toMatch(/2,000|Places:|places left|null|undefined/);
        const few = email('fewPlaces', free);
        expect(few.subject).toBe('Ride With The Warriors 2027');
        expect(few.text.startsWith('Ride With The Warriors 2027 is filling up.\n\nWhen:')).toBe(true);
        expect(sms('fewPlaces', free)).toBe(`Hi Jane, register and pay to keep yours: ${LINK} Stop: ${STOP}`);
    });
});

describe('the unsubscribe link of the shared template', () => {
    it('is not there unless asked for', () => {
        expect(getEmailTemplate('', 'T')).not.toContain('Unsubscribe');
    });

    it('follows the why line, or stands alone without one', () => {
        expect(words(getEmailTemplate('', 'T', '', undefined, 'Because.', UNSUB))).toContain('Because. Unsubscribe');
        const alone = getEmailTemplate('', 'T', '', undefined, '', UNSUB);
        expect(alone).toContain(`href="${UNSUB}"`);
        expect(alone).not.toContain('You received this');
    });
});
