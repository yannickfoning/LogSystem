import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import logger from './logger.js';
import fs from 'fs';
import DeferredSocksStream from './socksDuplex.js';
import { normalizeLevel, levelSeverity } from '../services/logLevelUtils.js';

dotenv.config();

// Lecture sécurisée du CA Aiven — ne crashe pas si le fichier est absent
function readCaFile() {
  // Support CA inline (base64) via env var — utile sur Vercel où on ne peut pas
  // uploader de fichier. Mettre le contenu du ca.pem en base64 dans DB_SSL_CA_BASE64.
  const caBase64 = process.env.DB_SSL_CA_BASE64;
  if (caBase64) {
    try {
      return Buffer.from(caBase64, 'base64');
    } catch (err) {
      console.warn('[DB] Failed to decode DB_SSL_CA_BASE64:', err.message);
    }
  }

  const caPath = process.env.DB_SSL_CA_PATH;
  if (!caPath) return undefined;
  try {
    return fs.readFileSync(caPath);
  } catch (err) {
    const msg = `[DB] Cannot read SSL CA file (${caPath}): ${err.message}`;
    try { logger.warn({ event: 'ssl_ca_read_error', path: caPath, error: err.message }, msg); }
    catch { console.warn(msg); }
    return undefined;
  }
}

function buildSslConfig() {
  const sslEnabled = process.env.DB_SSL === 'true';
  if (!sslEnabled) return undefined;

  const ca = readCaFile();

  // Sur Aiven : le certificat est auto-signé par Aiven CA.
  // Si DB_SSL_CA_BASE64 ou DB_SSL_CA_PATH est fourni → on valide avec ce CA (sécurisé).
  // Sinon → rejectUnauthorized=false (nécessaire sur Vercel sans accès fichier).
  // DB_SSL_REJECT_UNAUTHORIZED peut forcer le comportement dans les deux sens.
  let rejectUnauthorized;
  if (process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true') {
    rejectUnauthorized = true;
  } else if (process.env.DB_SSL_REJECT_UNAUTHORIZED === 'false') {
    rejectUnauthorized = false;
  } else {
    // Par défaut : false si pas de CA fourni (Aiven sans fichier CA = Vercel)
    //             true si CA fourni (plus sécurisé)
    rejectUnauthorized = !!ca;
  }

  return { ca, rejectUnauthorized };
}

const sslConfig = buildSslConfig();
const useSocksProxy = process.env.DB_USE_SOCKS_PROXY === 'true';
const dbHost = process.env.DB_HOST || 'localhost';
const dbPort = parseInt(process.env.DB_PORT || '3306', 10);

if (useSocksProxy && !process.env.DB_HOST) {
  throw new Error('[DB] DB_HOST is required when DB_USE_SOCKS_PROXY=true');
}

const socksProxy = {
  host: process.env.DB_SOCKS_PROXY_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_SOCKS_PROXY_PORT || '1055', 10)
};

// On Vercel serverless: each lambda gets a fresh pool
// On Render: persistent server with single pool
// Aiven free tier = 25 max connections
const isVercelEnv = !!(process.env.VERCEL || process.env.VERCEL_ENV);
const isRenderEnv = !!(process.env.RENDER || process.env.RENDER_SERVICE_NAME);
const defaultConnLimit = isVercelEnv ? 2 : (isRenderEnv ? 5 : 10);

const dbConfig = {
  host: dbHost,
  port: dbPort,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.NODE_ENV === 'test'
    ? (process.env.TEST_DB_NAME || process.env.DB_NAME || 'logsystem_test')
    : (process.env.DB_NAME || 'logsystem'),
  waitForConnections: true,
  connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT || String(defaultConnLimit), 10),
  queueLimit: 10,
  connectTimeout: 30000,
  // mysql2 calls a stream factory synchronously once per connection. The
  // returned Duplex performs the SOCKS5 handshake asynchronously.
  stream: useSocksProxy
    ? () => new DeferredSocksStream({
        proxy: socksProxy,
        destination: { host: dbHost, port: dbPort },
        timeoutMs: 30000
      })
    : undefined,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  ssl: sslConfig,
  // Align JS Date ↔ MySQL DATETIME comparisons on UTC (imported_at/timestamp stored as UTC).
  timezone: 'Z',
  // Memory leak protection
  maxIdle: Math.max(1, Math.floor(parseInt(process.env.DB_CONNECTION_LIMIT || String(defaultConnLimit), 10) / 2)),
  idleTimeout: 60000,
  // Named placeholders support
  namedPlaceholders: true,
  // Allow multiple statements for migrations
  multipleStatements: true
};

const pool = mysql.createPool(dbConfig);

// Pool error handler - gère les erreurs de connexion inattendues
pool.on('error', (err) => {
  logger.error({ event: 'db_pool_error', error: err.message, code: err.code }, '[DB] Pool error occurred');
  // Les erreurs PROTOCOL_CONNECTION_LOST sont gérées automatiquement par mysql2
  // Le pool recréera les connexions nécessaires
});

// Keepalive toutes les 5 minutes pour maintenir la connexion Aiven
// Nécessaire sur Render aussi car le timeout de 8h vient d'Aiven, pas de Render
if (!isVercelEnv && process.env.DB_KEEPALIVE !== 'false') {
  const keepaliveTimer = setInterval(() => {
    pool.execute('SELECT 1').catch(err => {
      logger.warn({ event: 'db_keepalive_failed', error: err.message }, '[DB]');
    });
  }, 5 * 60 * 1000);

  // .unref() permet au processus de se terminer même si le timer est actif
  // Évite que les scripts ne se terminent jamais
  keepaliveTimer.unref();
}

// Test connexion au démarrage — sans process.exit (incompatible Vercel serverless)
pool.getConnection()
  .then(connection => {
    // Masquer les infos sensibles dans les logs (hôte, utilisateur)
    const userMasked = dbConfig.user ? dbConfig.user.substring(0, 3) + '***' : 'unknown';
    logger.info({
      event: 'db_connected',
      env: process.env.NODE_ENV,
      database: `${userMasked}@***/${dbConfig.database}`,
      transport: useSocksProxy ? 'tailscale-socks5' : 'direct',
      ssl: sslConfig ? `enabled (rejectUnauthorized=${sslConfig.rejectUnauthorized}, ca=${!!sslConfig.ca})` : 'disabled'
    }, '[DB] MySQL connection pool initialized successfully.');
    connection.release();
  })
  .catch(err => {
    // Ne pas appeler process.exit() — sur Vercel cela tuerait la lambda pour toutes les requêtes
    // L'erreur sera visible dans les logs et chaque requête DB retournera une erreur 500
    logger.error({ event: 'db_connection_error', error: err.message, code: err.code }, '[DB] Failed to connect to MySQL. Check DB_HOST, DB_USER, DB_PASSWORD, DB_SSL env vars.');
  });

export default pool;

export async function testConnection() {
  const conn = await pool.getConnection();
  conn.release();
  return true;
}

/**
 * Retry wrapper for database operations with exponential backoff
 * Handles transient connection errors
 */
export async function withRetry(operation, maxRetries = 3, baseDelay = 1000) {
  let lastError;
  
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      
      // Only retry on transient errors
      const transientErrors = [
        'ETIMEDOUT',
        'ECONNREFUSED',
        'ECONNRESET',
        'PROTOCOL_CONNECTION_LOST',
        'ER_HOST_NOT_PRIVILEGED',
        'ER_ACCESS_DENIED_ERROR'
      ];
      
      const isTransient = transientErrors.some(code => 
        error.code === code || 
        (error.message && error.message.includes(code))
      );
      
      if (!isTransient || attempt === maxRetries - 1) {
        throw error;
      }
      
      // Exponential backoff
      const delay = baseDelay * Math.pow(2, attempt);
      logger.warn({ 
        event: 'db_retry', 
        attempt: attempt + 1, 
        maxRetries, 
        delay, 
        error: error.message 
      }, '[DB] Retrying database operation...');
      
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  throw lastError;
}

export function buildSslOptions() {
  return sslConfig;
}
