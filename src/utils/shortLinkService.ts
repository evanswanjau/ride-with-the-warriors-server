/**
 * Short links for SMS (GET /s/:id on this server). Only our own: a link can carry an email address
 * or open a payment page, so no other site is told about it.
 */
import { randomBytes } from 'crypto';
import { prisma } from '../storage/prisma.js';

/** The public address of this server. (Vite sets BASE_URL to "/", which is not one.) */
export const serverUrl = () => ([process.env.APP_URL, process.env.BASE_URL].find(u => u?.startsWith('http')) ?? 'http://localhost:4000').replace(/\/api\/v1\/?$/, '').replace(/\/$/, '');

/** 6 random bytes: 8 characters that cannot be guessed one after another. */
export async function createShortLink(targetUrl: string): Promise<string> {
    const { id } = await prisma.shortLink.create({ data: { id: randomBytes(6).toString('base64url'), url: targetUrl } });
    return `${serverUrl()}/s/${id}`;
}
