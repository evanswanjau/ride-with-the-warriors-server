/**
 * Which waiting announcements the outbox may send now. The others are held, not deleted: they go on
 * when this changes, or end when their time has passed. So switching announcements off, or closing
 * registration, also stops one that is half way.
 */
import { prisma } from '../storage/prisma.js';
import { registrationOpen } from './events.js';
import { ridersLeft } from './riderCap.js';

/** The approved text is about this year: nothing goes out for any other. */
export const ANNOUNCEMENT_YEAR = 2027;

/** One announcement each. "Few places left" and "one week left" are both `few`. */
export type AnnouncementSlot = 'opening' | 'few' | 'thanks';

/** How the outbox key of each message of an announcement starts. */
export const slotPrefix = (slot: AnnouncementSlot) => `announce:${ANNOUNCEMENT_YEAR}:${slot}:`;

/**
 * When announcements may go out: from 08:00 up to 19:00 in Kenya (UTC+3, all year). It is looked at
 * when a run begins, so one begun at 18:59 may finish just after 19:00.
 */
export function newsHours(now: Date): boolean {
    const hour = (now.getUTCHours() + 3) % 24;
    return hour >= 8 && hour < 19;
}

/**
 * "Thanks" always, because an admin sent it. The others only while announcements are switched on and
 * registration is open by the event's own dates; `few` also only while there is a place left.
 */
export async function slotsToSend(now: Date): Promise<AnnouncementSlot[]> {
    const event = await prisma.event.findUnique({ where: { year: ANNOUNCEMENT_YEAR } });
    if (!event?.announcementsOn || !registrationOpen(event, now, {})) return ['thanks'];
    return await ridersLeft(event) === 0 ? ['thanks', 'opening'] : ['thanks', 'opening', 'few'];
}
