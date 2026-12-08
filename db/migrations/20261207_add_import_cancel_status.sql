-- Add cooperative import cancellation without removing or reordering existing
-- import job states. The request timestamp is separate from the terminal state
-- so a running worker can finish its current committed batch safely.

SET @status_type = (
  SELECT column_type
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'import_jobs'
    AND column_name = 'status'
  LIMIT 1
);

SET @sql = CASE
  WHEN LOWER(@status_type) LIKE '%cancelled%' THEN 'SELECT 1'
  ELSE CONCAT(
    'ALTER TABLE `import_jobs` MODIFY COLUMN `status` ',
    LEFT(@status_type, CHAR_LENGTH(@status_type) - 1),
    ',''cancelled'') DEFAULT ''pending'''
  )
END;

PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @cancel_column_exists = (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'import_jobs'
    AND column_name = 'cancel_requested_at'
);

SET @sql = IF(
  @cancel_column_exists > 0,
  'SELECT 1',
  'ALTER TABLE `import_jobs` ADD COLUMN `cancel_requested_at` DATETIME DEFAULT NULL AFTER `import_summary`'
);

PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
