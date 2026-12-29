-- Ajoute logs.batch_id : identifiant de lot pour l'ingestion HTTP temps réel
-- et les sources externes (externalLogSourceService). Le code insère déjà
-- cette colonne ; sans elle tout INSERT échoue (Unknown column 'batch_id').
-- Idempotent : vérifie l'existence avant ALTER.
SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'logs' AND COLUMN_NAME = 'batch_id'
);
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE logs ADD COLUMN batch_id VARCHAR(64) NULL AFTER classification_confidence',
  'SELECT ''Column logs.batch_id already exists''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Index pour les requêtes de stats par lot (routes/logs-ingestion.js).
SET @idx_exists = (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'logs' AND INDEX_NAME = 'idx_logs_batch_id'
);
SET @sql = IF(@idx_exists = 0,
  'CREATE INDEX idx_logs_batch_id ON logs (batch_id)',
  'SELECT ''Index idx_logs_batch_id already exists''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
