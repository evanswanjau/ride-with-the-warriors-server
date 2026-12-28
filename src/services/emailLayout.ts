/**
 * Shared look of every email: colours, building blocks and the base template
 * (services/emailService.ts sends them). The event's name, day, place and start times always come
 * from the Events page (mailEvent); an email about no event, such as a login code, names none.
 */
import { calculateAge } from './pricing.js';
import { circuitsForYear, displayTime } from './circuits.js';
import { currentEvent, eventForYear } from './events.js';
import { websiteUrl } from '../utils/siteUrl.js';

// --- CONFIGURATION & CONSTANTS ---

export const EMAIL_FROM = process.env.EMAIL_FROM || 'Ride With The Warriors <noreply@ride.airbornefraternity.org>';
export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'ridesupport@airbornefraternity.org';
export const WEBSITE_URL = websiteUrl();

export const C = {
  bg: '#f5f2eb',
  surface: '#ffffff',
  header: '#0d1a0d',
  primary: '#2d6a2d',
  primaryLight: '#4caf50',
  textMain: '#111111',
  textMuted: '#555555',
  border: '#d8d4cc',
  borderLight: '#e8e5dd',
  errorBorder: '#dc2626',
  errorBg: '#fff5f5',
  errorText: '#7f1d1d',
};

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
  category?: string;
  teamName?: string;
  gender?: string | null;
  dob?: string | null;
  idNumber?: string | null;
  tshirtSize?: string | null;
  emergencyContactName?: string | null;
  emergencyPhone?: string | null;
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
}

/** The event of a year, or the current one. */
export async function mailEvent(year?: number): Promise<MailEvent> {
  const event = year === undefined ? await currentEvent() : await eventForYear(year);
  const circuits = await circuitsForYear(event.year);
  return { year: event.year, name: event.name, date: event.date, location: event.location, starts: Object.fromEntries(circuits.map(c => [c.slug, c.startTime])) };
}

/** The rider's whole bib ("7001-3"), or that it is still to come. */
export const bibText = (bib?: string | null): string => bib || 'Coming soon';

/** "Sunday, July 4, 2027". The ride day is a date at midnight UTC. */
const longDate = (date: Date) => date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** Riders are called half an hour before their circuit starts. Null when the circuit has no time. */
export function startTimes(event: MailEvent, circuitId: string): { callToRiders: string; flagOff: string } | null {
  const [h, m] = (event.starts[circuitId] ?? '').split(':').map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  const call = Math.max(0, h * 60 + m - 30);
  return { callToRiders: displayTime(`${Math.floor(call / 60)}:${String(call % 60).padStart(2, '0')}`), flagOff: displayTime(event.starts[circuitId]) };
}

// --- SHARED COMPONENTS ---

export function renderButton(url: string, text: string, danger = false): string {
  const bg = danger ? C.errorBorder : C.primary;
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 28px 0;">
      <tr>
        <td style="background: ${bg};">
          <a href="${url}" target="_blank"
            style="display: inline-block; padding: 14px 36px;
              font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
              font-size: 15px; font-weight: 800; letter-spacing: 0.12em; text-transform: uppercase;
              color: #ffffff; text-decoration: none;">
            ${text} &rarr;
          </a>
        </td>
      </tr>
    </table>`;
}

export function renderIdBlock(label: string, value: string, sub?: string, danger = false): string {
  const borderColor = danger ? C.errorBorder : C.primary;
  const bg = danger ? C.errorBg : '#f0f7f0';
  const valColor = danger ? C.errorText : C.primary;
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 24px 0;">
      <tr>
        <td style="background: ${bg}; border: 1px solid ${borderColor}; border-left: 4px solid ${borderColor}; padding: 22px 26px;">
          <p style="margin: 0 0 6px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.22em; text-transform: uppercase; color: ${C.textMuted};">
            ${label}
          </p>
          <p style="margin: 0; font-family: 'Courier New', monospace; font-size: 34px; font-weight: 700;
            letter-spacing: 0.04em; color: ${valColor}; line-height: 1;">
            ${value}
          </p>
          ${sub ? `<p style="margin: 8px 0 0; font-size: 13px; color: ${C.textMuted};">${sub}</p>` : ''}
        </td>
      </tr>
    </table>`;
}

/** `data` must already be escaped (escapeFields). */
export function renderDetailsTable(data: RegistrationData, event: MailEvent): string {
  const ageValue = data.dob ? calculateAge(data.dob, event.date ?? undefined) : '—';

  const items = [
    { label: 'Name', value: `${data.firstName} ${data.lastName}` },
    { label: 'Gender', value: data.gender || '—' },
    { label: 'Circuit', value: data.circuitId.toUpperCase() },
    { label: 'Category', value: data.category || 'Individual' },
    { label: 'Age on ride day', value: ageValue !== null ? ageValue.toString() : '—' },
    { label: 'ID Number', value: data.idNumber || '—' },
    { label: 'Team', value: data.teamName || (data.family ? 'Family' : 'Individual') },
    { label: 'Kit Size', value: data.tshirtSize || '—' },
    { label: 'Emergency', value: data.emergencyContactName || '—' },
    { label: 'Tel', value: data.emergencyPhone || '—' },
  ];

  let rows = '';
  for (let i = 0; i < items.length; i += 2) {
    const a = items[i];
    const b = items[i + 1];
    rows += `
      <tr>
        <td width="50%" style="padding: 11px 14px; border-bottom: 1px solid ${C.borderLight}; border-right: 1px solid ${C.borderLight};">
          <p style="margin: 0 0 3px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">${a.label}</p>
          <p style="margin: 0; font-size: 14px; font-weight: 600; color: ${C.textMain};">${a.value}</p>
        </td>
        ${b
        ? `<td width="50%" style="padding: 11px 14px; border-bottom: 1px solid ${C.borderLight};">
              <p style="margin: 0 0 3px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
                font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">${b.label}</p>
              <p style="margin: 0; font-size: 14px; font-weight: 600; color: ${C.textMain};">${b.value}</p>
            </td>`
        : `<td width="50%" style="border-bottom: 1px solid ${C.borderLight};"></td>`}
      </tr>`;
  }

  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%"
      style="margin: 24px 0; border: 1px solid ${C.border};">
      ${rows}
    </table>`;
}

export function renderEventMeta(data: RegistrationData, event: MailEvent): string {
  const times = startTimes(event, data.circuitId) ?? { callToRiders: 'To be announced', flagOff: 'To be announced' };
  const place = escapeHtml(event.location || 'To be announced');
  const isFamily = data.circuitId === 'family';

  if (isFamily) {
    return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%"
      style="margin: 20px 0; border: 1px solid ${C.border};">
      <tr>
        <td width="50%" style="padding: 16px 18px; border-right: 1px solid ${C.border};">
          <p style="margin: 0 0 4px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Start From</p>
          <p style="margin: 0; font-size: 17px; font-weight: 700; color: ${C.textMain};">${times.flagOff}</p>
        </td>
        <td width="50%" style="padding: 16px 18px;">
          <p style="margin: 0 0 4px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Location</p>
          <p style="margin: 0; font-size: 17px; font-weight: 700; color: ${C.textMain};">${place}</p>
        </td>
      </tr>
    </table>`;
  }

  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%"
      style="margin: 20px 0; border: 1px solid ${C.border};">
      <tr>
        <td width="33%" style="padding: 16px 18px; border-right: 1px solid ${C.border};">
          <p style="margin: 0 0 4px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Call to Riders</p>
          <p style="margin: 0; font-size: 17px; font-weight: 700; color: ${C.textMain};">${times.callToRiders}</p>
        </td>
        <td width="34%" style="padding: 16px 18px; border-right: 1px solid ${C.border};">
          <p style="margin: 0 0 4px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Flag Off</p>
          <p style="margin: 0; font-size: 17px; font-weight: 700; color: ${C.textMain};">${times.flagOff}</p>
        </td>
        <td width="33%" style="padding: 16px 18px;">
          <p style="margin: 0 0 4px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
            font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Location</p>
          <p style="margin: 0; font-size: 17px; font-weight: 700; color: ${C.textMain};">${place}</p>
        </td>
      </tr>
    </table>`;
}

export function renderChecklist(items: string[]): string {
  let rows = '';
  items.forEach(item => {
    rows += `
      <tr>
        <td style="padding: 9px 0; border-bottom: 1px solid ${C.borderLight};">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0">
            <tr>
              <td width="18" valign="top" style="padding-top: 2px;">
                <p style="margin: 0; font-size: 12px; color: ${C.primaryLight}; font-weight: 700; line-height: 1.4;">&#8212;</p>
              </td>
              <td style="padding-left: 10px; font-size: 14px; color: ${C.textMuted}; line-height: 1.55;">${item}</td>
            </tr>
          </table>
        </td>
      </tr>`;
  });
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 16px 0;">
      ${rows}
    </table>`;
}

/** The bib of everyone on a family entry: the children have no email of their own. */
export function renderFamilyBibs(family: NonNullable<RegistrationData['family']>): string {
  const rows = family.map(r => `
      <tr>
        <td style="padding: 11px 14px; border-bottom: 1px solid ${C.borderLight}; font-size: 14px; font-weight: 600; color: ${C.textMain};">${escapeHtml(r.name)}</td>
        <td align="right" style="padding: 11px 14px; border-bottom: 1px solid ${C.borderLight}; font-family: 'Courier New', monospace; font-size: 18px; font-weight: 700; color: ${C.primary};">${r.bibNumber ?? '—'}</td>
      </tr>`).join('');
  return `
    <p style="margin: 20px 0 8px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
      font-size: 10px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: ${C.textMuted};">Your family's bib numbers</p>
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 0 0 24px; border: 1px solid ${C.border};">
      ${rows}
    </table>`;
}

function renderFooter(title: string): string {
  return `
    <tr>
      <td style="padding: 26px 34px; border-top: 3px solid ${C.primary}; background: ${C.header};">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
          <tr>
            <td>
              <p style="margin: 0 0 10px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
                font-size: 12px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase; color: #ffffff;">
                ${title}
              </p>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="padding-right: 18px;">
                    <a href="${WEBSITE_URL}/faqs"
                      style="font-size: 12px; color: ${C.primaryLight}; text-decoration: none; font-weight: 600;">FAQs</a>
                  </td>
                  <td style="padding: 0 18px; border-left: 1px solid rgba(255,255,255,0.15);">
                    <a href="${WEBSITE_URL}"
                      style="font-size: 12px; color: ${C.primaryLight}; text-decoration: none; font-weight: 600;">Website</a>
                  </td>
                  <td style="padding-left: 18px; border-left: 1px solid rgba(255,255,255,0.15);">
                    <a href="mailto:${SUPPORT_EMAIL}"
                      style="font-size: 12px; color: ${C.primaryLight}; text-decoration: none; font-weight: 600;">Support</a>
                  </td>
                </tr>
              </table>
            </td>
            <td align="right" valign="top">
              <p style="margin: 0; font-size: 11px; color: rgba(255,255,255,0.3);">&copy; Airborne Fraternity</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>`;
}

// --- BASE TEMPLATE ---

/** `content`, `title` and `preheaderText` are HTML: escape what people typed. */
export function getEmailTemplate(content: string, title: string, preheaderText = '', event?: MailEvent): string {
  const heading = escapeHtml(event?.name ?? 'Ride With The Warriors');
  const when = event?.date ? longDate(event.date) : '';
  const line = escapeHtml([when, event?.location].filter(Boolean).join(' • '));
  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="x-apple-disable-message-reformatting">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>${title}</title>
  <!--[if mso]>
  <noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
  <![endif]-->
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700;800;900&family=Barlow:wght@400;500;600;700&display=swap');
    body, td, th { font-family: 'Barlow', Helvetica, Arial, sans-serif; }
    @media only screen and (max-width: 600px) {
      .container { width: 100% !important; }
      .mobile-pad { padding: 24px 18px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: ${C.bg};">

  <div style="display:none;font-size:1px;max-height:0;overflow:hidden;opacity:0;">
    ${preheaderText}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;
  </div>

  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background: ${C.bg};">
    <tr>
      <td align="center" style="padding: 36px 16px;">

        <table role="presentation" class="container" border="0" cellpadding="0" cellspacing="0" width="600"
          style="background: ${C.surface}; border: 1px solid ${C.border};">

          <!-- Header -->
          <tr>
            <td style="background: ${C.header}; border-bottom: 3px solid ${C.primary}; padding: 32px 34px 26px;">
              <p style="margin: 0 0 5px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
                font-size: 10px; font-weight: 700; letter-spacing: 0.28em; text-transform: uppercase; color: ${C.primaryLight};">
                KDF Airborne Fraternity
              </p>
              <p style="margin: 0 0 6px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
                font-size: 26px; font-weight: 900; letter-spacing: 0.06em; text-transform: uppercase;
                color: #ffffff; line-height: 1;">
                ${heading}
              </p>
              ${line ? `<p style="margin: 0; font-size: 13px; color: rgba(255,255,255,0.4);">${line}</p>` : ''}
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td class="mobile-pad" style="padding: 34px 34px 26px;">
              ${content}
            </td>
          </tr>

          ${renderFooter(heading)}
        </table>

        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600">
          <tr>
            <td align="center" style="padding: 16px 20px 0;">
              <p style="margin: 0; font-size: 11px; color: ${C.textMuted}; line-height: 1.5;">
                You received this because you registered, bought a ticket or contacted us.
              </p>
            </td>
          </tr>
        </table>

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
      return `<a href="${cleanUrl}" target="_blank" rel="noopener noreferrer" style="color: #2d6a2d; font-weight: 600; word-break: break-all;">${cleanUrl}</a>${trailing}`;
    }
  );
}
