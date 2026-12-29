import { Router } from 'express';
import pool from '../config/database.js';
import logger from '../config/logger.js';
import { recordAudit } from '../middleware/audit.js';
import { sharedLinkLimiter } from '../lib/rateLimiter.js';

const router = Router();

const TOKEN_RE = /^[0-9a-f]{64}$/;
const MAX_LINK_LOGS = 500;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSharedPage({ title, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} — LogSystem</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f5f6f8; color: #1f2937; }
  .wrap { max-width: 960px; margin: 2rem auto; padding: 0 1rem; }
  .card { background: #fff; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,.08); padding: 1.5rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .muted { color: #6b7280; font-size: .875rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: .85rem; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  th { background: #f9fafb; font-weight: 600; }
  .msg { white-space: pre-wrap; word-break: break-word; max-width: 40rem; }
  .lvl-ERROR, .lvl-CRITICAL, .lvl-FATAL { color: #b91c1c; font-weight: 600; }
  .lvl-WARN, .lvl-WARNING { color: #b45309; }
  .lvl-DEBUG, .lvl-TRACE { color: #6b7280; }
</style>
</head>
<body><div class="wrap"><div class="card">${bodyHtml}</div></div></body>
</html>`;
}

function invalidLinkPage() {
  return renderSharedPage({
    title: 'Lien invalide',
    bodyHtml: `<h1>Lien invalide ou expiré</h1>
      <p class="muted">Ce lien de partage n'existe pas ou a expiré. Demandez à la personne qui vous l'a envoyé de en générer un nouveau.</p>`,
  });
}

function sendInvalid(res) {
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  return res.status(404).send(invalidLinkPage());
}

/**
 * GET /shared/:token — page publique en lecture seule.
 * Le token est l'id aléatoire 256 bits de shared_links ; le lien fait
 * office d'autorisation. Aucune donnée de compte créateur n'est exposée.
 */
router.get('/:token', sharedLinkLimiter, async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!TOKEN_RE.test(token)) return sendInvalid(res);

    const [links] = await pool.query(
      'SELECT id, user_id, log_ids, expires_at, created_at FROM shared_links WHERE id = ?',
      [token]
    );
    const link = links[0];
    if (!link || new Date(link.expires_at).getTime() <= Date.now()) {
      return sendInvalid(res);
    }

    // mysql2 parse déjà les colonnes JSON : log_ids peut arriver en tableau.
    let rawIds = link.log_ids;
    if (typeof rawIds === 'string') {
      try { rawIds = JSON.parse(rawIds); } catch (_) { rawIds = null; }
    }
    const ids = [...new Set(
      (Array.isArray(rawIds) ? rawIds : [])
        .map(Number)
        .filter(n => Number.isSafeInteger(n) && n > 0)
    )].slice(0, MAX_LINK_LOGS);
    if (ids.length === 0) return sendInvalid(res);

    const placeholders = ids.map(() => '?').join(',');
    const [logs] = await pool.query(
      `SELECT timestamp, log_level, message, service, source, module
       FROM logs WHERE id IN (${placeholders})
       ORDER BY timestamp DESC LIMIT ${MAX_LINK_LOGS}`,
      ids
    );

    // Tracking — fire-and-forget, ne bloque pas la réponse
    pool.execute(
      'UPDATE shared_links SET access_count = access_count + 1, last_accessed = NOW() WHERE id = ?',
      [link.id]
    ).catch(() => {});

    recordAudit({
      userId: null,
      action: 'share_link_accessed',
      resourceType: 'shared_link',
      resourceId: link.id,
      details: { log_count: logs.length, owner_user_id: link.user_id },
      ipAddress: req.ip,
      status: 'success',
    });

    const fmtTs = (v) => {
      if (!v) return '';
      const d = v instanceof Date ? v : new Date(v);
      return Number.isNaN(d.getTime()) ? escapeHtml(v) : d.toISOString().slice(0, 19).replace('T', ' ');
    };
    const rows = logs.map(l => `
      <tr>
        <td>${fmtTs(l.timestamp)}</td>
        <td class="lvl-${escapeHtml(l.log_level)}">${escapeHtml(l.log_level)}</td>
        <td class="msg">${escapeHtml(l.message)}</td>
        <td>${escapeHtml(l.service)}</td>
        <td>${escapeHtml(l.source)}</td>
      </tr>`).join('');

    const sharedOn = link.created_at ? new Date(link.created_at).toISOString().slice(0, 10) : '';
    const bodyHtml = `
      <h1>Logs partagés</h1>
      <p class="muted">${logs.length} log(s) — partagés le ${escapeHtml(sharedOn)} · lien valable jusqu'au ${escapeHtml(new Date(link.expires_at).toISOString().slice(0, 10))}</p>
      <table>
        <thead><tr><th>Date</th><th>Niveau</th><th>Message</th><th>Service</th><th>Source</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5" class="muted">Aucun log disponible pour ce lien.</td></tr>'}</tbody>
      </table>`;

    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    return res.send(renderSharedPage({ title: 'Logs partagés', bodyHtml }));
  } catch (err) {
    logger.error({ event: 'shared_link_view_error', error: err.message }, '[SHARED]');
    if (!res.headersSent) return sendInvalid(res);
    return res.end();
  }
});

export default router;
