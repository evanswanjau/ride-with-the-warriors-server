import { Request, Response, NextFunction } from 'express';
import { areasOf, type Area } from '../services/adminAreas.js';
import { prisma } from '../storage/prisma.js';
import { hidesMoney, mayAsk, withoutMoney } from './adminAccess.js';

export interface AuthenticatedRequest extends Request {
    admin?: {
        id: string;
        email: string;
        name: string;
        role: string;
        /** What they may open; a super admin has every area. */
        areas: Area[];
    };
}

/**
 * Admin roles, lowest first:
 *   viewer       reads only
 *   admin        reads and changes (status updates, resends, referrals…)
 *   super_admin  also deletes and manages admins
 * Where they may do it is a second question: the areas of the account (adminAccess.ts).
 * An unknown role is treated as viewer.
 */
export type AdminRole = 'viewer' | 'admin' | 'super_admin';
const RANK: Record<AdminRole, number> = { viewer: 0, admin: 1, super_admin: 2 };

export function roleRank(role: string | undefined): number {
    return RANK[role as AdminRole] ?? RANK.viewer;
}

/** The lowest role allowed to make a request with this method. */
export function minimumRoleFor(method: string): AdminRole {
    const m = method.toUpperCase();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'viewer';
    if (m === 'DELETE') return 'super_admin';
    return 'admin';
}

/** The account has not the areas for this. */
export const noAccess = (res: Response) =>
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not have access to this. Ask the super admin.' } });

const ADMIN_BASE = /^\/api\/v1\/admin/i;

const forbidden = (res: Response, needed: AdminRole) =>
    res.status(403).json({ error: { code: 'FORBIDDEN', message: `This action needs the ${needed} role.` } });

/**
 * Checks the admin session, the role the request method needs (see minimumRoleFor)
 * and the areas the address needs (adminAccess.ts), as the account is at this moment.
 * Routes that need more use requireRole as well.
 * The admin auth routes (logout, me) are open to every role.
 */
export async function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    const token = req.headers.authorization?.replace('Bearer ', '');

    if (!token) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    try {
        const session = await prisma.adminSession.findUnique({
            where: { token },
            include: {
                admin: {
                    select: {
                        id: true,
                        email: true,
                        name: true,
                        role: true,
                        areas: true,
                        disabledAt: true,
                    }
                }
            }
        });

        // Disabling removes sessions; checking here as well closes any gap.
        if (!session || session.expiresAt < new Date() || session.admin.disabledAt) {
            return res.status(401).json({ error: { code: 'SESSION_EXPIRED', message: 'Session expired or invalid' } });
        }

        const { disabledAt: _disabled, ...admin } = session.admin;
        req.admin = { ...admin, areas: areasOf(admin) };

        const isAuthRoute = (req.baseUrl ?? '').endsWith('/admin/auth');
        const needed = minimumRoleFor(req.method);
        if (!isAuthRoute && roleRank(session.admin.role) < RANK[needed]) {
            return forbidden(res, needed);
        }
        const path = `${req.baseUrl ?? ''}${req.path ?? ''}`.replace(ADMIN_BASE, '');
        if (!isAuthRoute && !mayAsk(req.admin, req.method, path)) {
            return noAccess(res);
        }
        // One place for every answer, so a page cannot forget it. Files and streams see to it themselves.
        if (hidesMoney(req.admin, path)) {
            const json = res.json.bind(res);
            res.json = (body: unknown) => json(withoutMoney(body));
        }
        next();
    } catch (error) {
        console.error('Auth middleware error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error during authentication' } });
    }
}

/** Use after requireAdmin on routes that need a higher role than their method implies. */
export function requireRole(needed: AdminRole) {
    return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        if (roleRank(req.admin?.role) < RANK[needed]) return forbidden(res, needed);
        next();
    };
}
