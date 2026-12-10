import { Router } from 'express';
import pool from '../../config/database.js';
import { requireAuth, userScope } from '../../middleware/auth.js';
import logger from '../../config/logger.js';
import { searchLimiter } from '../../lib/rateLimiter.js';

// Recommandations actives chargees une seule fois par requete de recherche
// (table petite) puis matchees en JS — evite 1 requete SQL par log resultat.
let _recommendationsCache = null;
let _recommendationsCacheAt = 0;
const RECOMMENDATIONS_CACHE_TTL_MS = 60 * 1000;
const SEARCH_QUERY_BY_PARAMS = new WeakMap();

async function loadActiveRecommendations() {
  const now = Date.now();
  if (_recommendationsCache && now - _recommendationsCacheAt < RECOMMENDATIONS_CACHE_TTL_MS) {
    return _recommendationsCache;
  }
  const [rows] = await pool.execute(
    `SELECT error_type, event_type, log_format, log_level, priority,
            recommendation, has_solution, solution_details
     FROM error_recommendations
     WHERE is_active = 1 AND has_solution = 0`
  );
  _recommendationsCache = rows;
  _recommendationsCacheAt = now;
  return rows;
}

// Reproduit en JS la priorite de l'ancienne requete SQL par log :
// match exact error_type (rang 0) > wildcard event_type (1) > log_format (2) > log_level (3),
// a rang egal la plus haute priority gagne.
function matchRecommendation(log, recommendations) {
  let best = null;
  let bestRank = Infinity;
  for (const rec of recommendations) {
    let rank = Infinity;
    if (log.error_type && rec.error_type === log.error_type &&
        (rec.log_format == null || rec.log_format === log.parser_format)) {
      rank = 0;
    } else if (rec.error_type === '*') {
      if (log.event_type && rec.event_type === log.event_type) rank = Math.min(rank, 1);
      if (log.parser_format && rec.log_format === log.parser_format) rank = Math.min(rank, 2);
      if (log.log_level && rec.log_level === log.log_level) rank = Math.min(rank, 3);
    }
    if (rank < bestRank || (rank === bestRank && best && Number(rec.priority) > Number(best.priority))) {
      best = rec;
      bestRank = rank;
    }
  }
  return bestRank === Infinity ? null : best;
}

function buildGenericAdvice(log) {
  const errorType = String(log.error_type || '').toLowerCase();
  const eventType = String(log.event_type || '').toLowerCase();
  const message = String(log.message || '').toLowerCase();
  const targetUser = log.target_user;
  const context = `${errorType} ${eventType} ${message}`;

  let genericAdvice = `Analysez ce log dans le contexte de votre application. Utilisateur responsable : ${targetUser}.`;

  if (/database|sql|query|ora-|deadlock|constraint/.test(context)) {
    genericAdvice = `Pour ce motif de base de donnees (utilisateur : ${targetUser}), verifiez la requete et ses parametres, puis controlez le schema, les droits et les verrous dans le service concerne. Verifiez aussi les permissions de l utilisateur ${targetUser} sur la base de donnees.`;
  } else if (/invalid|validation|format|parse/.test(context)) {
    genericAdvice = `Pour cette erreur de validation (utilisateur : ${targetUser}), relevez le champ et la valeur rejetes dans le message complet, comparez avec une execution reussie du meme service et corrigez le format a la source. Verifiez les donnees fournies par l utilisateur ${targetUser}.`;
  } else if (/auth|credential|permission|unauthorized|forbidden|401|403/.test(context)) {
    genericAdvice = `Pour cette erreur d acces (utilisateur : ${targetUser}), verifiez les roles et les droits du service cible. Controlez aussi l expiration des identifiants de l utilisateur ${targetUser} sans les inscrire dans les logs.`;
  } else if (/timeout|timed out|econnrefused|network|connection/.test(context)) {
    genericAdvice = `Pour cette erreur de connexion (utilisateur : ${targetUser}), verifiez l etat du service distant, son adresse et son port, puis controlez les delais d attente et les traces reseau a la meme heure. Verifiez si l utilisateur ${targetUser} a acces au service.`;
  }

  return { type: 'generic', message: genericAdvice, target_user: targetUser };
}

// Version batch : 2 requetes SQL pour toute la page de resultats
// (1 pour les error_groups resolus, recommendations via cache) au lieu de ~3 par log.
async function getRecommendationsForLogs(logs, scope) {
  const result = new Map();
  try {
    const fingerprints = [...new Set(logs.map(l => l.fingerprint).filter(Boolean))];

    // 1) Groupes d'erreurs resolus pour les fingerprints de la page
    const resolvedByFingerprint = new Map();
    if (fingerprints.length > 0) {
      const placeholders = fingerprints.map(() => '?').join(',');
      const [errorGroups] = await pool.execute(
        `SELECT fingerprint, solution_applied, solution_applied_at
         FROM error_groups
         WHERE fingerprint IN (${placeholders})${scope.sql} AND status = 'resolved'`,
        [...fingerprints, ...scope.params],
      );
      for (const group of errorGroups) {
        if (!resolvedByFingerprint.has(group.fingerprint)) resolvedByFingerprint.set(group.fingerprint, group);
      }
    }

    // 2) Recommandations actives (cache court) + matching JS par log
    const recommendations = await loadActiveRecommendations();

    for (const log of logs) {
      if (log.fingerprint && resolvedByFingerprint.has(log.fingerprint)) {
        const group = resolvedByFingerprint.get(log.fingerprint);
        result.set(log.id, {
          type: 'resolved',
          message: `Ce probleme a deja ete resolu. Solution appliquee : ${group.solution_applied}`,
          solution_applied: group.solution_applied,
          solution_applied_at: group.solution_applied_at
        });
        continue;
      }

      const rec = matchRecommendation(log, recommendations);
      if (rec) {
        result.set(log.id, {
          type: 'recommendation',
          message: rec.recommendation,
          has_solution: rec.has_solution,
          solution_details: rec.solution_details
        });
      } else {
        result.set(log.id, buildGenericAdvice(log));
      }
    }
  } catch (e) {
    logger.error({ event: 'get_recommendations_error', error: e.message }, '[SEARCH]');
  }
  return result;
}

const router = Router();
router.use(requireAuth);
router.use(searchLimiter);

const LOG_SEARCH_SELECT = `
  id, timestamp, imported_at, log_level, source, source_server, source_system, log_source, service,
  message, normalized_message, event_type, fingerprint, module, error_type,
  stack_trace, target_user,
  parser_format, timestamp_inferred, classification_confidence, created_time,
  (SELECT COALESCE(NULLIF(display_name, ''), email) FROM users AS import_user WHERE import_user.id = logs.imported_by_user_id) AS importer_name,
  (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id) AS import_filename
`.replace(/\s+/g, ' ').trim();

const LOG_SEARCH_SELECT_MIN = `
  id, timestamp, imported_at, log_level, source, source_server, source_system, log_source, service,
  message, normalized_message, event_type, fingerprint, module, error_type,
  stack_trace, target_user,
  (SELECT COALESCE(NULLIF(display_name, ''), email) FROM users AS import_user WHERE import_user.id = logs.imported_by_user_id) AS importer_name,
  (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id) AS import_filename
`.replace(/\s+/g, ' ').trim();

const SEARCH_LIKE_COLUMNS = [
  'message', 'normalized_message', 'source', 'source_server', 'source_system',
  'log_source', 'service', 'event_type', 'error_type', 'target_user', 'log_level',
  'CAST(timestamp AS CHAR)', 'CAST(imported_at AS CHAR)',
  "DATE_FORMAT(timestamp, '%d/%m/%Y')", "DATE_FORMAT(imported_at, '%d/%m/%Y')",
];

function isUsefulMetadataValue(value, kind = '') {
  const text = String(value ?? '').trim();
  if (!text || ['unknown', 'inconnu', 'n/a', 'na', 'null', '-'].includes(text.toLowerCase())) return false;
  if (/^(?:\?+|:[\w-]+|\$\d+)$/.test(text)) return false;
  if (/^(?:select|insert|update|delete|from|where|join)\b/i.test(text)) return false;
  if (kind === 'target_user' && /^[A-Z][A-Z0-9_$]*(?:\.[A-Z][A-Z0-9_$]*)+$/.test(text)) return false;
  return true;
}

function buildLiteralSearch(terms) {
  const likeClauses = [];
  const likeParams = [];
  for (const term of terms) {
    const escapedTerm = String(term).replace(/[\\%_]/g, '\\$&');
    const pattern = `%${escapedTerm}%`;
    likeClauses.push(`(${SEARCH_LIKE_COLUMNS.map(column => `${column} LIKE ?`).join(' OR ')})`);
    likeParams.push(...SEARCH_LIKE_COLUMNS.map(() => pattern));
  }
  return {
    sql: likeClauses.length ? `(${likeClauses.join(' AND ')})` : '(1 = 0)',
    params: likeParams,
  };
}

function appendTextSearch(whereConditions, params, query) {
  const trimmedQuery = query.trim();
  if (trimmedQuery.includes('+')) {
    const terms = trimmedQuery.split(/\s*\+\s*/).map(term => term.trim()).filter(Boolean);
    const literal = buildLiteralSearch(terms);
    whereConditions.push(literal.sql);
    params.push(...literal.params);
    return;
  }

  if (trimmedQuery.length < 4) {
    const literal = buildLiteralSearch([trimmedQuery]);
    whereConditions.push(literal.sql);
    params.push(...literal.params);
    return;
  }

  const fullTextTerms = trimmedQuery.match(/[\p{L}\p{N}_]+/gu) || [];
  const booleanQuery = fullTextTerms.map(term => `+${term}*`).join(' ');
  SEARCH_QUERY_BY_PARAMS.set(params, trimmedQuery);
  whereConditions.push('MATCH(message, normalized_message) AGAINST(? IN BOOLEAN MODE)');
  params.push(booleanQuery);
}

function applySearchFallback(whereClause, params) {
  const matchExpression = 'MATCH(message, normalized_message) AGAINST(? IN BOOLEAN MODE)';
  const matchOffset = whereClause.indexOf(matchExpression);
  if (matchOffset === -1) return { fbWhere: whereClause, fbParams: [...params] };

  // Text-search parameters can be followed by metadata/date filters. Replace
  // the value at the SQL placeholder position so those filters stay aligned.
  const paramIndex = (whereClause.slice(0, matchOffset).match(/\?/g) || []).length;
  const query = SEARCH_QUERY_BY_PARAMS.get(params) || String(params[paramIndex] ?? '');
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const fallback = buildLiteralSearch(terms);
  const fbWhere = whereClause.replace(matchExpression, fallback.sql);
  const fbParams = [...params];
  fbParams.splice(paramIndex, 1, ...fallback.params);
  return { fbWhere, fbParams };
}

function isSearchSchemaError(err) {
  return /Unknown column|FULLTEXT|UnknownType:\s*\*ast\.MatchAgainst/i.test(err?.message || '');
}

async function runCountQuery(whereClause, params) {
  try {
    const [countResult] = await pool.query(
      `SELECT COUNT(*) as total FROM logs WHERE ${whereClause}`,
      params
    );
    return { total: Number(countResult[0]?.total || 0), fallbackApplied: false };
  } catch (e) {
    if (!isSearchSchemaError(e)) throw e;
    const { fbWhere, fbParams } = applySearchFallback(whereClause, params);
    const [countResult] = await pool.query(
      `SELECT COUNT(*) as total FROM logs WHERE ${fbWhere}`,
      fbParams
    );
    return { total: Number(countResult[0]?.total || 0), fallbackApplied: true };
  }
}

async function runFacetQuery(sql, params, whereClause) {
  try {
    const [rows] = await pool.query(sql, params);
    return rows;
  } catch (e) {
    if (!isSearchSchemaError(e)) throw e;
    const { fbWhere, fbParams } = applySearchFallback(whereClause, params);
    const fbSql = sql.replace(whereClause, fbWhere);
    const [rows] = await pool.query(fbSql, fbParams);
    return rows;
  }
}

async function runLogsSearch(whereClause, params, limitNum, offsetNum) {
  const orderBy = 'COALESCE(timestamp, imported_at) DESC';
  const fullSql = `SELECT ${LOG_SEARCH_SELECT} FROM logs WHERE ${whereClause} ORDER BY ${orderBy} LIMIT ${limitNum} OFFSET ${offsetNum}`;
  try {
    const [logs] = await pool.query(fullSql, params);
    return logs;
  } catch (e) {
    if (!isSearchSchemaError(e)) throw e;
    logger.warn({ event: 'search_fallback', error: e.message }, '[API]');
    const { fbWhere, fbParams } = applySearchFallback(whereClause, params);
    const [logs] = await pool.query(
      `SELECT ${LOG_SEARCH_SELECT_MIN} FROM logs WHERE ${fbWhere} ORDER BY timestamp DESC LIMIT ${limitNum} OFFSET ${offsetNum}`,
      fbParams
    );
    return logs.map(row => ({
      ...row,
      log_source: row.source,
      source: row.source,
      service: row.service,
      source_server: row.source_server
    }));
  }
}

router.get('/repeated-patterns', async (req, res) => {
  try {
    const scope = userScope(req);
    const minOccurrences = Math.min(100, Math.max(2, Number.parseInt(req.query.min_occurrences, 10) || 3));
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 30));
    const [patterns] = await pool.execute(
      `SELECT fingerprint, MAX(parser_format) AS parser_format, MAX(log_level) AS log_level,
              MAX(error_type) AS error_type, MAX(event_type) AS event_type,
              MAX(service) AS service, COUNT(*) AS occurrences,
              MIN(imported_at) AS first_imported_at, MAX(imported_at) AS last_imported_at
       FROM logs
       WHERE fingerprint IS NOT NULL AND log_level IN ('ERROR','CRITICAL','FATAL')${scope.sql}
       GROUP BY fingerprint
       HAVING COUNT(*) >= ?
       ORDER BY occurrences DESC, last_imported_at DESC
       LIMIT ${limit}`,
      [...scope.params, minOccurrences],
    );
    res.json({ patterns, minimum_occurrences: minOccurrences });
  } catch (error) {
    logger.error({ event: 'repeated_patterns_error', error: error.message }, '[API]');
    res.status(500).json({ error: 'Impossible de charger les motifs récurrents', code: 'SEARCH_PATTERNS_LOAD_FAILED' });
  }
});

/**
 * GET /api/search
 * 
 * Recherche enrichie avec filtres avancés :
 * - query: texte libre (FULLTEXT search)
 * - level: DEBUG|INFO|WARNING|ERROR|CRITICAL|FATAL
 * - error_type: type d'erreur (NullPointerException, ECONNREFUSED, etc.)
 * - service: filtre par service
 * - module: filtre par module
 * - source_server: filtre par serveur source
 * - target_user: filtre par utilisateur cible
 * - fingerprint: recherche par fingerprint exact
 * - from_timestamp: ISO 8601 ou UNIX timestamp
 * - to_timestamp: ISO 8601 ou UNIX timestamp
 * - limit: 1-1000 (default 50)
 * - offset: pagination
 * 
 * Retourne: { logs, total_count, facets }
 */
router.get('/', async (req, res) => {
  try {
    const scope = userScope(req);
    const {
      query = '',
      level = null,
      error_type = null,
      service = null,
      module = null,
      source_server = null,
      source = null,
      target_user = null,
      fingerprint = null,
      from_timestamp = null,
      to_timestamp = null,
      from_imported_at = null,
      to_imported_at = null,
      limit = 50,
      offset = 0
    } = req.query;

    const requestedLimit = Number.parseInt(limit, 10);
    const requestedOffset = Number.parseInt(offset, 10);
    const limitNum = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 100)
      : 50;
    const offsetNum = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? requestedOffset
      : 0;

    if (query && query.length > 500) {
      return res.status(400).json({ error: 'Longueur mot-clé: 1-500 caractères', code: 'SEARCH_KEYWORD_LENGTH_INVALID' });
    }

    if (from_timestamp && to_timestamp && new Date(from_timestamp) > new Date(to_timestamp)) {
      return res.status(400).json({ error: 'Date de fin doit être après date de début', code: 'SEARCH_DATE_RANGE_INVALID' });
    }

    let whereConditions = ['1=1'];
    let params = [];

    // AMÉLIORATION 1: User scope (S-03 & S-07 multi-tenant)
    // FIX #9: Normalized scope handling - userScope now returns '' for admin, ' AND user_id = ?' for users
    if (scope.sql) {
      whereConditions.push(scope.sql.trim().replace(/^AND\s+/i, ''));
      params.push(...scope.params);
    }

    // Filtres texte avec FULLTEXT (P-03) + fallback LIKE
    if (query && query.trim().length > 0) {
      appendTextSearch(whereConditions, params, query);
    }

    // Filtres métadonnées
    if (level) {
      whereConditions.push('log_level = ?');
      params.push(level.toUpperCase());
    }

    if (error_type) {
      whereConditions.push('error_type = ?');
      params.push(error_type);
    }

    if (service) {
      whereConditions.push('service = ?');
      params.push(service);
    }

    if (module) {
      whereConditions.push('module = ?');
      params.push(module);
    }

    if (source_server) {
      whereConditions.push('source_server = ?');
      params.push(source_server);
    }

    if (source) {
      whereConditions.push("COALESCE(NULLIF(source, ''), NULLIF(source_server, ''), NULLIF(source_system, ''), NULLIF(log_source, ''), (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id)) = ?");
      params.push(source);
    }

    if (target_user) {
      whereConditions.push('target_user = ?');
      params.push(target_user);
    }

    if (fingerprint) {
      whereConditions.push('fingerprint = ?');
      params.push(fingerprint);
    }

    // Filtres timestamps (P-05: Index composite user_ts, user_level_ts, etc.)
    if (from_timestamp) {
      const ts = normalizeTimestamp(from_timestamp);
      whereConditions.push('timestamp >= ?');
      params.push(ts);
    }

    if (to_timestamp) {
      const ts = normalizeTimestamp(to_timestamp);
      whereConditions.push('timestamp <= ?');
      params.push(ts);
    }

    if (from_imported_at) {
      const ts = normalizeTimestamp(from_imported_at);
      whereConditions.push('imported_at >= ?');
      params.push(ts);
    }

    if (to_imported_at) {
      const ts = normalizeTimestamp(to_imported_at);
      whereConditions.push('imported_at <= ?');
      params.push(ts);
    }

    let whereClause = whereConditions.join(' AND ');

    const countResult = await runCountQuery(whereClause, params);
    let totalCount = countResult.total;
    if (countResult.fallbackApplied) {
      const fallback = applySearchFallback(whereClause, params);
      whereClause = fallback.fbWhere;
      params = fallback.fbParams;
    } else if (query && query.trim() && totalCount === 0) {
      // FULLTEXT can miss short/stop words or values stored in log metadata.
      // Retry with a literal multi-column search only when the indexed search
      // finds nothing, keeping the common search path index-backed.
      const fallback = applySearchFallback(whereClause, params);
      if (fallback.fbWhere !== whereClause) {
        const [fallbackCount] = await pool.query(
          `SELECT COUNT(*) as total FROM logs WHERE ${fallback.fbWhere}`,
          fallback.fbParams
        );
        totalCount = Number(fallbackCount[0]?.total || 0);
        if (totalCount > 0) {
          whereClause = fallback.fbWhere;
          params = fallback.fbParams;
        }
      }
    }

    const logs = await runLogsSearch(whereClause, params, limitNum, offsetNum);

    // Recommandations en batch : 2 requetes SQL pour toute la page
    // au lieu de ~3 requetes sequentielles par log (N+1).
    const recommendationsMap = await getRecommendationsForLogs(logs, scope);
    const enrichedLogs = logs.map(log => ({
      ...log,
      recommendation: recommendationsMap.get(log.id) || null
    }));

    const facetsLevel = await runFacetQuery(
      `SELECT log_level AS facet_key, COUNT(*) AS cnt FROM logs WHERE ${whereClause} GROUP BY log_level`,
      params,
      whereClause
    );
    const facetsEType = await runFacetQuery(
      `SELECT CONCAT('error_type:', error_type) AS facet_key, COUNT(*) AS cnt
       FROM logs WHERE ${whereClause} AND error_type IS NOT NULL GROUP BY error_type LIMIT 20`,
      params,
      whereClause
    );
    const facetsSvc = await runFacetQuery(
      `SELECT CONCAT('service:', service) AS facet_key, COUNT(*) AS cnt
       FROM logs WHERE ${whereClause} AND service IS NOT NULL GROUP BY service LIMIT 20`,
      params,
      whereClause
    );
    const facetsMod = await runFacetQuery(
      `SELECT CONCAT('module:', module) AS facet_key, COUNT(*) AS cnt
       FROM logs WHERE ${whereClause} AND module IS NOT NULL GROUP BY module LIMIT 20`,
      params,
      whereClause
    );
    const facetMap = {};
    for (const row of [...facetsLevel, ...facetsEType, ...facetsSvc, ...facetsMod]) {
      if (!row.facet_key) continue;
      const separator = row.facet_key.indexOf(':');
      const kind = separator >= 0 ? row.facet_key.slice(0, separator) : '';
      const value = separator >= 0 ? row.facet_key.slice(separator + 1) : row.facet_key;
      if (isUsefulMetadataValue(value, kind)) facetMap[row.facet_key] = Number(row.cnt);
    }

    // [FIX-20] Masquer stack_trace pour les utilisateurs non-admins — peut contenir des chemins système internes
    const isAdmin = req.session?.user?.role === 'admin';
    const sanitizedLogs = isAdmin ? enrichedLogs : enrichedLogs.map(log => ({ ...log, stack_trace: undefined }));

    res.json({
      logs: sanitizedLogs,
      total_count: totalCount,
      limit: limitNum,
      offset: offsetNum,
      facets: facetMap
    });
  } catch (e) {
    logger.error({ event: 'search_error', error: e.message }, '[API]');
    res.status(500).json({ error: 'Erreur lors de la recherche', code: 'SEARCH_QUERY_FAILED' });
  }
});

/**
 * GET /api/search/error-directory
 * 
 * Répertoire des erreurs avec agrégations et statuts
 * Retourne les error_groups avec counts, retours détectés, etc.
 */
router.get('/error-directory', async (req, res) => {
  try {
    const scope = userScope(req);
    const {
      status = null, // open|resolved|returned
      limit = 50,
      offset = 0
    } = req.query;

    const requestedLimit = Number.parseInt(limit, 10);
    const requestedOffset = Number.parseInt(offset, 10);
    const limitNum = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 100)
      : 50;
    const offsetNum = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? requestedOffset
      : 0;

    let whereConditions = ['1=1'];
    let params = [];

    if (scope.sql) {
      whereConditions.push(scope.sql.trim().replace(/^AND\s+/i, ''));
      params.push(...scope.params);
    }

    if (status && ['open', 'resolved', 'returned'].includes(status)) {
      whereConditions.push('status = ?');
      params.push(status);
    }

    const whereClause = whereConditions.join(' AND ');

    // Compter le total
    const [countResult] = await pool.execute(
      `SELECT COUNT(*) as total FROM error_groups WHERE ${whereClause}`,
      params
    );
    const totalCount = countResult[0]?.total || 0;

    // Fetch error groups avec contexte
    const [groups] = await pool.execute(
      `SELECT 
        id, fingerprint, title, event_type, severity_max, occurrence_count,
        first_seen, last_seen, previous_seen, resolved_at, returned_at, return_count,
        return_reason, source_server, service, error_type, status
       FROM error_groups 
       WHERE ${whereClause}
       ORDER BY last_seen DESC
       LIMIT ${limitNum} OFFSET ${offsetNum}`,
      params
    );

    // Enrichir avec logs récents et tendances
    const enriched = [];
    for (const group of groups) {
      // Logs récents pour ce fingerprint
      const logScope = scope.sql ? `AND ${scope.sql.replace('AND', '')}` : '';
      const [recentLogs] = await pool.execute(
        `SELECT id, timestamp, message, log_level FROM logs 
         WHERE fingerprint = ? ${logScope}
         ORDER BY timestamp DESC 
         LIMIT 3`,
        [group.fingerprint, ...(scope.params || [])]
      );

      enriched.push({
        ...group,
        recent_logs: recentLogs,
        days_since_last_seen: group.last_seen 
          ? Math.floor((Date.now() - new Date(group.last_seen).getTime()) / (24 * 60 * 60 * 1000))
          : null,
        is_returning: group.status === 'returned'
      });
    }

    res.json({
      error_groups: enriched,
      total_count: totalCount,
      limit: limitNum,
      offset: offsetNum
    });
  } catch (e) {
    logger.error({ event: 'error_directory_error', error: e.message }, '[API]');
    res.status(500).json({ error: 'Erreur lors de la récupération du répertoire des erreurs', code: 'SEARCH_ERROR_DIRECTORY_FAILED' });
  }
});

/**
 * GET /api/search/trends
 * 
 * Tendances temporelles pour dashboard
 * - Compte logs par niveau sur les dernières heures/jours
 * - Top erreurs par occurrence et sévérité
 * - Services/modules les plus actifs
 */
router.get('/trends', async (req, res) => {
  try {
    const scope = userScope(req);
    const { window_hours = 24 } = req.query;
    const windowHours = Math.min(parseInt(window_hours) || 24, 8760); // Augmenté à 1 an pour historique

    // Compter les logs par niveau sur la fenêtre
    const [byLevel] = await pool.execute(
      `SELECT log_level, COUNT(*) as count
       FROM logs 
       WHERE imported_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) ${scope.sql || ''}
       GROUP BY log_level
       ORDER BY CASE log_level WHEN 'FATAL' THEN 1 WHEN 'CRITICAL' THEN 2 WHEN 'ERROR' THEN 3 WHEN 'WARNING' THEN 4 WHEN 'INFO' THEN 5 WHEN 'DEBUG' THEN 6 ELSE 7 END`,
      [windowHours, ...(scope.params || [])]
    );

    // Top 10 erreurs par occurrence
    const [topErrors] = await pool.execute(
      `SELECT 
        fingerprint, 
        MAX(error_type) as error_type, 
        MAX(event_type) as event_type, 
        COUNT(*) as count, 
        MAX(timestamp) as lastSeen,
        MAX(message) as message,
        MAX(service) as source
       FROM logs 
       WHERE imported_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) 
         AND log_level IN ('ERROR', 'CRITICAL', 'FATAL') ${scope.sql || ''}
       GROUP BY fingerprint
       ORDER BY count DESC
       LIMIT 10`,
      [windowHours, ...(scope.params || [])]
    );

    // Top services
    const [topServices] = await pool.execute(
      `SELECT service, COUNT(*) as count, 
              COUNT(CASE WHEN log_level IN ('ERROR', 'CRITICAL', 'FATAL') THEN 1 END) as error_count
       FROM logs 
       WHERE imported_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) AND service IS NOT NULL ${scope.sql || ''}
       GROUP BY service
       ORDER BY count DESC
       LIMIT 10`,
      [windowHours, ...(scope.params || [])]
    );

    // Top modules
    const [topModules] = await pool.execute(
      `SELECT module, COUNT(*) as count, 
              COUNT(CASE WHEN log_level IN ('ERROR', 'CRITICAL', 'FATAL') THEN 1 END) as error_count
       FROM logs 
       WHERE imported_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) AND module IS NOT NULL ${scope.sql || ''}
       GROUP BY module
       ORDER BY count DESC
       LIMIT 10`,
      [windowHours, ...(scope.params || [])]
    );

    // Ingestion throughput (basé sur imported_at pour voir les imports récents)
    const [hourly] = await pool.execute(
      `SELECT 
        DATE_FORMAT(imported_at, '%Y-%m-%d %H:00') as date, 
        COUNT(*) as count,
        COUNT(CASE WHEN log_level IN ('ERROR', 'CRITICAL', 'FATAL') THEN 1 END) as errorCount
       FROM logs 
       WHERE imported_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) ${scope.sql || ''}
       GROUP BY date
       ORDER BY date DESC`,
      [windowHours, ...(scope.params || [])]
    );

    res.json({
      window_hours: windowHours,
      byLevel: byLevel,
      topErrors: topErrors,
      topServices: topServices,
      topModules: topModules,
      trends: hourly
    });
  } catch (e) {
    logger.error({ event: 'trends_error', error: e.message }, '[API]');
    res.status(500).json({ error: 'Erreur lors du calcul des tendances', code: 'SEARCH_TRENDS_FAILED' });
  }
});

/**
 * GET /api/search/metadata
 * 
 * Récupère les vocabulaires uniques pour les filtres (autocomplete)
 * - services, modules, sources, error_types, utilisateurs
 */
router.get('/metadata', async (req, res) => {
  try {
    const scope = userScope(req);

    const [services] = await pool.execute(
      `SELECT DISTINCT service FROM logs
       WHERE service IS NOT NULL AND TRIM(service) <> ''
         AND LOWER(TRIM(service)) NOT IN ('unknown', 'inconnu', 'n/a', 'na', 'null', '-')
         ${scope.sql || ''}
       ORDER BY service LIMIT 500`,
      scope.params || []
    );

    const [modules] = await pool.execute(
      `SELECT DISTINCT module FROM logs WHERE module IS NOT NULL ${scope.sql || ''} LIMIT 100`,
      scope.params || []
    );

    const [sources] = await pool.execute(
      `SELECT DISTINCT COALESCE(NULLIF(source, ''), NULLIF(source_server, ''), NULLIF(source_system, ''), NULLIF(log_source, ''),
         (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id)) AS source
       FROM logs
       WHERE COALESCE(NULLIF(source, ''), NULLIF(source_server, ''), NULLIF(source_system, ''), NULLIF(log_source, ''),
         (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id)) IS NOT NULL
         AND LOWER(TRIM(COALESCE(NULLIF(source, ''), NULLIF(source_server, ''), NULLIF(source_system, ''), NULLIF(log_source, ''),
           (SELECT filename FROM import_jobs AS source_job WHERE source_job.id = logs.import_job_id)))) NOT IN ('unknown', 'inconnu', 'n/a', 'na', 'null', '-')
       ${scope.sql || ''}
       ORDER BY source LIMIT 1000`,
      scope.params || []
    );

    const [errorTypes] = await pool.execute(
      `SELECT DISTINCT error_type FROM logs WHERE error_type IS NOT NULL ${scope.sql || ''} LIMIT 100`,
      scope.params || []
    );

    const [users] = await pool.execute(
      `SELECT DISTINCT target_user FROM logs
       WHERE target_user IS NOT NULL AND TRIM(target_user) <> ''
         AND LOWER(TRIM(target_user)) NOT IN ('unknown', 'inconnu', 'n/a', 'na', 'null', '-')
         ${scope.sql || ''}
       ORDER BY target_user LIMIT 500`,
      scope.params || []
    );

    res.json({
      services: services.map(r => r.service).filter(value => isUsefulMetadataValue(value, 'service')),
      modules: modules.map(r => r.module).filter(value => isUsefulMetadataValue(value, 'module')),
      sources: sources.map(r => r.source).filter(value => isUsefulMetadataValue(value, 'source')),
      error_types: errorTypes.map(r => r.error_type).filter(value => isUsefulMetadataValue(value, 'error_type')),
      target_users: users.map(r => r.target_user).filter(value => isUsefulMetadataValue(value, 'target_user'))
    });
  } catch (e) {
    logger.error({ event: 'metadata_error', error: e.message }, '[API]');
    res.status(500).json({ error: 'Erreur lors de la récupération des métadonnées', code: 'SEARCH_METADATA_FAILED' });
  }
});

function normalizeTimestamp(ts) {
  if (!ts) return null;
  const str = String(ts).trim();
  
  // UNIX timestamp (10-13 digits)
  if (/^\d{10,13}$/.test(str)) {
    return new Date(parseInt(str) * (str.length === 10 ? 1000 : 1)).toISOString().slice(0, 19).replace('T', ' ');
  }
  
  // FIX #7: Format DD/MM/YYYY HH:mm:ss ou DD/MM/YYYY (format français)
  const frMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?/);
  if (frMatch) {
    const time = frMatch[4] || '00:00:00';
    return `${frMatch[3]}-${frMatch[2]}-${frMatch[1]} ${time}`;
  }
  
  // ISO 8601 already valid
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 19);
  }
  
  return null;
}

export default router;
