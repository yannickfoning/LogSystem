// Audit des collations TiDB — lecture seule.
// Usage : $env:TIDB_PASSWORD="..."; node scripts/tools/check-collations.js
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
dotenv.config();

const password = process.env.TIDB_PASSWORD || process.env.DB_PASSWORD;
if (!password) {
  console.error('Definis TIDB_PASSWORD (ou DB_PASSWORD) dans l\'environnement.');
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: process.env.DB_HOST || 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com',
  port: parseInt(process.env.DB_PORT || '4000', 10),
  user: process.env.DB_USER || '2AtPfLeoY7EWnkB.root',
  password,
  database: process.env.DB_NAME || 'logsystem',
  ssl: { rejectUnauthorized: true },
});

const [sessionVars] = await conn.query(`
  SELECT @@character_set_connection AS csc,
         @@collation_connection AS cc,
         @@character_set_results AS csr,
         @@collation_server AS cs,
         @@collation_database AS cd
`);
console.log('Variables de session :', sessionVars[0]);

const [tables] = await conn.query(`
  SELECT TABLE_NAME, TABLE_COLLATION
  FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE()
  ORDER BY TABLE_COLLATION, TABLE_NAME
`);

const byCollation = {};
for (const t of tables) {
  (byCollation[t.TABLE_COLLATION] = byCollation[t.TABLE_COLLATION] || []).push(t.TABLE_NAME);
}
for (const [collation, names] of Object.entries(byCollation)) {
  console.log(`\n${collation} (${names.length} tables):`);
  for (const n of names) console.log(`  - ${n}`);
}

// Colonnes dont la collation diffère de celle de leur table
const [cols] = await conn.query(`
  SELECT c.TABLE_NAME, c.COLUMN_NAME, c.COLLATION_NAME
  FROM information_schema.COLUMNS c
  JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
  WHERE c.TABLE_SCHEMA = DATABASE()
    AND c.COLLATION_NAME IS NOT NULL
    AND c.COLLATION_NAME <> t.TABLE_COLLATION
  ORDER BY c.TABLE_NAME, c.COLUMN_NAME
`);
if (cols.length) {
  console.log('\nColonnes avec collation différente de leur table :');
  for (const c of cols) console.log(`  - ${c.TABLE_NAME}.${c.COLUMN_NAME} = ${c.COLLATION_NAME}`);
} else {
  console.log('\nAucune colonne avec collation différente de sa table.');
}

await conn.end();
