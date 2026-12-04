import { describe, it, expect } from 'vitest';
import { poolOptions } from '../../../storage/prisma.js';

describe('poolOptions', () => {
    const url = 'postgresql://u:p@localhost:5432/db';

    it('keeps the pool small on Vercel, where every warm copy has its own', () => {
        expect(poolOptions({ VERCEL: '1', DATABASE_URL: url })).toMatchObject({ connectionString: url, max: 3, idleTimeoutMillis: 5_000 });
    });

    it('uses 10 connections on a long-running server', () => {
        expect(poolOptions({ DATABASE_URL: url })).toMatchObject({ max: 10, idleTimeoutMillis: 30_000 });
    });

    it('takes DB_POOL_MAX when set, and never waits for a connection forever', () => {
        expect(poolOptions({ VERCEL: '1', DATABASE_URL: url, DB_POOL_MAX: '5' }).max).toBe(5);
        expect(poolOptions({ DATABASE_URL: url, DB_POOL_MAX: 'abc' }).max).toBe(10);
        expect(poolOptions({ DATABASE_URL: url }).connectionTimeoutMillis).toBe(10_000);
    });
});
