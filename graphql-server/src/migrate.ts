import { Pool } from 'pg';
import { resolveDatabaseUrl } from '@lumina/shared';
import { loadMigrations, runMigrations } from './migrations';

export async function runMigrateCommand(
  command: string | undefined,
  pool: Pool,
  log: (line: string) => void = console.log,
): Promise<void> {
  if (command !== 'up' && command !== 'status') {
    throw new Error('Usage: migrate <up|status>');
  }
  const status = await runMigrations(pool, loadMigrations(), command === 'up');
  log(`Applied: ${status.applied.length ? status.applied.join(', ') : '(none)'}`);
  log(`Pending: ${status.pending.length ? status.pending.join(', ') : '(none)'}`);
}

async function main() {
  const pool = new Pool({ connectionString: resolveDatabaseUrl() ?? 'postgresql://localhost:5432/lumina' });
  try {
    await runMigrateCommand(process.argv[2], pool);
  } finally { await pool.end(); }
}

if (require.main === module) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
