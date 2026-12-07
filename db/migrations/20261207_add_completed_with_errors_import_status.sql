-- Add a terminal status for imports that inserted valid rows and rejected
-- malformed JSONL rows (or encountered other recoverable per-row errors).
-- Append the value to the existing ENUM definition so all existing values and
-- their order are preserved. The migration only changes import_jobs.status.

SET @status_type = (
  SELECT column_type
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'import_jobs'
    AND column_name = 'status'
  LIMIT 1
);

SET @sql = CASE
  WHEN LOWER(@status_type) LIKE '%completed_with_errors%' THEN 'SELECT 1'
  ELSE CONCAT(
    'ALTER TABLE `import_jobs` MODIFY COLUMN `status` ',
    LEFT(@status_type, CHAR_LENGTH(@status_type) - 1),
    ',''completed_with_errors'') DEFAULT ''pending'''
  )
END;

PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
