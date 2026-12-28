/** What a confirmation tells each rider of an entry, above all who is told they paid. */
import { describe, it, expect } from 'vitest';
import { confirmationOf } from '../../../services/registrations/settlement.js';

type Rider = Parameters<typeof confirmationOf>[0];
type Entry = Parameters<typeof confirmationOf>[1];
const rider = (over: Partial<Rider>) => ({ id: 'r', eventYear: 2027, firstName: 'Ada', lastName: 'Rider', email: null, phoneNumber: null, bibNumber: '1-1', status: 'PAID', amountKes: 2500, tshirtSize: 'L', ...over }) as Rider;
const entry = (over: Partial<Entry> = {}) => ({ circuitId: 'blitz', teamName: 'Velocity', type: 'team', splitStartedAt: null, pricing: null, totalAmount: 5000, account: { email: 'captain@example.com', phone: '+254711000001' }, ...over }) as Entry;
const captain = rider({ id: 'a', email: 'Captain@example.com' });
const member = rider({ id: 'b', firstName: 'Ben', email: 'ben@example.com' });

describe('a confirmation', () => {
    it('tells the whole price to the one who paid, and no amount to the others', () => {
        expect(confirmationOf(captain, entry(), [captain, member]).amountPaid).toBe(5000);
        expect(confirmationOf(member, entry(), [captain, member]).amountPaid).toBeUndefined();
        const byPhone = rider({ email: 'other@example.com', phoneNumber: '0711 000 001' });
        expect(confirmationOf(byPhone, entry(), [byPhone, member]).amountPaid).toBe(5000);
    });

    it('tells each rider their own share when each pays', () => {
        expect(confirmationOf(member, entry({ splitStartedAt: new Date() }), [captain, member]).amountPaid).toBe(2500);
    });

    it('names no amount when the ride was free', () => {
        expect(confirmationOf(captain, entry({ totalAmount: 0 }), [captain]).amountPaid).toBeUndefined();
        const guest = rider({ status: 'COMPLEMENTARY' });
        expect(confirmationOf(guest, entry(), [guest]).amountPaid).toBeUndefined();
    });

    it('lists a family without its cancelled riders', () => {
        const gone = rider({ id: 'c', firstName: 'Cy', status: 'CANCELLED' });
        const data = confirmationOf(captain, entry({ type: 'family', teamName: null }), [captain, member, gone]);
        expect(data.family?.map(f => f.name)).toEqual(['Ada Rider', 'Ben Rider']);
    });
});
