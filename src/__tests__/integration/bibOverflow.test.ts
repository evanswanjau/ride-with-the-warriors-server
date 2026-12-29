/**
 * A category whose bib range is full goes on past it, never into another category's numbers; and
 * paid riders who have no bib can be found and given one. Needs a local test database.
 */
import { randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { overflowBib } from '../../services/numbering.js';
import { cleanEntries, request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const YEAR = 2026;

async function paid(category: string, circuitId: string, bibs: (string | null)[], type = 'individual') {
    const ids: string[] = [];
    for (const bibNumber of bibs) {
        const entry = await prisma.registrationGroup.create({ data: { eventYear: YEAR, circuitId, type, status: 'PAID' } });
        const row = await prisma.registration.create({
            data: { id: randomUUID(), eventYear: YEAR, circuitId, type, status: 'PAID', category, bibNumber, firstName: 'Full', lastName: 'Range', totalAmount: 0, registrationGroupId: entry.id, position: 0 },
        });
        ids.push(row.id);
    }
    return ids;
}
const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);
const bibOf = async (id: string) => (await prisma.registration.findUniqueOrThrow({ where: { id } })).bibNumber;
const assign = async (headers: Record<string, string>) => request.post('/api/v1/admin/bibs/assign-missing').set(headers).send({ year: YEAR });

describe('overflowBib', () => {
    const cubs = { prefix: 'C', start: 201, end: 299 };
    const champs = { prefix: 'C', start: 301, end: 999 };

    it('takes the first free number after the range, skipping other categories', () => {
        expect(overflowBib({ prefix: 'T', start: 101, end: 199 }, [cubs, champs], [])).toBe('T200');
        expect(overflowBib(cubs, [champs], [])).toBe('C300');
        expect(overflowBib(cubs, [champs], ['C300'])).toBe('C1000');
        expect(overflowBib(cubs, [champs], ['C300', 'C1000'])).toBe('C1001');
    });

    it('other letters do not count, and a team number is taken by any of its riders', () => {
        expect(overflowBib({ prefix: '', start: 7001, end: 7999 }, [{ prefix: '', start: 8001, end: 9999 }, champs], ['8000-3'])).toBe('10000');
    });
});

describe.skipIf(!process.env.DATABASE_URL)('full bib ranges', () => {
    const clean = async () => { await cleanEntries(); await removeTestAdmins(); };
    beforeEach(clean);
    afterAll(clean);

    it('the 100th Parent and the 100th Cub still get a bib', async () => {
        await paid('Parent', 'family', range('T', 101, 199), 'family');
        await paid('Cubs', 'family', range('C', 201, 299), 'family');
        const [parent] = await paid('Parent', 'family', [null], 'family');
        const [cub, next] = await paid('Cubs', 'family', [null, null], 'family');
        const { headers } = await adminWith('admin');

        const missing = await request.get(`/api/v1/admin/registrations?year=${YEAR}&bib=missing`).set(headers);
        expect(missing.body.registrations.map((r: { id: string }) => r.id).sort()).toEqual([parent, cub, next].sort());

        const res = await assign(headers);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ assigned: 3, stillMissing: 0 });
        expect(await bibOf(parent)).toBe('T200');
        expect([await bibOf(cub), await bibOf(next)].sort()).toEqual(['C1000', 'C300']);
        expect((await assign(headers)).body).toEqual({ assigned: 0, stillMissing: 0 });
    });

    it('a rider whose category has no range is counted as still missing; a viewer cannot assign', async () => {
        await paid('No Such Category', 'recon', [null]);
        expect((await assign((await adminWith('admin')).headers)).body).toEqual({ assigned: 0, stillMissing: 1 });
        expect((await assign((await adminWith('viewer')).headers)).status).toBe(403);
    });
});
