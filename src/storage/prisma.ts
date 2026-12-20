import { PrismaClient } from '../generated/client/index.js';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { assertNotLiveDatabase, onVercel } from '../config.js';

/**
 * Connection pool for one copy of the server. On Vercel every warm function has its own
 * pool, so it stays small (3) and lets idle connections go quickly: many copies times a big
 * pool would use up the database's connection limit. DATABASE_URL there is Supabase's
 * transaction pooler (port 6543), which shares a few real connections between all copies.
 * Database updates (prisma migrate) use DIRECT_URL instead (scripts/vercel-build.mjs).
 * DB_POOL_MAX overrides the size, e.g. for a load test.
 */
export function poolOptions(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  const serverless = onVercel(env);
  const max = Number(env.DB_POOL_MAX) || (serverless ? 3 : 10);
  return {
    connectionString: env.DATABASE_URL,
    max,
    idleTimeoutMillis: serverless ? 5_000 : 30_000,
    // Fail a request after 10 s instead of waiting for a connection forever.
    connectionTimeoutMillis: 10_000,
  };
}

let _prisma: PrismaClient;

export const prisma = new Proxy({} as PrismaClient, {
  get(target, prop, receiver) {
    if (!_prisma) {
      if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL is not set in environment variables');
      }
      // Scripts and local runs can never reach the live database (see src/config.ts).
      assertNotLiveDatabase();
      const adapter = new PrismaPg(new pg.Pool(poolOptions()));
      // Under a burst of registrations transactions wait their turn for a connection; Prisma's
      // 2 s default turned that wait into errors. Numbering transactions allow longer (LOCKED_TX).
      _prisma = new PrismaClient({ adapter, transactionOptions: { maxWait: 10_000, timeout: 15_000 } });
    }
    return Reflect.get(_prisma, prop, receiver);
  }
});
