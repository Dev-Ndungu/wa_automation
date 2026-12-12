import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from '../config.js';
import * as schema from './schema.js';

const databasePath = config.DATABASE_PATH;
mkdirSync(dirname(databasePath), { recursive: true });

export const client = createClient({ url: pathToFileURL(databasePath).toString() });
export const db = drizzle({ client, schema });

/**
 * libsql opens a fresh connection for queries that run while a transaction is
 * in progress, and a `PRAGMA busy_timeout` only applies to the connection it
 * was run on. A write that lands while the other account is committing a group
 * sync therefore fails immediately with SQLITE_BUSY. Retrying briefly keeps a
 * completed join (or send) from being lost to that overlap.
 */
export async function withBusyRetry<T>(operation: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= attempts || !/SQLITE_BUSY|database is locked|database table is locked/i.test(message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}
