import path from 'node:path';
import { REPO_ROOT, ensureDatabaseReady, runMigrations, shutdownDatabase } from '../src/db/pg-manager.mjs';
import { resetAndSeedDatabase } from '../src/db/seed.mjs';
import { runExpiredHoldsSweeper } from '../src/worker/sweeper.mjs';
import { MockSmtpSink } from '../src/smtp/mock-smtp-sink.mjs';
import { dispatchPendingOutboxMessages } from '../src/worker/outbox-dispatcher.mjs';
import { backupAndRestoreToSeparateSandboxDb } from '../src/db/backup-restore.mjs';

const cmd = process.argv[2] || 'migrate';

try {
  const { pool } = await ensureDatabaseReady();
  const verRes = await pool.query("SELECT version() AS v, current_setting('TimeZone') AS tz");
  console.log(`[PG] ${verRes.rows[0].v} | TZ=${verRes.rows[0].tz}`);

  if (cmd === 'migrate') {
    const applied = await runMigrations(pool);
    console.log('[MIGRATE] Applied:', applied.length ? applied.join(', ') : '(already up-to-date)');
  } else if (cmd === 'seed') {
    await runMigrations(pool);
    const seeded = await resetAndSeedDatabase(pool);
    console.log('[SEED] Completed repeatable seed for 2 clusters:', Object.keys(seeded.properties).join(', '));
  } else if (cmd === 'worker-once') {
    await runMigrations(pool);
    const sweepRes = await runExpiredHoldsSweeper(pool);
    const sink = new MockSmtpSink({
      sinkFilePath: path.join(REPO_ROOT, '.pg-data', 'smtp-sink.jsonl')
    });
    const outboxRes = await dispatchPendingOutboxMessages(pool, sink);
    console.log('[WORKER] Sweep:', JSON.stringify(sweepRes));
    console.log('[WORKER] Outbox -> SMTP Sink:', JSON.stringify(outboxRes));
  } else if (cmd === 'restore-verify') {
    await runMigrations(pool);
    const rep = await backupAndRestoreToSeparateSandboxDb({ sourcePool: pool });
    console.log('[RESTORE-VERIFY] Parity passed:', rep.parity_passed, JSON.stringify(rep.restored_snapshot));
    if (!rep.parity_passed) process.exitCode = 1;
  } else {
    console.log('Usage: node scripts/cli.mjs [migrate|seed|worker-once|restore-verify]');
  }
} finally {
  await shutdownDatabase();
}
