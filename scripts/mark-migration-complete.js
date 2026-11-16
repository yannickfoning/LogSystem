import '../config/loadEnv.js';
import pool from '../config/database.js';

const migrationName = process.argv[2];
if (!migrationName) {
  console.error('Usage: node scripts/mark-migration-complete.js <migration-name>');
  process.exit(1);
}

async function markMigrationComplete() {
  try {
    console.log(`Marking migration as complete: ${migrationName}`);
    await pool.execute(
      `INSERT INTO schema_migrations (name, applied_at) VALUES (?, NOW())`,
      [migrationName]
    );
    console.log('Migration marked as complete');
    await pool.end();
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      console.log('Migration already marked as complete');
    } else {
      console.error('Failed to mark migration:', err.message);
    }
    await pool.end();
    process.exit(1);
  }
}

markMigrationComplete();
