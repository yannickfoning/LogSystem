import mysql from 'mysql2/promise';
import DeferredSocksStream from '../config/socksDuplex.js';

const requiredVariables = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
const missingVariables = requiredVariables.filter((name) => !process.env[name]);

if (missingVariables.length > 0) {
  console.error(`Missing required environment variables: ${missingVariables.join(', ')}`);
  process.exit(1);
}

const dbPort = Number(process.env.DB_PORT || 3306);
const proxyPort = Number(process.env.DB_SOCKS_PROXY_PORT || 1055);

if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
  throw new Error('DB_PORT must be an integer between 1 and 65535');
}
if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
  throw new Error('DB_SOCKS_PROXY_PORT must be an integer between 1 and 65535');
}

let connection;

try {
  connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: dbPort,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    connectTimeout: 30000,
    stream: () => new DeferredSocksStream({
      proxy: {
        host: process.env.DB_SOCKS_PROXY_HOST || '127.0.0.1',
        port: proxyPort
      },
      destination: { host: process.env.DB_HOST, port: dbPort },
      timeoutMs: 30000
    })
  });

  const [rows] = await connection.query('SELECT 1 AS ok');
  console.log('SOCKS5 MySQL connection succeeded:', rows[0]);
} catch (error) {
  console.error('SOCKS5 MySQL connection failed:', error.message);
  process.exitCode = 1;
} finally {
  if (connection) await connection.end().catch(() => {});
}
