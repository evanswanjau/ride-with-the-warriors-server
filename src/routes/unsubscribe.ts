/**
 * The unsubscribe link of news messages. Opening it changes nothing (mail scanners open every
 * link); only a POST stops the messages, and a DELETE starts them again. No login: the id in the
 * link is the key.
 */
import express, { Router } from 'express';
import { prisma } from '../storage/prisma.js';
import { unsubscribeIpLimiter } from '../middleware/rateLimit.js';
import { websiteUrl } from '../utils/siteUrl.js';

/** GET /u/:id, the short address in a message: on to the website's page. */
export const unsubscribePageRouter = Router();
unsubscribePageRouter.get('/:id', (req, res) => {
    res.redirect(`${websiteUrl()}/unsubscribe/${encodeURIComponent(req.params.id)}`);
});

/** Enough to recognise, not to read: j***@x.com, 2547***78. */
const mask = (contact: string) => (contact.includes('@')
    ? `${contact[0]}***${contact.slice(contact.lastIndexOf('@'))}`
    : `${contact.slice(0, 4)}***${contact.slice(-2)}`);

const UNKNOWN = { code: 'UNSUBSCRIBE_LINK_NOT_FOUND', message: 'This unsubscribe link is not valid.' };

export const unsubscribeRouter = Router();
// Mail apps POST a form (List-Unsubscribe=One-Click). What it says does not matter.
unsubscribeRouter.use(express.urlencoded({ extended: false, limit: '1kb' }));

unsubscribeRouter.get('/:id', async (req, res, next) => {
    try {
        const row = await prisma.contactOptOut.findUnique({ where: { id: req.params.id } });
        if (!row) return res.status(404).json({ error: UNKNOWN });
        res.json({ contact: mask(row.contact), channel: row.channel, optedOut: !!row.optedOutAt });
    } catch (err) {
        next(err);
    }
});

/** Stops (POST) or restarts (DELETE) the news to one contact. */
const setOptedOut = (optedOut: boolean): express.RequestHandler<{ id: string }> => async (req, res, next) => {
    try {
        const { count } = await prisma.contactOptOut.updateMany({ where: { id: req.params.id }, data: { optedOutAt: optedOut ? new Date() : null } });
        if (!count) return res.status(404).json({ error: UNKNOWN });
        res.json({ optedOut });
    } catch (err) {
        next(err);
    }
};

unsubscribeRouter.post('/:id', unsubscribeIpLimiter, setOptedOut(true));
unsubscribeRouter.delete('/:id', unsubscribeIpLimiter, setOptedOut(false));
