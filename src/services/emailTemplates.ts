/** The email bodies: registration, raffle and enquiry (services/emailService.ts sends them). */
import {
  WEBSITE_URL, EmailType, MailEvent, RegistrationData, RaffleTicketData, EnquiryData, bibText,
  renderEyebrow, renderHeading, renderText, renderNote, renderLabel, renderLink, supportLink, renderButton, renderIdBlock, renderFacts, renderFields, renderCodes,
  renderDetailsTable, renderEventMeta, renderFamilyBibs, renderChecklist, getEmailTemplate, oneLine, escapeHtml, escapeFields,
} from './emailLayout.js';

// --- EMAIL GENERATORS ---
// Each escapes what it was given first; subjects are plain text and take the event's name only.

export function getConfirmationEmail(raw: RegistrationData, event: MailEvent): { subject: string; html: string } {
  const data = escapeFields(raw);
  const content = `
    ${renderEyebrow('Registration Confirmed')}
    ${renderHeading(`You're on the starting line, ${data.firstName}.`)}
    ${renderText("Your registration is confirmed. Keep your bib number and your ID handy &mdash; you'll need them at check-in.")}

    ${renderIdBlock('Your bib number', bibText(data.bibNumber), 'Present this at event check-in')}
    ${data.family ? renderFamilyBibs(data.family) : ''}
    ${renderDetailsTable(data, event)}
    ${renderEventMeta(data, event)}

    ${renderLabel('Before Race Day')}
    ${renderChecklist([
    '<strong>Gear:</strong> Check your bike and cycling equipment',
    '<strong>Arrive Early:</strong> Be at the venue before your Call to Riders time',
    '<strong>Bring ID:</strong> Required for check-in verification',
  ])}

    ${renderNote(`Questions? Email us at
      ${supportLink()}`)}`;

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
    ${renderText('Your registration is still pending payment. Your place is confirmed once the payment is received.')}

    ${renderIdBlock('Amount Due', `KES ${data.totalAmount.toLocaleString()}`, 'Complete payment to secure your place', true)}
    ${renderButton(payUrl, 'Complete Payment')}

    ${renderNote(`Need help? Contact us at
      ${supportLink()}`)}`;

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
      sub: 'The countdown begins. Use this week to finalise your preparations.',
      preheader: "One week until the big ride — here's your checklist.",
      checklist: [
        '<strong>Bike:</strong> Full tune-up and safety check',
        '<strong>Gear:</strong> Confirm all equipment is ready',
        '<strong>Nutrition:</strong> Plan your pre-ride meals',
        '<strong>Training:</strong> Complete your final practice rides',
      ],
    },
    1: {
      eyebrow: 'Final Call',
      heading: "Tomorrow's the day.",
      sub: "Get everything ready tonight — you'll thank yourself in the morning.",
      preheader: "Final prep for tomorrow's ride.",
      checklist: [
        '<strong>Hydration:</strong> Fill your water bottles',
        '<strong>Documents:</strong> Pack your registration ID',
        '<strong>Gear:</strong> Lay out your cycling kit tonight',
        '<strong>Rest:</strong> Early night, multiple alarms',
      ],
    },
    0: {
      eyebrow: 'Race Day',
      heading: "Let's ride.",
      sub: "Today's the day. See you at the starting line.",
      preheader: "Good luck out there, warrior.",
      checklist: [
        '<strong>Arrive Early:</strong> Be at the venue before your Call to Riders time',
        '<strong>Warm Up:</strong> Stretch and prepare your body',
        '<strong>Stay Safe:</strong> Follow all route marshals and guidelines',
        '<strong>Enjoy:</strong> You earned this — ride hard',
      ],
    },
  };

  const cfg: ReminderConfig = configs[daysUntil] ?? configs[0];

  const content = `
    ${renderEyebrow(cfg.eyebrow)}
    ${renderHeading(cfg.heading)}
    ${renderText(`Hi <strong>${data.firstName}</strong> &mdash; ${cfg.sub}`)}

    ${renderIdBlock('Your BIB Number', bibText(data.bibNumber), 'Present this at check-in')}
    ${renderEventMeta(data, event)}
    ${renderDetailsTable(data, event)}

    ${renderLabel('Checklist')}
    ${renderChecklist(cfg.checklist)}

    ${renderNote(`Questions? Reach us at
      ${supportLink()}`)}`;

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
      Your ${ticketLabel} ${data.quantity === 1 ? 'is' : 'are'} now entered in the raffle &mdash; good luck!`)}

    ${renderLabel(`Your Ticket ${data.quantity === 1 ? 'Code' : 'Codes'}`)}
    ${renderCodes(data.ids.map((code, i) => ({ label: `Ticket ${i + 1}`, code })))}

    ${renderFacts([
    { label: 'Tickets Purchased', value: String(data.quantity), big: true },
    { label: 'Amount Paid', value: `KES ${data.totalAmount.toLocaleString()}`, big: true },
  ])}

    ${renderNote(`The raffle draw will be announced at the event. Questions?
      ${supportLink()}`)}`;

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
    ${renderText(`We noticed you have <strong>${ticketText}</strong> currently unpaid. Complete your payment to enter the draw for a chance to win amazing prizes!`)}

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
    ${renderNote('Need immediate help? Call <strong>0703 752 118</strong> or reply to this email.')}`;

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
    category: 'Elite',
    teamName: 'Velocity Squad',
    gender: 'Male',
    dob: '1998-03-14',
    idNumber: '12345678',
    tshirtSize: 'L',
    emergencyContactName: 'Jane Doe',
    emergencyPhone: '+254712345678',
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

