import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool, Client } = pg;
// Force DATE (OID 1082) to return 'YYYY-MM-DD' string so client/server timezones never shift dates (AT-01)
pg.types.setTypeParser(1082, (val) => val);
pg.types.setTypeParser(20, (val) => Number(val));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

let embeddedPgInstance = null;
let activeConnectionString = null;
let sharedPool = null;

function ensureEmbeddedPostgresHydrated() {
  const winPkgDir = path.join(REPO_ROOT, 'node_modules', '@embedded-postgres', 'windows-x64');
  const pgBin = path.join(winPkgDir, 'native', 'bin', 'postgres.exe');
  const hydrateScript = path.join(winPkgDir, 'scripts', 'hydrate-symlinks.js');
  if (fs.existsSync(winPkgDir) && !fs.existsSync(pgBin) && fs.existsSync(hydrateScript)) {
    execFileSync(process.execPath, [hydrateScript], { cwd: winPkgDir, stdio: 'inherit' });
  }
}

export async function ensureDatabaseReady(options = {}) {
  if (activeConnectionString && sharedPool) {
    return { connectionString: activeConnectionString, pool: sharedPool };
  }

  if (process.env.DATABASE_URL) {
    activeConnectionString = process.env.DATABASE_URL;
  } else {
    ensureEmbeddedPostgresHydrated();
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dataDir = options.dataDir || path.join(REPO_ROOT, '.pg-data', 'sandbox-main');
    const port = options.port || 55432;
    const dbUser = 'postgres';
    const dbPass = 'sandbox_local_only';
    const dbName = options.dbName || 'hgb_sandbox';

    // Clean stale postmaster.pid if previous process exited abruptly
    const pidFile = path.join(dataDir, 'postmaster.pid');
    if (fs.existsSync(pidFile)) {
      try {
        fs.unlinkSync(pidFile);
      } catch (_) {}
    }

    embeddedPgInstance = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: dbUser,
      password: dbPass,
      port,
      persistent: true,
      initdbFlags: ['--encoding=UTF8', '--locale=C']
    });

    if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
      await embeddedPgInstance.initialise();
    }
    await embeddedPgInstance.start();

    // Ensure target database exists
    const adminClient = new Client({
      connectionString: `postgresql://${dbUser}:${dbPass}@127.0.0.1:${port}/postgres`
    });
    await adminClient.connect();
    const exists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) {
      await adminClient.query(`CREATE DATABASE "${dbName}"`);
    }
    await adminClient.end();

    activeConnectionString = `postgresql://${dbUser}:${dbPass}@127.0.0.1:${port}/${dbName}`;
  }

  sharedPool = new Pool({
    connectionString: activeConnectionString,
    options: '-c TimeZone=Asia/Ho_Chi_Minh',
    max: 16
  });
  await sharedPool.query("SET TIME ZONE 'Asia/Ho_Chi_Minh'");
  return { connectionString: activeConnectionString, pool: sharedPool };
}

export async function createIndependentClient(connStr = activeConnectionString) {
  if (!connStr) {
    await ensureDatabaseReady();
    connStr = activeConnectionString;
  }
  const client = new Client({ connectionString: connStr });
  await client.connect();
  await client.query("SET TIME ZONE 'Asia/Ho_Chi_Minh'");
  return client;
}

export async function runMigrations(targetPoolOrClient = null) {
  const db = targetPoolOrClient || (await ensureDatabaseReady()).pool;
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(80) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    );
  `);

  const migDir = path.join(REPO_ROOT, 'db', 'migrations');
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  const applied = [];

  for (const file of files) {
    const check = await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
    if (check.rowCount > 0) continue;
    const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await db.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  }
  return applied;
}

export function getAdminConnectionString() {
  if (!activeConnectionString) throw new Error('Database not initialized');
  const u = new URL(activeConnectionString);
  u.pathname = '/postgres';
  return u.toString();
}

export function getDbConnectionStringForName(dbName) {
  const u = new URL(activeConnectionString);
  u.pathname = '/' + dbName;
  return u.toString();
}

export async function shutdownDatabase() {
  if (sharedPool) {
    await sharedPool.end().catch(() => {});
    sharedPool = null;
  }
  if (embeddedPgInstance) {
    await embeddedPgInstance.stop().catch(() => {});
    embeddedPgInstance = null;
  }
  activeConnectionString = null;
}
