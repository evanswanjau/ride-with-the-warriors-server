import { Router } from 'express';
import { randomUUID } from 'crypto';
import { prisma } from '../storage/prisma.js';
import { promptReply, sendItemPrompt } from '../services/prompt.js';
import { raffleIpLimiter, raffleLimiter } from '../middleware/rateLimit.js';
import { requireUser, UserRequest } from '../middleware/userAuth.js';
import { removeUnpaidTickets } from '../services/raffleBuyers.js';
import { currentEvent, eventForYear, raffleOpen } from '../services/events.js';

const MAX_TICKETS_PER_PURCHASE = 20;

export const raffleRouter = Router();

/** What the listed tickets cost: each at its own event's raffle price. */
async function ticketsTotal(ticketIds: string[]): Promise<number> {
  const tickets = await prisma.raffleTicket.findMany({ where: { id: { in: ticketIds } }, select: { eventYear: true, priceKes: true } });
  const prices = new Map<number, number>();
  let total = 0;
  for (const t of tickets) {
    // The price the buyer was shown; only tickets from before 2027 have none stored.
    if (t.priceKes !== null) {
      total += t.priceKes;
      continue;
    }
    if (!prices.has(t.eventYear)) prices.set(t.eventYear, (await eventForYear(t.eventYear)).rafflePrice);
    total += prices.get(t.eventYear)!;
  }
  return total;
}

// Ticket numbers (AA001…) are assigned only once a ticket is paid —
// see services/numbering.ts. Unpaid tickets only have a UUID id.

// ─── POST / — Create raffle ticket(s) (UNPAID) ──────────────────────────────────
raffleRouter.post('/', raffleIpLimiter, requireUser, raffleLimiter, async (req: UserRequest, res) => {
  try {
    // Tickets are always for the current (newest) event, at its price.
    const event = await currentEvent();
    if (!raffleOpen(event)) {
      return res.status(403).json({ error: { code: 'RAFFLE_CLOSED', message: 'The raffle is closed.' } });
    }
    const account = req.account!;
    // Contact details default to the logged-in account's.
    const {
      firstName = account.firstName,
      lastName = account.lastName,
      email = account.email,
      phoneNumber = account.phone,
      idNumber, gender, quantity = 1, referralCode,
    } = req.body;

    if (!firstName || !lastName || !email || !idNumber) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'firstName, lastName, email, and idNumber are required' },
      });
    }

    // Only a code that exists and is switched on is kept; anything else is ignored, never a reason to refuse.
    const typedCode = typeof referralCode === 'string' ? referralCode.toUpperCase().trim() : '';
    const referral = typedCode ? await prisma.referral.findUnique({ where: { code: typedCode } }) : null;
    const validatedRefCode = referral?.isActive ? referral.code : null;

    const numTickets = parseInt(String(quantity), 10);
    if (!Number.isInteger(numTickets) || numTickets < 1 || numTickets > MAX_TICKETS_PER_PURCHASE) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: `Choose between 1 and ${MAX_TICKETS_PER_PURCHASE} tickets.` } });
    }

    // Block purchase if this account has unpaid tickets for this event
    const unpaidCount = await prisma.raffleTicket.count({
      where: { accountId: account.id, status: 'UNPAID', eventYear: event.year },
    });

    if (unpaidCount > 0) {
      return res.status(400).json({
        error: {
          code: 'UNPAID_TICKETS',
          message: `You have ${unpaidCount} unpaid ticket(s). Pay for them or remove them before buying more.`,
          email: email.trim().toLowerCase(),
        },
      });
    }

    const ticketIds: string[] = Array.from({ length: numTickets }, () => randomUUID());
    await prisma.raffleTicket.createMany({
      data: ticketIds.map(id => ({
        id,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim().toLowerCase(),
        phoneNumber: phoneNumber ? phoneNumber.trim() : null,
        idNumber: idNumber.trim(),
        gender: gender || null,
        status: 'UNPAID',
        referralCode: validatedRefCode,
        accountId: account.id,
        eventYear: event.year,
        priceKes: event.rafflePrice,
      })),
    });

    console.log(`[Raffle] ${numTickets} Ticket(s) created UNPAID: ${ticketIds.join(', ')}`);
    return res.status(201).json({
      ticketIds,
      amount: event.rafflePrice * numTickets,
      quantity: numTickets
    });
  } catch (err) {
    console.error('[Raffle] Create error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to create raffle ticket(s)' } });
  }
});

// ─── DELETE /unpaid — Remove the account's unpaid tickets for this event ─────
raffleRouter.delete('/unpaid', requireUser, async (req: UserRequest, res, next) => {
  try {
    const removed = await removeUnpaidTickets(req.account!.id, (await currentEvent()).year);
    if (removed === null) {
      return res.status(409).json({ error: { code: 'PAYMENT_IN_PROGRESS', message: 'A payment for these tickets is being checked. Try again in a few minutes.' } });
    }
    res.json({ removed });
  } catch (err) {
    next(err);
  }
});

// ─── POST /pay/stk-push — Initiate M-Pesa payment ────────────────────────────
raffleRouter.post('/pay/stk-push', requireUser, async (req: UserRequest, res) => {
  const { ticketIds, phoneNumber } = req.body;

  if (!ticketIds || !Array.isArray(ticketIds) || ticketIds.length === 0 || ticketIds.length > MAX_TICKETS_PER_PURCHASE || !ticketIds.every(id => typeof id === 'string') || !phoneNumber) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: 'ticketIds (array) and phoneNumber are required' } });
  }

  try {
    // Every ticket must be this account's and still unpaid.
    const owned = await prisma.raffleTicket.count({ where: { id: { in: ticketIds }, accountId: req.account!.id, status: 'UNPAID' } });
    if (owned !== new Set(ticketIds).size) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unpaid tickets not found' } });
    }

    const totalAmount = await ticketsTotal(ticketIds);

    const reply = promptReply(await sendItemPrompt({ purpose: 'RAFFLE', raffleTicketIds: [...new Set(ticketIds as string[])] }, totalAmount, String(phoneNumber)));
    return res.status(reply.status).json(reply.body);
  } catch (err) {
    console.error('[Raffle STK Push] Error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'The payment could not be started. Please try again.' } });
  }
});

// ─── GET /:id — Fetch a ticket by code (also used for polling) ───────────────

raffleRouter.get('/:id', requireUser, async (req: UserRequest, res) => {
  try {
    // Accepts the ticket's id, or its ticket number once paid (e.g. "AA001").
    const id = req.params.id;
    const ticket = await prisma.raffleTicket.findFirst({
      where: { OR: [{ id }, { ticketNumber: id.toUpperCase() }], accountId: req.account!.id },
    });
    if (!ticket) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Raffle ticket not found' } });
    }
    return res.json({ ticket });
  } catch (err) {
    console.error('[Raffle] Fetch error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch raffle ticket' } });
  }
});
