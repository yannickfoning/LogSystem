const ERROR_LEVELS = ['ERROR', 'CRITICAL', 'FATAL'];

/**
 * Refresh error-group counters and dates from the source log rows.
 * The error_groups table is a cache; logs is the authoritative occurrence count.
 */
export async function upsertErrorGroupsFromLogs(conn, userId, records, returnGapDays = 7) {
  const candidates = new Map();
  for (const record of records) {
    const fingerprint = String(record.fingerprint || '').trim();
    const level = String(record.log_level || '').toUpperCase();
    if (!fingerprint || !ERROR_LEVELS.includes(level)) continue;

    if (!candidates.has(fingerprint)) {
      candidates.set(fingerprint, {
        fingerprint,
        title: String(record.message || '').slice(0, 500),
        eventType: record.event_type || null,
        sourceServer: record.source_server || null,
        service: record.service || null,
        errorType: record.error_type || null,
      });
    }
  }

  const fingerprints = [...candidates.keys()].sort();
  if (fingerprints.length === 0) return 0;

  const placeholders = fingerprints.map(() => '?').join(',');
  const [actualGroups] = await conn.query(
    `SELECT fingerprint,
       COUNT(*) AS occurrence_count,
       MIN(timestamp) AS first_seen,
       MAX(timestamp) AS last_seen,
       CASE MAX(CASE log_level WHEN 'FATAL' THEN 3 WHEN 'CRITICAL' THEN 2 WHEN 'ERROR' THEN 1 ELSE 0 END)
         WHEN 3 THEN 'FATAL'
         WHEN 2 THEN 'CRITICAL'
         ELSE 'ERROR'
       END AS severity_max,
       MAX(event_type) AS event_type,
       MAX(source_server) AS source_server,
       MAX(service) AS service,
       MAX(error_type) AS error_type
     FROM logs
     WHERE user_id <=> ?
       AND fingerprint IN (${placeholders})
       AND log_level IN ('ERROR', 'CRITICAL', 'FATAL')
     GROUP BY fingerprint
     ORDER BY fingerprint`,
    [userId ?? null, ...fingerprints]
  );

  if (actualGroups.length === 0) return 0;

  const values = actualGroups.map(group => {
    const candidate = candidates.get(group.fingerprint) || {};
    return [
      group.fingerprint,
      candidate.title || group.error_type || group.event_type || 'Erreur inconnue',
      group.event_type || candidate.eventType,
      group.severity_max,
      Number(group.occurrence_count),
      group.first_seen,
      group.last_seen,
      group.source_server || candidate.sourceServer,
      group.service || candidate.service,
      group.error_type || candidate.errorType,
      userId ?? null,
    ];
  });
  const valuePlaceholders = values.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(',');
  const flatValues = values.flat();

  await conn.query(
    `INSERT INTO error_groups (
       fingerprint, title, event_type, severity_max, occurrence_count,
       first_seen, last_seen, source_server, service, error_type, user_id
     ) VALUES ${valuePlaceholders}
     ON DUPLICATE KEY UPDATE
       occurrence_count = VALUES(occurrence_count),
       previous_seen = IF(VALUES(last_seen) > error_groups.last_seen, error_groups.last_seen, error_groups.previous_seen),
       return_reason = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, VALUES(last_seen)) >= ?)
         AND VALUES(last_seen) > error_groups.last_seen,
         CONCAT('Erreur deja observee le ', DATE_FORMAT(error_groups.first_seen, '%Y-%m-%d %H:%i:%s'),
                ', absente depuis ', TIMESTAMPDIFF(DAY, error_groups.last_seen, VALUES(last_seen)),
                ' jour(s), puis reapparue le ', DATE_FORMAT(VALUES(last_seen), '%Y-%m-%d %H:%i:%s')),
         error_groups.return_reason
       ),
       returned_at = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, VALUES(last_seen)) >= ?)
         AND VALUES(last_seen) > error_groups.last_seen,
         VALUES(last_seen),
         error_groups.returned_at
       ),
       return_count = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, VALUES(last_seen)) >= ?)
         AND VALUES(last_seen) > error_groups.last_seen,
         error_groups.return_count + 1,
         error_groups.return_count
       ),
       status = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, VALUES(last_seen)) >= ?)
         AND VALUES(last_seen) > error_groups.last_seen,
         'returned',
         IF(VALUES(last_seen) > error_groups.last_seen, 'open', error_groups.status)
       ),
       first_seen = VALUES(first_seen),
       last_seen = VALUES(last_seen),
       source_server = COALESCE(VALUES(source_server), error_groups.source_server),
       service = COALESCE(VALUES(service), error_groups.service),
       error_type = COALESCE(VALUES(error_type), error_groups.error_type),
       severity_max = IF(
         CASE VALUES(severity_max) WHEN 'DEBUG' THEN 1 WHEN 'INFO' THEN 2 WHEN 'WARNING' THEN 3 WHEN 'ERROR' THEN 4 WHEN 'CRITICAL' THEN 5 WHEN 'FATAL' THEN 6 ELSE 0 END >
         CASE error_groups.severity_max WHEN 'DEBUG' THEN 1 WHEN 'INFO' THEN 2 WHEN 'WARNING' THEN 3 WHEN 'ERROR' THEN 4 WHEN 'CRITICAL' THEN 5 WHEN 'FATAL' THEN 6 ELSE 0 END,
         VALUES(severity_max),
         error_groups.severity_max
       )`,
    [...flatValues, returnGapDays, returnGapDays, returnGapDays, returnGapDays]
  );

  return actualGroups.length;
}

/**
 * Refresh error groups once after an import finishes.
 *
 * Recounting every fingerprint against the full logs table for each 500-row
 * batch makes large imports progressively slower (and can leave a job looking
 * frozen). This performs the same recount for fingerprints touched by the job
 * in one database-side aggregation.
 */
export async function refreshErrorGroupsForImport(conn, userId, jobId, returnGapDays = 7) {
  const [result] = await conn.query(
    `INSERT INTO error_groups (
       fingerprint, title, event_type, severity_max, occurrence_count,
       first_seen, last_seen, source_server, service, error_type, user_id
     )
     SELECT aggregate_rows.fingerprint, aggregate_rows.title, aggregate_rows.event_type, aggregate_rows.severity_max,
       aggregate_rows.occurrence_count, aggregate_rows.first_seen, aggregate_rows.last_seen,
       aggregate_rows.source_server, aggregate_rows.service, aggregate_rows.error_type, aggregate_rows.user_id
     FROM (
       SELECT logs.fingerprint,
         MAX(LEFT(logs.message, 500)) AS title,
         MAX(logs.event_type) AS event_type,
         CASE MAX(CASE logs.log_level WHEN 'FATAL' THEN 3 WHEN 'CRITICAL' THEN 2 WHEN 'ERROR' THEN 1 ELSE 0 END)
           WHEN 3 THEN 'FATAL'
           WHEN 2 THEN 'CRITICAL'
           ELSE 'ERROR'
         END AS severity_max,
         COUNT(*) AS occurrence_count,
         MIN(logs.timestamp) AS first_seen,
         MAX(logs.timestamp) AS last_seen,
         MAX(logs.source_server) AS source_server,
         MAX(logs.service) AS service,
         MAX(logs.error_type) AS error_type,
         MAX(logs.user_id) AS user_id
       FROM logs
       INNER JOIN (
         SELECT DISTINCT fingerprint
         FROM logs
         WHERE import_job_id = ?
           AND user_id <=> ?
           AND log_level IN ('ERROR', 'CRITICAL', 'FATAL')
       ) AS touched ON touched.fingerprint = logs.fingerprint
       WHERE logs.user_id <=> ?
         AND logs.log_level IN ('ERROR', 'CRITICAL', 'FATAL')
       GROUP BY logs.fingerprint
     ) AS aggregate_rows
     ON DUPLICATE KEY UPDATE
       occurrence_count = aggregate_rows.occurrence_count,
       previous_seen = IF(aggregate_rows.last_seen > error_groups.last_seen, error_groups.last_seen, error_groups.previous_seen),
       return_reason = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, aggregate_rows.last_seen) >= ?)
         AND aggregate_rows.last_seen > error_groups.last_seen,
         CONCAT('Erreur deja observee le ', DATE_FORMAT(error_groups.first_seen, '%Y-%m-%d %H:%i:%s'),
                ', absente depuis ', TIMESTAMPDIFF(DAY, error_groups.last_seen, aggregate_rows.last_seen),
                ' jour(s), puis reapparue le ', DATE_FORMAT(aggregate_rows.last_seen, '%Y-%m-%d %H:%i:%s')),
         error_groups.return_reason
       ),
       returned_at = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, aggregate_rows.last_seen) >= ?)
         AND aggregate_rows.last_seen > error_groups.last_seen,
         aggregate_rows.last_seen,
         error_groups.returned_at
       ),
       return_count = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, aggregate_rows.last_seen) >= ?)
         AND aggregate_rows.last_seen > error_groups.last_seen,
         error_groups.return_count + 1,
         error_groups.return_count
       ),
       status = IF(
         (error_groups.status = 'resolved' OR TIMESTAMPDIFF(DAY, error_groups.last_seen, aggregate_rows.last_seen) >= ?)
         AND aggregate_rows.last_seen > error_groups.last_seen,
         'returned',
         IF(aggregate_rows.last_seen > error_groups.last_seen, 'open', error_groups.status)
       ),
       first_seen = aggregate_rows.first_seen,
       last_seen = aggregate_rows.last_seen,
       source_server = COALESCE(aggregate_rows.source_server, error_groups.source_server),
       service = COALESCE(aggregate_rows.service, error_groups.service),
       error_type = COALESCE(aggregate_rows.error_type, error_groups.error_type),
       severity_max = IF(
         CASE aggregate_rows.severity_max WHEN 'DEBUG' THEN 1 WHEN 'INFO' THEN 2 WHEN 'WARNING' THEN 3 WHEN 'ERROR' THEN 4 WHEN 'CRITICAL' THEN 5 WHEN 'FATAL' THEN 6 ELSE 0 END >
         CASE error_groups.severity_max WHEN 'DEBUG' THEN 1 WHEN 'INFO' THEN 2 WHEN 'WARNING' THEN 3 WHEN 'ERROR' THEN 4 WHEN 'CRITICAL' THEN 5 WHEN 'FATAL' THEN 6 ELSE 0 END,
         aggregate_rows.severity_max,
         error_groups.severity_max
       )`,
    [jobId, userId ?? null, userId ?? null, returnGapDays, returnGapDays, returnGapDays, returnGapDays]
  );

  return Number(result.affectedRows) || 0;
}
