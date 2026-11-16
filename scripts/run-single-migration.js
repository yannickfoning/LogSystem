import '../config/loadEnv.js';
import pool from '../config/database.js';
import fs from 'fs';
import path from 'path';

const migrationFile = process.argv[2];
if (!migrationFile) {
  console.error('Usage: node scripts/run-single-migration.js <migration-file>');
  process.exit(1);
}

const migrationPath = path.resolve(process.cwd(), migrationFile);
const sql = fs.readFileSync(migrationPath, 'utf8');

async function runMigration() {
  try {
    console.log(`Running migration: ${migrationFile}`);

    // Get a connection for multiple statements
    const connection = await pool.getConnection();

    try {
      // Enable multiple statements in a single query
      await connection.query(sql);
      console.log('Migration completed successfully');
    } finally {
      connection.release();
    }

    await pool.end();
  } catch (err) {
    console.error('Migration failed:', err.message);
    await pool.end();
    process.exit(1);
  }
}

runMigration();
