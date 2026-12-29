import { describe, it, expect } from 'vitest';
import { pickCurrent } from '../../../services/events.js';

const event = (year: number, date: string | null) => ({ year, date: date ? new Date(`${date}T00:00:00Z`) : null });
const now = new Date('2027-05-01T09:00:00Z');

describe('the current event', () => {
    it('stays this year\'s when next year\'s is already made', () => {
        expect(pickCurrent([event(2028, '2028-07-02'), event(2027, '2027-07-04'), event(2026, '2026-07-05')], now)?.year).toBe(2027);
    });
    it('is still this year\'s on the ride day, and the next one the day after', () => {
        const both = [event(2027, '2027-07-04'), event(2028, null)];
        expect(pickCurrent(both, new Date('2027-07-04T15:00:00Z'))?.year).toBe(2027);
        expect(pickCurrent(both, new Date('2027-07-05T03:00:00Z'))?.year).toBe(2028);
    });
    it('counts an event with no date yet, but not one of a past year', () => {
        expect(pickCurrent([event(2027, null), event(2028, null)], now)?.year).toBe(2027);
        expect(pickCurrent([event(2025, null), event(2027, null)], now)?.year).toBe(2027);
    });
    it('is the newest when every ride is over', () => {
        expect(pickCurrent([event(2025, '2025-07-06'), event(2026, '2026-07-05')], now)?.year).toBe(2026);
        expect(pickCurrent([], now)).toBeNull();
    });
});
