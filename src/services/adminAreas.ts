/**
 * The areas of the admin. Each account has the ones ticked for it; a super admin has them all.
 * What an area opens is written once, in middleware/adminAccess.ts.
 */
export const AREAS = ['checkin', 'bikes', 'registrations', 'money', 'messages', 'events'] as const;
export type Area = (typeof AREAS)[number];

export const AREA_LABELS: Record<Area, string> = {
    checkin: 'Kit check-in', bikes: 'Bikes', registrations: 'Registrations', money: 'Money', messages: 'Messages', events: 'Events and pricing',
};

/**
 * For an account made without ticks. An admin is not given Messages or Events and pricing by
 * itself: those reach every rider and every price, so a super admin ticks them on purpose.
 */
export const defaultAreas = (role: string): Area[] => (role === 'admin' ? ['checkin', 'bikes', 'registrations', 'money'] : [...AREAS]);

type Account = { role: string; areas?: readonly string[] };

/** What the account may open, in the usual order. */
export const areasOf = (admin: Account): Area[] => AREAS.filter(a => admin.role === 'super_admin' || admin.areas?.includes(a));

/** True when the account has all of these areas. */
export const can = (admin: Account | undefined, ...needed: Area[]): boolean => {
    const has = admin ? areasOf(admin) : [];
    return needed.every(a => has.includes(a));
};
