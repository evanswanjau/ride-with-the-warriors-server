/**
 * Shared look of every email: colours, building blocks and the base template
 * (services/emailService.ts sends them). The event's name, day, place and start times always come
 * from the Events page (mailEvent); an email about no event, such as a login code, names none.
 */
import { circuitsForYear, displayTime } from './circuits.js';
import { currentEvent, eventForYear } from './events.js';
import { websiteUrl } from '../utils/siteUrl.js';
import { SUPPORT_PHONE } from '../utils/support.js';

// --- CONFIGURATION & CONSTANTS ---

export const EMAIL_FROM = process.env.EMAIL_FROM || 'Ride With The Warriors <noreply@ride.airbornefraternity.org>';
export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'ridesupport@airbornefraternity.org';
export const WEBSITE_URL = websiteUrl();

/** The 2027 colours ("The Route"): the same values as the website's src/index.css. */
const C = {
  paper: '#eef0e4',
  ink: '#10281a',
  green: '#1f6b3a',
  logo: '#477537',      // edges and underlines on paper
  logoLight: '#8fd175', // the same on ink
  warn: '#e08a00',      // unpaid or still to do: a dot or an edge, never text
  white: '#ffffff',
  body: '#2c4433',
  muted: '#3f5745',
  sage: '#c9d3b6',
  line: '#b9c5a3',
  lineDark: '#24533a',
};

/** Many mail apps ignore web fonts, so each list ends in fonts that phones and computers have. */
const DISPLAY = "'Unbounded', 'Arial Black', 'Arial Bold', Arial, sans-serif";
const SANS = "'Public Sans', Arial, Helvetica, sans-serif";

// --- TYPES ---

export type EmailType =
  | 'confirmation'
  | 'raffle_payment_reminder_periodic'
  | 'payment_reminder_periodic'
  | 'reminder_7d'
  | 'reminder_1d'
  | 'reminder_day';

export interface RegistrationData {
  id: string;
  eventYear?: number;        // the current event when left out
  bibNumber?: string | null; // assigned once paid
  firstName: string;
  lastName: string;
  email: string;
  circuitId: string;
  totalAmount: number;
  status: string;
  teamName?: string;
  tshirtSize?: string | null;
  /** Whole KES this person paid; left out when it was free or someone else paid. */
  amountPaid?: number;
  /** A family entry: everyone on it, with their bibs. */
  family?: { name: string; bibNumber: string | null }[];
}

export interface RaffleTicketData {
  id: string;           // first (or only) ticket code, e.g. "AA001"
  ids: string[];        // all ticket codes in this purchase
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber?: string | null;
  quantity: number;     // number of tickets purchased in this batch
  totalAmount: number;  // KES total paid
  eventYear?: number;   // the raffle's event; the current one when left out
}

export interface EnquiryData {
  name: string;
  email: string;
  phone: string;
  subject: string;
  message: string;
}

// --- HELPERS ---

/** What an email says about the event it is for. */
export interface MailEvent {
  year: number;
  name: string;
  date: Date | null;
  location: string | null;
  /** Start time per circuit, "07:00". */
  starts: Record<string, string>;
  /** Name per circuit, "Blitz Circuit, 120 km" (never broken before "km"). */
  routes: Record<string, string>;
}

/** Circuit titles are stored in capitals: "BLITZ CIRCUIT" reads "Blitz Circuit". */
const readable = (title: string) => (title === title.toUpperCase() ? title.toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase()) : title);

/** The event of a year, or the current one. */
export async function mailEvent(year?: number): Promise<MailEvent> {
  const event = year === undefined ? await currentEvent() : await eventForYear(year);
  const circuits = await circuitsForYear(event.year);
  return {
    year: event.year, name: event.name, date: event.date, location: event.location,
    starts: Object.fromEntries(circuits.map(c => [c.slug, c.startTime])),
    routes: Object.fromEntries(circuits.map(c => [c.slug, `${readable(c.title)}, ${c.distanceKm}\u00a0km`])),
  };
}

/** The rider's whole bib ("7001-3"), or that it is still to come. */
export const bibText = (bib?: string | null): string => bib || 'Coming soon';

/** "Sunday 4 July 2027", as on the website. The ride day is a date at midnight UTC. */
const longDate = (date: Date) => date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(',', '');

/** The route's name; its short name when the event has no such circuit. HTML-safe. */
export const routeName = (event: MailEvent, circuitId: string): string => escapeHtml(event.routes[circuitId] ?? circuitId.toUpperCase());

/** The website's own map link (Contact page) for the usual venue, else a search for the place. Null without a place. */
export function mapUrl(location: string | null): string | null {
  if (!location?.trim()) return null;
  if (/ulinzi sports complex/i.test(location)) return 'https://maps.app.goo.gl/FqXgWrtojwBmY5GJA';
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location.trim())}`;
}

/** Riders are called half an hour before their circuit starts. Null when the circuit has no time. */
export function startTimes(event: MailEvent, circuitId: string): { callToRiders: string; flagOff: string } | null {
  const [h, m] = (event.starts[circuitId] ?? '').split(':').map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  const call = Math.max(0, h * 60 + m - 30);
  return { callToRiders: displayTime(`${Math.floor(call / 60)}:${String(call % 60).padStart(2, '0')}`), flagOff: displayTime(event.starts[circuitId]) };
}

// --- SHARED COMPONENTS ---
// Every email is built from these, so the look lives in this file only. Styles are inline and the
// layout is tables, because mail apps drop most else. Text arguments are HTML: escape what people typed.

const TABLE = 'role="presentation" border="0" cellpadding="0" cellspacing="0"';
const WRAP = 'word-wrap: break-word; overflow-wrap: anywhere; word-break: break-word;';
const LABEL = `font-family: ${SANS}; font-size: 13px; font-weight: 700; line-height: 1.35; letter-spacing: 0.05em; text-transform: uppercase;`;

/** The small line above a heading. `todo` puts the amber dot beside it. */
export function renderEyebrow(text: string, todo = false): string {
  const dot = todo
    ? `<span style="display: inline-block; width: 10px; height: 10px; margin-right: 8px; border-radius: 5px; background-color: ${C.warn};"></span>`
    : '';
  return `<p style="margin: 0 0 8px; ${LABEL} color: ${todo ? C.ink : C.green};">${dot}${text}</p>`;
}

export function renderHeading(text: string): string {
  return `<h2 class="heading" style="margin: 0 0 16px; font-family: ${DISPLAY}; font-size: 26px; font-weight: 900;
      letter-spacing: -0.035em; line-height: 1.15; text-transform: uppercase; color: ${C.ink}; ${WRAP}">${text}</h2>`;
}

export function renderText(text: string): string {
  return `<p style="margin: 0 0 18px; font-family: ${SANS}; font-size: 16px; line-height: 1.55; color: ${C.body}; ${WRAP}">${text}</p>`;
}

/** Closing lines: help, and what to do if this was not you. */
export function renderNote(text: string): string {
  return `<p style="margin: 22px 0 0; font-family: ${SANS}; font-size: 14px; line-height: 1.55; color: ${C.muted}; ${WRAP}">${text}</p>`;
}

/** The title of a block below it. */
export function renderLabel(text: string): string {
  return `<p style="margin: 26px 0 10px; ${LABEL} color: ${C.muted};">${text}</p>`;
}

export function renderLink(url: string, text: string): string {
  return `<a href="${url}" style="font-weight: 600; color: ${C.ink}; text-decoration: underline; text-decoration-color: ${C.logo}; text-decoration-thickness: 2px; text-underline-offset: 3px;">${text}</a>`;
}

export const phoneLink = (): string => `<span style="white-space: nowrap;">${renderLink(`tel:${SUPPORT_PHONE.replace(/ /g, '')}`, SUPPORT_PHONE)}</span>`;

/** "Call 0703 752 118 or email ridesupport@...": wherever help is offered. */
export const contactUs = (): string => `Call ${phoneLink()} or email ${renderLink(`mailto:${SUPPORT_EMAIL}`, SUPPORT_EMAIL)}`;

/** The website's dog-tag button: ink, with a green edge underneath and a punched hole. */
export function renderButton(url: string, text: string): string {
  return `
    <table ${TABLE} class="button" style="margin: 26px 0; border-collapse: separate;">
      <tr>
        <td bgcolor="${C.logo}" style="padding: 0 0 6px; background-color: ${C.logo}; border-radius: 16px;">
          <table ${TABLE} width="100%" style="border-collapse: separate;">
            <tr>
              <td align="center" bgcolor="${C.ink}" style="background-color: ${C.ink}; border-radius: 16px; mso-padding-alt: 18px 28px;">
                <a href="${url}" target="_blank" class="button-text"
                  style="display: block; padding: 20px 28px 20px 20px; font-family: ${DISPLAY}; font-size: 15px; font-weight: 700;
                    line-height: 1.3; letter-spacing: 0.04em; text-transform: uppercase; color: ${C.paper}; text-decoration: none;"><span
                  style="display: inline-block; width: 12px; height: 12px; margin-right: 12px; border-radius: 6px; background-color: ${C.paper};"></span>${text} &rarr;</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
}

/** A white card with an ink outline. `rows` are table rows. */
function renderCard(rows: string, edge?: string): string {
  return `
    <table ${TABLE} width="100%" bgcolor="${C.white}"
      style="margin: 0 0 22px; border-collapse: separate; background-color: ${C.white}; border: 2px solid ${C.ink};${edge ? ` border-bottom: 8px solid ${edge};` : ''} border-radius: 20px;">
      ${rows}
    </table>`;
}

/** The one number that matters. `todo` is for an amount not paid yet: amber edge, never green. */
export function renderIdBlock(label: string, value: string, sub?: string, todo = false): string {
  return renderCard(`
      <tr>
        <td style="padding: 20px 22px 18px;">
          <p style="margin: 0 0 8px; ${LABEL} color: ${C.muted};">${label}</p>
          <p class="number" style="margin: 0; font-family: ${DISPLAY}; font-size: 36px; font-weight: 900; line-height: 1.15;
            letter-spacing: -0.02em; color: ${todo ? C.ink : C.green};">${value}</p>
          ${sub ? `<p style="margin: 8px 0 0; font-family: ${SANS}; font-size: 14px; line-height: 1.45; color: ${C.muted};">${sub}</p>` : ''}
        </td>
      </tr>`, todo ? C.warn : C.logo);
}

type Cell = { label: string; value: string; /** Set in the wide font: a time, a code, an amount. */ big?: boolean };

const cellText = ({ label, value, big }: Cell) => `
          <p style="margin: 0 0 4px; ${LABEL} color: ${C.muted};">${label}</p>
          <p class="value" style="margin: 0; font-family: ${big ? DISPLAY : SANS}; font-size: 16px; font-weight: ${big ? 700 : 600}; line-height: 1.35; color: ${C.ink}; ${WRAP}">${value}</p>`;

/** Two to a row. */
function renderPairs(cells: Cell[]): string {
  let rows = '';
  for (let i = 0; i < cells.length; i += 2) {
    const under = i + 2 < cells.length ? ` border-bottom: 1px solid ${C.line};` : '';
    rows += `
      <tr>
        <td width="50%" valign="top" class="cell" style="padding: 12px 16px;${under} border-right: 1px solid ${C.line};">${cellText(cells[i])}
        </td>
        <td width="50%" valign="top" class="cell" style="padding: 12px 16px;${under}">${cells[i + 1] ? cellText(cells[i + 1]) : ''}
        </td>
      </tr>`;
  }
  return renderCard(rows);
}

/** Side by side; one under the other on a phone. */
export function renderFacts(cells: Cell[]): string {
  const width = Math.floor(100 / cells.length);
  return renderCard(`
      <tr>${cells.map((c, i) => `
        <td width="${width}%" valign="top" class="stack${i === cells.length - 1 ? ' last' : ''}" style="padding: 14px 16px;${i < cells.length - 1 ? ` border-right: 1px solid ${C.line};` : ''}">${cellText(c)}
        </td>`).join('')}
      </tr>`);
}

/** One label and value under another. `value` may hold a link; `long` keeps the line breaks people typed. */
export function renderFields(fields: { label: string; value: string; long?: boolean }[]): string {
  return renderCard(fields.map((f, i) => `
      <tr>
        <td style="padding: 12px 16px;${i < fields.length - 1 ? ` border-bottom: 1px solid ${C.line};` : ''}">
          <p style="margin: 0 0 4px; ${LABEL} color: ${C.muted};">${f.label}</p>
          <p style="margin: 0; font-family: ${SANS}; font-size: 16px; font-weight: ${f.long ? 400 : 600}; line-height: 1.5; color: ${C.ink}; ${WRAP}${f.long ? ' white-space: pre-wrap;' : ''}">${f.value}</p>
        </td>
      </tr>`).join(''));
}

/** Raffle codes, one to a row. */
export function renderCodes(codes: { label: string; code: string }[]): string {
  return renderCard(codes.map((c, i) => `
      <tr>
        <td style="padding: 12px 22px;${i < codes.length - 1 ? ` border-bottom: 1px solid ${C.line};` : ''}">
          <p style="margin: 0 0 2px; ${LABEL} color: ${C.muted};">${c.label}</p>
          <p style="margin: 0; font-family: ${DISPLAY}; font-size: 22px; font-weight: 900; line-height: 1.25; color: ${C.green};">${c.code}</p>
        </td>
      </tr>`).join(''), C.logo);
}

/** What the rider booked. The bib has its own block. `data` must already be escaped (escapeFields). */
export function renderEntryTable(data: RegistrationData, event: MailEvent): string {
  return renderPairs([
    { label: 'Name', value: `${data.firstName} ${data.lastName}` },
    { label: 'Route', value: routeName(event, data.circuitId) },
    ...(data.teamName ? [{ label: 'Team', value: data.teamName }] : []),
    ...(data.tshirtSize ? [{ label: 'Kit Size', value: data.tshirtSize }] : []),
    ...(data.amountPaid ? [{ label: 'Amount Paid', value: `KES ${data.amountPaid.toLocaleString('en-KE')}` }] : []),
  ]);
}

export function renderEventMeta(data: RegistrationData, event: MailEvent): string {
  const times = startTimes(event, data.circuitId);
  const time = (label: string, value?: string): Cell => ({ label, value: value ?? 'To be announced', big: value !== undefined });
  const place: Cell = { label: 'Location', value: escapeHtml(event.location || 'To be announced') };
  return renderFacts(data.circuitId === 'family'
    ? [time('Start From', times?.flagOff), place]
    : [time('Call to Riders', times?.callToRiders), time('Flag Off', times?.flagOff), place]);
}

export function renderChecklist(items: string[]): string {
  const rows = items.map((item, i) => {
    const under = i < items.length - 1 ? ` border-bottom: 1px solid ${C.line};` : '';
    return `
      <tr>
        <td width="20" valign="top" style="padding: 10px 0;${under} font-family: ${SANS}; font-size: 16px; font-weight: 700; line-height: 1.5; color: ${C.logo};">&#8212;</td>
        <td style="padding: 10px 0 10px 10px;${under} font-family: ${SANS}; font-size: 16px; line-height: 1.5; color: ${C.body};">${item}</td>
      </tr>`;
  }).join('');
  return `
    <table ${TABLE} width="100%" style="margin: 0 0 22px; border-collapse: separate;">
      ${rows}
    </table>`;
}

/** The bib of everyone on a family entry: the children have no email of their own. */
export function renderFamilyBibs(family: NonNullable<RegistrationData['family']>): string {
  const rows = family.map((r, i) => {
    const under = i < family.length - 1 ? ` border-bottom: 1px solid ${C.line};` : '';
    return `
      <tr>
        <td style="padding: 12px 8px 12px 16px;${under} font-family: ${SANS}; font-size: 16px; font-weight: 600; line-height: 1.35; color: ${C.ink}; ${WRAP}">${escapeHtml(r.name)}</td>
        <td align="right" style="padding: 12px 16px 12px 8px;${under} font-family: ${DISPLAY}; font-size: 18px; font-weight: 900; line-height: 1.35; white-space: nowrap; color: ${C.green};">${r.bibNumber ?? '—'}</td>
      </tr>`;
  }).join('');
  return renderLabel("Your family's bib numbers") + renderCard(rows);
}

function renderFooter(title: string): string {
  const link = (href: string, text: string) =>
    `<a href="${href}" style="font-family: ${SANS}; font-size: 14px; font-weight: 600; line-height: 1.5; color: ${C.logoLight}; text-decoration: none;">${text}</a>`;
  return `
          <tr>
            <td class="pad" bgcolor="${C.ink}" style="padding: 26px 34px 28px; background-color: ${C.ink}; border-radius: 0 0 17px 17px;">
              <p style="margin: 0 0 12px; font-family: ${DISPLAY}; font-size: 14px; font-weight: 700; line-height: 1.3; text-transform: uppercase; color: ${C.paper};">${title}</p>
              <table ${TABLE} style="margin: 0 0 14px;">
                <tr>
                  <td style="padding: 4px 16px 4px 0;">${link(`${WEBSITE_URL}/faqs`, 'FAQs')}</td>
                  <td style="padding: 4px 16px; border-left: 1px solid ${C.lineDark};">${link(WEBSITE_URL, 'Website')}</td>
                  <td style="padding: 4px 0 4px 16px; border-left: 1px solid ${C.lineDark};">${link(`mailto:${SUPPORT_EMAIL}`, 'Support')}</td>
                </tr>
              </table>
              <p style="margin: 0; font-family: ${SANS}; font-size: 13px; line-height: 1.5; color: ${C.sage};">&copy; Airborne Fraternity</p>
            </td>
          </tr>`;
}

// --- BASE TEMPLATE ---

/**
 * `content`, `title` and `preheaderText` are HTML: escape what people typed.
 * `why` is the line at the very end; the admin's own messages go to others too, so they leave it out.
 * `unsubscribeUrl` adds an "Unsubscribe" link there: news messages carry one.
 */
export function getEmailTemplate(content: string, title: string, preheaderText = '', event?: MailEvent, why = 'You received this because you registered, bought a ticket or contacted us.', unsubscribeUrl?: string): string {
  const heading = escapeHtml(event?.name ?? 'Ride With The Warriors');
  const when = event?.date ? longDate(event.date) : '';
  const line = escapeHtml([when, event?.location].filter(Boolean).join(' • '));
  const unsubscribe = unsubscribeUrl ? renderLink(escapeHtml(unsubscribeUrl), 'Unsubscribe') : '';
  const smallPrint = [why, unsubscribe].filter(Boolean).join(' ');
  // The fonts have a <style> of their own: a mail app that refuses @import drops only that one.
  // Outlook shows Times New Roman for a web font it does not have, so it is told what to use.
  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="x-apple-disable-message-reformatting">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${title}</title>
  <!--[if mso]>
  <noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
  <style>
    table, td, p, a { font-family: Arial, sans-serif !important; }
    h2, .number, .button-text { font-family: 'Arial Black', Arial, sans-serif !important; }
  </style>
  <![endif]-->
  <!--[if !mso]><!-->
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Public+Sans:wght@400;600;700&family=Unbounded:wght@700;900&display=swap');
  </style>
  <!--<![endif]-->
  <style>
    :root { color-scheme: light; supported-color-schemes: light; }
    @media only screen and (max-width: 600px) {
      .outer { padding: 16px 10px 28px !important; }
      .pad { padding-left: 20px !important; padding-right: 20px !important; }
      .heading { font-size: 21px !important; }
      .number { font-size: 27px !important; }
      .button { width: 100% !important; }
      .button-text { padding: 19px 12px !important; font-size: 13px !important; letter-spacing: 0 !important; }
      .cell { padding-left: 12px !important; padding-right: 8px !important; }
      .cell .value { font-size: 15px !important; }
      .stack { display: block !important; width: auto !important; border-right: 0 !important; border-bottom: 1px solid ${C.line} !important; }
      .last { border-bottom: 0 !important; }
    }
  </style>
</head>
<body bgcolor="${C.paper}" style="margin: 0; padding: 0; background-color: ${C.paper};">

  <div style="display:none;font-size:1px;max-height:0;overflow:hidden;opacity:0;">
    ${preheaderText}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;
  </div>

  <table ${TABLE} width="100%" bgcolor="${C.paper}" style="background-color: ${C.paper};">
    <tr>
      <td align="center" class="outer" style="padding: 32px 16px;">
        <!--[if mso]><table ${TABLE} width="600" align="center"><tr><td><![endif]-->
        <table ${TABLE} width="100%" bgcolor="${C.paper}"
          style="max-width: 600px; margin: 0 auto; border-collapse: separate; background-color: ${C.paper}; border: 2px solid ${C.ink}; border-radius: 20px;">

          <!-- Header -->
          <tr>
            <td class="pad" bgcolor="${C.ink}" style="padding: 30px 34px 26px; background-color: ${C.ink}; border-bottom: 6px solid ${C.logoLight}; border-radius: 17px 17px 0 0;">
              <p style="margin: 0 0 8px; ${LABEL} color: ${C.logoLight};">KDF Airborne Fraternity</p>
              <p class="heading" style="margin: 0; font-family: ${DISPLAY}; font-size: 26px; font-weight: 900;
                letter-spacing: -0.035em; line-height: 1.1; text-transform: uppercase; color: ${C.paper};">${heading}</p>
              ${line ? `<p style="margin: 12px 0 0; font-family: ${SANS}; font-size: 14px; line-height: 1.45; color: ${C.sage};">${line}</p>` : ''}
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td class="pad" style="padding: 32px 34px 34px; font-family: ${SANS}; color: ${C.ink};">
              ${content}
            </td>
          </tr>
${renderFooter(heading)}
        </table>
        ${smallPrint ? `<p style="max-width: 560px; margin: 16px auto 0; font-family: ${SANS}; font-size: 13px; line-height: 1.5; text-align: center; color: ${C.muted};">${smallPrint}</p>` : ''}
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 150);
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The same data with every text safe to put in HTML: names and teams are typed by anyone. */
export function escapeFields<T extends object>(data: T): T {
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'string' ? escapeHtml(v) : v])) as T;
}

/** Converts plain-text message to HTML with line breaks and clickable URLs. */

export function formatBulkEmailBody(plainText: string): string {
  const escaped = escapeHtml(plainText);
  const withBreaks = escaped.replace(/\r\n/g, '\n').replace(/\n/g, '<br>');

  return withBreaks.replace(
    /(https?:\/\/[^\s<>"']+)/gi,
    (url) => {
      let cleanUrl = url;
      let trailing = '';
      const trailingMatch = url.match(/([.,;:!?)]+)$/);
      if (trailingMatch) {
        cleanUrl = url.slice(0, -trailingMatch[1].length);
        trailing = trailingMatch[1];
      }
      return `${renderLink(cleanUrl, cleanUrl)}${trailing}`;
    }
  );
}
