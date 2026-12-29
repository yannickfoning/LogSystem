/**
 * LogSystem v6 — Route-specific rate limiters
 */
import rateLimit from 'express-rate-limit';

export const importLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: parseInt(process.env.IMPORT_RATE_MAX || '10', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop d'imports. Réessayez dans 1 heure.", code: 'RATE_LIMIT_IMPORT' },
  keyGenerator: (req) => req.session?.user?.id?.toString() || req.ip,
});

export const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.SEARCH_RATE_MAX || '100', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de recherches. Réessayez dans une minute.', code: 'RATE_LIMIT_SEARCH' },
  keyGenerator: (req) => req.session?.user?.id?.toString() || req.ip,
});

export const sharedLinkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.SHARED_LINK_RATE_MAX || '30', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests', code: 'RATE_LIMIT_SHARED_LINK' },
  keyGenerator: (req) => req.ip,
});

export const ingestLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.INGEST_RATE_MAX || '1000', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes d\'ingestion. Réessayez dans une minute.', code: 'RATE_LIMIT_INGESTION' },
  keyGenerator: (req) => req.session?.user?.id?.toString() || req.ip,
});

export default { importLimiter, searchLimiter, sharedLinkLimiter, ingestLimiter };
