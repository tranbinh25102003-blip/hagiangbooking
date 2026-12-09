import path from 'node:path';
import { REPO_ROOT, ensureDatabaseReady, runMigrations, shutdownDatabase } from '../db/pg-manager.mjs';
import { resetAndSeedDatabase } from '../db/seed.mjs';
import { createAppServer } from './app.mjs';

const port = Number(process.env.PORT || 3080);
const host = process.env.HOST || '127.0.0.1';
const pgOpts = {};
if (process.env.HGB_PG_DATA_DIR) {
  pgOpts.dataDir = path.resolve(REPO_ROOT, process.env.HGB_PG_DATA_DIR);
}
if (process.env.HGB_PG_PORT) {
  pgOpts.port = Number(process.env.HGB_PG_PORT);
}
if (process.env.HGB_PG_DB) {
  pgOpts.dbName = process.env.HGB_PG_DB;
}

const { pool } = await ensureDatabaseReady(pgOpts);
await runMigrations(pool);

if (process.env.HGB_AUTO_SEED === '1') {
  const checkSeed = await pool.query('SELECT COUNT(*)::int AS cnt FROM properties');
  if (checkSeed.rows[0].cnt === 0 || process.env.HGB_FORCE_SEED_ON_BOOT === '1') {
    await resetAndSeedDatabase(pool);
    console.log('[HGB-DEMO] Seeded initial MOCK-HG-01 & MOCK-DV-02 sandbox fixtures in PostgreSQL 16.');
  }
}

let financeHandlers = null;
try {
  const finMod = await import('../services/reconciliation-service.mjs');
  if (finMod.createFinanceHttpHandlers) {
    financeHandlers = finMod.createFinanceHttpHandlers(pool);
  }
} catch (_) {}

const server = createAppServer({
  pool,
  financeHandlers,
  logSink: process.env.HGB_AUDIT_LOG_PATH || null
});

server.listen(port, host, () => {
  console.log(`[HGB-02A] Sandbox HTTP API + Demo UI listening on http://${host}:${port}`);
});

let shuttingDown = false;
const cleanup = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.closeAllConnections?.();
  server.close();
  await shutdownDatabase();
};
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
