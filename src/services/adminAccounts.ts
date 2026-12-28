/**
 * Admin accounts: invites, roles, disabling. Used by routes/admin/admins.ts (super admins)
 * and routes/admin/auth.ts (the invitee accepting their link).
 *
 * Rules:
 *   - An invite link is valid once, for 48 hours; only the token's SHA-256 is stored.
 *   - A forgotten password is set again with the same kind of link, valid for 2 hours; setting it
 *     ends every open session.
 *   - Admins are never deleted, only disabled (audit rows stay readable). Disabling removes
 *     every session at once.
 *   - The last active super admin can be neither demoted nor disabled.
 */
import bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';
import { AREA_LABELS, areasOf, defaultAreas, type Area } from './adminAreas.js';
import { prisma } from '../storage/prisma.js';
import type { AdminRole } from '../middleware/auth.js';
import { enqueue, serializeMail } from './outbox.js';
import { C, EMAIL_FROM, WEBSITE_URL, escapeHtml, getEmailTemplate, renderButton } from './emailLayout.js';

export const ADMIN_ROLES: readonly AdminRole[] = ['viewer', 'admin', 'super_admin'];
export const INVITE_TTL_MS = 48 * 3600_000;
const RESET_TTL_MS = 2 * 3600_000;
const RESETS_AN_HOUR = 5;
export const MIN_PASSWORD_LENGTH = 10;
const BCRYPT_ROUNDS = 12;

export class AdminAccountError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const adminFields = { id: true, email: true, name: true, role: true, areas: true, createdAt: true, lastLogin: true, disabledAt: true } as const;

/** What the account may open, as the screens need it: a super admin has every area. */
const withAreas = <T extends { role: string; areas: string[] }>(a: T) => ({ ...a, areas: areasOf(a) });

/** Every admin and every invite still waiting to be accepted. */
export async function listAdmins(now = new Date()) {
    const [admins, invites] = await Promise.all([
        prisma.admin.findMany({ select: adminFields, orderBy: [{ disabledAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }] }),
        prisma.adminInvite.findMany({
            where: { adminId: null, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
            select: { id: true, email: true, name: true, role: true, areas: true, expiresAt: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 200,
        }),
    ]);
    return { admins: admins.map(withAreas), invites: invites.map(withAreas) };
}

/** The invite link the email carries. */
export function inviteUrl(token: string, website = WEBSITE_URL): string {
    return `${website.replace(/\/$/, '')}/admin/invite/${token}`;
}

/** "Kit check-in and Bikes", for the invite. */
function accessWords(role: AdminRole, areas: Area[]): string {
    if (role === 'super_admin') return 'everything, as a super admin';
    const names = areas.map(a => AREA_LABELS[a]);
    return `${[names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ')}${role === 'viewer' ? ', to look at' : ''}`;
}

async function queueInviteEmail(to: string, name: string, access: string, url: string, invitedBy: string) {
    const content = `
    <h2 style="margin: 0 0 14px; font-family: 'Barlow Condensed', Helvetica, Arial, sans-serif;
      font-size: 26px; font-weight: 700; color: ${C.textMain};">You're invited to the admin</h2>
    <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: ${C.textMuted};">
      Hi ${escapeHtml(name)}, ${escapeHtml(invitedBy)} has invited you to the Ride With The Warriors admin.
      You get: <strong>${escapeHtml(access)}</strong>. Choose your password to start.
    </p>
    ${renderButton(url, 'Set my password')}
    <p style="margin: 18px 0 0; font-size: 13px; line-height: 1.6; color: ${C.textMuted};">
      The link works once and expires in 48 hours. If you weren't expecting this, ignore this email.
    </p>`;
    // Queued like every other email, so the messaging lock and allowlist apply.
    await enqueue({
        channel: 'EMAIL',
        recipient: to,
        template: 'email:admin-invite',
        payload: serializeMail({
            from: EMAIL_FROM,
            to,
            subject: 'Your Ride With The Warriors admin invitation',
            text: `${invitedBy} has invited you to the Ride With The Warriors admin. You get: ${access}. Set your password (link valid 48 hours, once): ${url}`,
            html: getEmailTemplate(content, 'Admin invitation', 'Set your password to start'),
        }),
    });
}

/** Creates (or replaces) an invite and emails the link. */
export async function inviteAdmin(input: { email: string; name: string; role: AdminRole; areas?: Area[] }, invitedBy: { id: string; name: string }, now = new Date()) {
    const email = input.email.trim().toLowerCase();
    if (await prisma.admin.findUnique({ where: { email } })) {
        throw new AdminAccountError(409, 'ADMIN_EXISTS', 'There is already an admin with this email.');
    }
    const areas = areasOf({ role: input.role, areas: input.areas ?? defaultAreas(input.role) });
    const token = randomBytes(32).toString('base64url');
    const invite = await prisma.$transaction(async (tx) => {
        // A new invite replaces any earlier one for the same email.
        await tx.adminInvite.updateMany({ where: { email, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
        return tx.adminInvite.create({
            data: { email, name: input.name.trim(), role: input.role, areas, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + INVITE_TTL_MS), invitedById: invitedBy.id },
            select: { id: true, email: true, name: true, role: true, areas: true, expiresAt: true, createdAt: true },
        });
    });
    await queueInviteEmail(email, invite.name, accessWords(input.role, areas), inviteUrl(token), invitedBy.name);
    return invite;
}

export async function revokeInvite(id: string, now = new Date()) {
    const { count } = await prisma.adminInvite.updateMany({ where: { id, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
    if (!count) throw new AdminAccountError(404, 'NOT_FOUND', 'That invite is not waiting any more.');
}

async function validInvite(token: string, now: Date) {
    const invite = await prisma.adminInvite.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= now) {
        throw new AdminAccountError(410, 'INVITE_INVALID', 'This link has expired or was already used. Ask for a new one.');
    }
    if (invite.adminId) {
        const admin = await prisma.admin.findUnique({ where: { id: invite.adminId }, select: { disabledAt: true } });
        if (!admin || admin.disabledAt) throw new AdminAccountError(410, 'INVITE_INVALID', 'This admin account is disabled. Ask a super admin to enable it.');
    }
    return invite;
}

/** What the "set your password" page shows. */
export async function describeInvite(token: string, now = new Date()) {
    const { email, name, role, areas, expiresAt, adminId } = await validInvite(token, now);
    return { email, name, role, areas: areasOf({ role, areas }), expiresAt, reset: adminId !== null };
}

/** Emails an admin a link to set a new password. Quietly does nothing past RESETS_AN_HOUR. */
async function sendResetLink(admin: { id: string; email: string; name: string; role: string }, now: Date) {
    const recent = await prisma.adminInvite.count({ where: { adminId: admin.id, createdAt: { gt: new Date(now.getTime() - 3600_000) } } });
    if (recent >= RESETS_AN_HOUR) return;
    const token = randomBytes(32).toString('base64url');
    // Links sent before stay good, so nobody can break an admin's reset by asking again and again.
    await prisma.adminInvite.create({ data: { adminId: admin.id, email: admin.email, name: admin.name, role: admin.role, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + RESET_TTL_MS) } });
    const url = inviteUrl(token);
    const text = `Hi ${admin.name}, set a new password for the Ride With The Warriors admin with this link. It works once, for 2 hours. If you did not ask for it, ignore this email: your password stays the same.`;
    await enqueue({
        channel: 'EMAIL', recipient: admin.email, template: 'email:admin-reset',
        payload: serializeMail({
            from: EMAIL_FROM, to: admin.email, subject: 'Set a new admin password', text: `${text}\n\n${url}`,
            html: getEmailTemplate(`<p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: ${C.textMain};">${escapeHtml(text)}</p>${renderButton(url, 'Set a new password')}`, 'New password', 'Set a new admin password'),
        }),
    });
}

/** "I forgot my password". Says nothing about whether the email is an admin's. */
export async function forgotPassword(email: string, now = new Date()) {
    const admin = await prisma.admin.findUnique({ where: { email: email.trim().toLowerCase() } });
    if (admin && !admin.disabledAt) await sendResetLink(admin, now);
}

/** A super admin sends another admin the link. */
export async function resetPasswordOf(id: string, now = new Date()) {
    const admin = await prisma.admin.findUnique({ where: { id } });
    if (!admin) throw new AdminAccountError(404, 'NOT_FOUND', 'Admin not found.');
    if (admin.disabledAt) throw new AdminAccountError(409, 'ADMIN_DISABLED', 'This admin is disabled. Enable them first.');
    await sendResetLink(admin, now);
}

function checkPassword(password: string) {
    if (password.length < MIN_PASSWORD_LENGTH) {
        throw new AdminAccountError(400, 'VALIDATION', `Use at least ${MIN_PASSWORD_LENGTH} characters for the password.`);
    }
}

/** An admin changes their own password. Every other session of theirs ends. */
export async function changePassword(adminId: string, current: string, password: string, keepToken: string) {
    checkPassword(password);
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: adminId } });
    if (!(await bcrypt.compare(current, admin.passwordHash))) throw new AdminAccountError(400, 'WRONG_PASSWORD', 'Your current password is not right.');
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await prisma.$transaction([
        prisma.admin.update({ where: { id: adminId }, data: { passwordHash } }),
        prisma.adminSession.deleteMany({ where: { adminId, token: { not: keepToken } } }),
    ]);
}

/** The link's owner sets a password: creates the admin (or replaces a forgotten one) and marks the link used. */
export async function acceptInvite(token: string, password: string, now = new Date()) {
    checkPassword(password);
    const invite = await validInvite(token, now);
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    return prisma.$transaction(async (tx) => {
        // Marking it used first makes a second click of the same link fail.
        const { count } = await tx.adminInvite.updateMany({ where: { id: invite.id, acceptedAt: null, revokedAt: null }, data: { acceptedAt: now } });
        if (!count) throw new AdminAccountError(410, 'INVITE_INVALID', 'This invite link was already used.');
        const fields = { id: true, email: true, name: true, role: true, areas: true } as const;
        if (invite.adminId) {
            await tx.adminSession.deleteMany({ where: { adminId: invite.adminId } });
            // The other links asked for end with this one.
            await tx.adminInvite.updateMany({ where: { adminId: invite.adminId, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
            return withAreas(await tx.admin.update({ where: { id: invite.adminId }, data: { passwordHash }, select: fields }));
        }
        if (await tx.admin.findUnique({ where: { email: invite.email } })) {
            throw new AdminAccountError(409, 'ADMIN_EXISTS', 'There is already an admin with this email.');
        }
        return withAreas(await tx.admin.create({ data: { email: invite.email, name: invite.name, role: invite.role, areas: invite.areas, passwordHash }, select: fields }));
    });
}

/** Changes an admin's role or areas and/or disables or re-enables them, keeping one active super admin. */
export async function updateAdmin(id: string, change: { role?: AdminRole; areas?: Area[]; disabled?: boolean }, now = new Date()) {
    return prisma.$transaction(async (tx) => {
        // Lock the active super admins so two changes cannot remove the last one together.
        await tx.$queryRaw`SELECT id FROM "Admin" WHERE role = 'super_admin' AND "disabledAt" IS NULL FOR UPDATE`;
        const admin = await tx.admin.findUnique({ where: { id } });
        if (!admin) throw new AdminAccountError(404, 'NOT_FOUND', 'Admin not found.');

        const losesSuper = admin.role === 'super_admin' && !admin.disabledAt
            && ((change.role !== undefined && change.role !== 'super_admin') || change.disabled === true);
        if (losesSuper) {
            const others = await tx.admin.count({ where: { role: 'super_admin', disabledAt: null, id: { not: id } } });
            if (others === 0) throw new AdminAccountError(409, 'LAST_SUPER_ADMIN', 'This is the last active super admin. Make someone else a super admin first.');
        }

        // The ticks of a super admin are every area, so they are not what the person had chosen for them.
        const role = change.role ?? admin.role;
        const areas = change.areas ?? (admin.areas.length && (admin.role !== 'super_admin' || role === 'super_admin') ? undefined : defaultAreas(role));

        const updated = await tx.admin.update({
            where: { id },
            data: {
                ...(change.role !== undefined ? { role: change.role } : {}),
                ...(areas ? { areas } : {}),
                ...(change.disabled === true ? { disabledAt: admin.disabledAt ?? now } : change.disabled === false ? { disabledAt: null } : {}),
            },
            select: adminFields,
        });
        // Disabled: their open sessions end now. (A change of role or areas needs nothing here: every request reads them.)
        if (change.disabled === true) {
            await tx.adminSession.deleteMany({ where: { adminId: id } });
        }
        return withAreas(updated);
    });
}
