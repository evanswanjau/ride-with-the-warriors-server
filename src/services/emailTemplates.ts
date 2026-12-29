/** The email bodies: registration, raffle and enquiry (services/emailService.ts sends them). */
import {
  WEBSITE_URL, EmailType, MailEvent, RegistrationData, RaffleTicketData, EnquiryData, bibText,
  renderEyebrow, renderHeading, renderText, renderNote, renderLabel, renderLink, phoneLink, contactUs, routeName, mapUrl, renderButton, renderIdBlock, renderFacts, renderFields, renderCodes,
  renderEntryTable, renderEventMeta, renderFamilyBibs, renderChecklist, getEmailTemplate, oneLine, escapeHtml, escapeFields,
} from './emailLayout.js';

// --- EMAIL GENERATORS ---
// Each escapes what it was given first; subjects are plain text and take the event's name only.

/** Kit collection and the ID rule in the website's words (its Circuits, FAQ and Terms pages). */
const kitCollection = (event: MailEvent): string =>
  `<strong>Kit:</strong> Collect it two to three days before ride day${event.location ? ` at ${escapeHtml(event.location)}` : ''}. Bring your confirmation and ID.`;
const idRule = (circuitId: string): string => circuitId === 'family'
  ? "<strong>ID:</strong> Each rider's name and date of birth must match their ID, passport or birth certificate. If they do not match, the rider cannot start and there is no refund."
  : '<strong>ID:</strong> Your name and date of birth must match your ID, passport or birth certificate. If they do not match, you cannot start and there is no refund.';

export function getConfirmationEmail(raw: RegistrationData, event: MailEvent): { subject: string; html: string } {
  const data = escapeFields(raw);
  const content = `
    ${renderEyebrow('Registration Confirmed')}
    ${renderHeading(`You're on the starting line, ${data.firstName}.`)}
    ${renderText("Your registration is confirmed. Keep your bib number and your ID handy &mdash; you'll need them at check-in.")}

    ${renderIdBlock('Your bib number', bibText(data.bibNumber), 'Present this at event check-in')}
    ${data.family ? renderFamilyBibs(data.family) : ''}
    ${renderEntryTable(data, event)}
    ${renderEventMeta(data, event)}
    ${renderButton(`${WEBSITE_URL}/account/entries`, 'View my entry')}

    ${renderLabel('Before Ride Day')}
    ${renderChecklist([
    '<strong>Gear:</strong> Check your bike and cycling equipment',
    kitCollection(event),
    idRule(data.circuitId),
    '<strong>Arrive Early:</strong> Be at the venue before your Call to Riders time',
  ])}

    ${renderNote(`Questions? ${contactUs()}`)}`;

  return {
    subject: `Registration Confirmed — ${event.name}`,
    html: getEmailTemplate(content, 'Registration Confirmed', data.bibNumber ? `Your bib number is ${data.bibNumber}` : 'Your bib number is coming soon', event),
  };
}

export function getPaymentReminderEmail(raw: RegistrationData, event: MailEvent, payUrl: string): { subject: string; html: string } {
  const data = escapeFields(raw);

  const content = `
    ${renderEyebrow('Action Required', true)}
    ${renderHeading(`Complete your payment, ${data.firstName}.`)}
    ${renderText(`Your registration for ${routeName(event, data.circuitId)}${data.teamName ? ` (team ${data.teamName})` : ''} is still pending payment. Your place is confirmed once the payment is received.`)}

    ${renderIdBlock('Amount Due', `KES ${data.totalAmount.toLocaleString()}`, 'Complete payment to secure your place', true)}
    ${renderButton(payUrl, 'Complete Payment')}

    ${renderNote(`Need help? ${contactUs()}`)}`;

  return {
    subject: `Payment Pending — ${event.name}`,
    html: getEmailTemplate(content, 'Complete Your Registration', "Secure your spot — payment required.", event),
  };
}

export function getEventReminderEmail(raw: RegistrationData, daysUntil: number, event: MailEvent): { subject: string; html: string } {
  const data = escapeFields(raw);
  type ReminderConfig = { eyebrow: string; heading: string; sub: string; preheader: string; checklist: string[] };

  const configs: Record<number, ReminderConfig> = {
    7: {
      eyebrow: '1 Week To Go',
      heading: 'Time to prepare, warrior.',
      sub: 'Here is what to do this week.',
      preheader: "One week until the big ride — here's your checklist.",
      checklist: [
        kitCollection(event),
        idRule(data.circuitId),
        '<strong>Helmet:</strong> You must wear a safety-certified helmet to ride.',
      ],
    },
    1: {
      eyebrow: 'Final Call',
      heading: "Tomorrow's the day.",
      sub: 'Get everything ready tonight.',
      preheader: "Final prep for tomorrow's ride.",
      checklist: [
        '<strong>Helmet:</strong> You cannot ride without one',
        '<strong>ID:</strong> Your ID, passport or birth certificate',
        '<strong>Kit:</strong> Your bib number and jersey',
      ],
    },
    0: {
      eyebrow: 'Ride Day',
      heading: "Let's ride.",
      sub: "Today's the day. See you at the starting line.",
      preheader: "Good luck out there, warrior.",
      checklist: [],
    },
  };

  const cfg: ReminderConfig = configs[daysUntil] ?? configs[0];
  const map = daysUntil === 7 ? null : mapUrl(event.location);

  const content = `
    ${renderEyebrow(cfg.eyebrow)}
    ${renderHeading(cfg.heading)}
    ${renderText(`Hi <strong>${data.firstName}</strong> &mdash; ${cfg.sub}`)}

    ${renderIdBlock('Your BIB Number', bibText(data.bibNumber), 'Present this at check-in')}
    ${renderEventMeta(data, event)}
    ${map ? renderButton(map, 'Get directions') : ''}
    ${cfg.checklist.length ? renderLabel('Checklist') + renderChecklist(cfg.checklist) : ''}

    ${renderNote(cfg.checklist.length ? `Questions? ${contactUs()}` : `Need help? Call ${phoneLink()}`)}`;

  return {
    subject: `${cfg.eyebrow} — ${event.name}`,
    html: getEmailTemplate(content, cfg.eyebrow, cfg.preheader, event),
  };
}

// --- RAFFLE EMAILS ---

export function getRaffleConfirmationEmail(raw: RaffleTicketData, event: MailEvent): { subject: string; html: string } {
  const data = { ...escapeFields(raw), ids: raw.ids.map(escapeHtml) };
  const ticketLabel = data.quantity === 1 ? 'Raffle Ticket' : `${data.quantity} Raffle Tickets`;

  const content = `
    ${renderEyebrow('Raffle Entry Confirmed')}
    ${renderHeading(`You're in the draw, ${data.firstName}!`)}
    ${renderText(`Your payment of <strong>KES ${data.totalAmount.toLocaleString()}</strong> was received.
      Your ${ticketLabel} ${data.quantity === 1 ? 'is' : 'are'} now entered in the raffle &mdash; good luck! ${data.quantity === 1 ? 'Your ticket is' : 'Your tickets are'} attached as a PDF.`)}

    ${renderLabel(`Your Ticket ${data.quantity === 1 ? 'Code' : 'Codes'}`)}
    ${renderCodes(data.ids.map((code, i) => ({ label: `Ticket ${i + 1}`, code })))}

    ${renderFacts([
    { label: 'Tickets Purchased', value: String(data.quantity), big: true },
    { label: 'Amount Paid', value: `KES ${data.totalAmount.toLocaleString()}`, big: true },
  ])}

    ${renderNote(`The raffle draw will be announced at the event. Questions? ${contactUs()}`)}`;

  return {
    subject: `Raffle Entry Confirmed — ${event.name}`,
    html: getEmailTemplate(content, 'Raffle Entry Confirmed', `Your ticket ${data.quantity === 1 ? 'code is' : 'codes:'} ${data.ids.join(', ')}`, event),
  };
}
export type RafflePaymentReminderData = { firstName: string; email: string; ticketCount: number; totalAmount: number; payUrl: string };
export function getRafflePaymentReminderEmail(raw: RafflePaymentReminderData, event: MailEvent): { subject: string; html: string } {
  const data = escapeFields(raw);
  const ticketText = data.ticketCount > 1 ? `${data.ticketCount} raffle tickets` : 'your raffle ticket';

  const content = `
    ${renderEyebrow('Action Required', true)}
    ${renderHeading(`Complete your raffle entry, ${data.firstName}.`)}
    ${renderText(`We noticed you have <strong>${ticketText}</strong> currently unpaid. Complete your payment to enter the draw.`)}

    ${renderIdBlock('Total Amount Due', `KES ${data.totalAmount.toLocaleString()}`, 'Complete payment for all items to secure your entries', true)}
    ${renderButton(raw.payUrl, 'Pay now')}

    ${renderNote("If you've already made this payment, please disregard this email. It can take a few minutes for the status to update.")}`;

  return {
    subject: `Complete your ${data.ticketCount > 1 ? 'raffle entries' : 'raffle entry'} - ${event.name}`,
    html: getEmailTemplate(content, 'Complete Your Raffle Entry', "Secure your raffle tickets — payment required.", event),
  };
}
 
// --- ENQUIRY EMAILS ---

/** Email to support. Every visitor field is HTML-escaped. */
export function getEnquiryAdminEmail(raw: EnquiryData): { subject: string; html: string } {
  const data = {
    name: escapeHtml(raw.name),
    email: escapeHtml(raw.email),
    phone: escapeHtml(raw.phone),
    subject: escapeHtml(raw.subject),
    message: escapeHtml(raw.message),
  };
  const content = `
    ${renderEyebrow('Contact Form')}
    ${renderHeading('New Enquiry')}

    ${renderFields([
    { label: 'Name', value: data.name },
    { label: 'Email', value: renderLink(`mailto:${encodeURIComponent(raw.email)}`, data.email) },
    { label: 'Phone', value: renderLink(`tel:${encodeURIComponent(raw.phone.replace(/[^0-9+]/g, ''))}`, data.phone) },
    { label: 'Subject', value: data.subject },
    { label: 'Message', value: data.message, long: true },
  ])}`;

  return {
    subject: `[Enquiry] ${oneLine(raw.subject)} — ${oneLine(raw.name)}`,
    html: getEmailTemplate(content, 'New Enquiry', `Enquiry from ${data.name}: ${data.subject}`),
  };
}

/**
 * Auto-reply to the visitor. It quotes nothing they typed, so the form cannot
 * be used to send someone else an email with chosen text or links.
 */
export function getEnquiryAckEmail(_data: EnquiryData): { subject: string; html: string } {
  const content = `
    ${renderEyebrow('Message Received')}
    ${renderHeading("We'll be in touch.")}
    ${renderText('Thank you for contacting Ride With The Warriors. We received your message and will respond within 24–48 hours.')}
    ${renderNote(`Need immediate help? ${contactUs()}`)}`;

  return {
    subject: 'We received your message',
    html: getEmailTemplate(content, 'Thanks for Contacting Us', 'We have received your enquiry and will be in touch shortly.'),
  };
}

// --- PREVIEW HELPER ---

export function getTemplatePreview(type: EmailType, event: MailEvent): string {
  const sampleData: RegistrationData = {
    id: 'sample',
    bibNumber: '7001-3',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    circuitId: 'blitz',
    totalAmount: 5000,
    status: 'PAID',
    teamName: 'Velocity Squad',
    tshirtSize: 'L',
    amountPaid: 5000,
  };

  switch (type) {
    case 'confirmation': return getConfirmationEmail(sampleData, event).html;
    case 'payment_reminder_periodic': return getPaymentReminderEmail(sampleData, event, `${WEBSITE_URL}/pay/sample`).html;
    case 'reminder_7d': return getEventReminderEmail(sampleData, 7, event).html;
    case 'reminder_1d': return getEventReminderEmail(sampleData, 1, event).html;
    case 'reminder_day': return getEventReminderEmail(sampleData, 0, event).html;
    case 'raffle_payment_reminder_periodic': {
      return getRafflePaymentReminderEmail({
        firstName: 'Jane',
        email: 'jane@example.com',
        ticketCount: 3,
        totalAmount: 3000,
        payUrl: `${WEBSITE_URL}/raffle`,
      }, event).html;
    }
    default: return getConfirmationEmail(sampleData, event).html;
  }
}

