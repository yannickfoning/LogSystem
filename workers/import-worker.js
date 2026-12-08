import logger from '../config/logger.js';
import pool from '../config/database.js';
import { extractLogFiles, extractRarToDirectory, extractZipToDirectory, isArchive, mapArchiveError } from '../lib/processing/archiveHandler.js';
import { parseLogContent, detectFormat } from '../lib/processing/universalParser.js';
import {
  countPhysicalLines,
  LARGE_IMPORT_BATCH_SIZE,
  resolveImportBatchSize,
  shouldCountPhysicalLines,
} from '../lib/processing/importBatchSizing.js';
import { normalizeMessage } from '../lib/processing/normalize.js';
import { classifyLog } from '../lib/processing/classify.js';
import { generateFingerprint } from '../lib/processing/fingerprint.js';
import { normalizeLevel } from '../services/logLevelUtils.js';
import { invalidateDashboard } from '../services/cacheService.js';
import { refreshErrorGroupsForImport } from '../services/errorGroupService.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Large file threshold for streaming (10MB)
const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024;
// Insert batch size: each batch = 1 transaction = ~4 DB round-trips.
// TiDB serverless latency (~200ms Render->Tokyo) makes small batches the bottleneck.
const INSERT_BATCH_SIZE = Math.max(500, Number.parseInt(process.env.IMPORT_INSERT_BATCH_SIZE || '3000', 10) || 3000);
// Update import_jobs progress only every N batches to save 1 round-trip per batch.
const STATUS_UPDATE_EVERY_N_BATCHES = Math.max(1, Number.parseInt(process.env.IMPORT_STATUS_EVERY_N_BATCHES || '5', 10) || 5);
const MAX_NESTED_ARCHIVE_DEPTH = Math.max(0, Number.parseInt(process.env.MAX_ARCHIVE_DEPTH || '3', 10) || 3);

// Répertoires de dépôt selon le cahier des charges
const UPLOAD_DEPOT_DIR = path.resolve(process.cwd(), process.env.UPLOAD_DEPOT_DIR || path.join('uploads', 'depot'));
// Chemin ASCII uniquement (évite les échecs mkdir/rename sur Linux/Render)
const UPLOAD_TRAITED_DIR = path.resolve(process.cwd(), process.env.UPLOAD_TRAITED_DIR || path.join('uploads', 'processed'));

class ImportCancelledError extends Error {
  constructor(jobId) {
    super('Import annulé à la demande de l’utilisateur. Les lignes déjà importées sont conservées.');
    this.name = 'ImportCancelledError';
    this.jobId = jobId;
  }
}

// Créer les répertoires au démarrage
[UPLOAD_DEPOT_DIR, UPLOAD_TRAITED_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    logger.info({ event: 'directory_created', directory: dir }, '[IMPORT-WORKER]');
  }
});

class ImportWorker {
  constructor(concurrency = 3) {
    this.queue = [];
    this.processing = 0;
    this.concurrency = concurrency;
    this.activeJobs = new Map(); // Track currently processing jobs
  }

  // Ajouter un job à la queue
  async enqueue(jobId, sourcePath, filename, userId, source, service, locale) {
    logger.info({ event: 'import_enqueue_called', jobId, filename, userId }, '[IMPORT-WORKER]');

    this.queue.push({
      jobId,
      sourcePath,
      filename,
      userId,
      source,
      service,
      locale,
      createdAt: Date.now()
    });

    this.activeJobs.set(jobId, { status: 'queued', createdAt: Date.now() });

    logger.info({
      event: 'import_queued',
      jobId,
      queue_length: this.queue.length,
      filename
    }, '[IMPORT-WORKER]');

    this.process();
  }

  async cancelQueuedJob(jobId) {
    const index = this.queue.findIndex(job => String(job.jobId) === String(jobId));
    if (index < 0) return false;

    const [job] = this.queue.splice(index, 1);
    try {
      if (job.sourcePath && fs.existsSync(job.sourcePath)) fs.unlinkSync(job.sourcePath);
    } catch (error) {
      logger.warn({ event: 'queued_import_file_cleanup_failed', jobId, error: error.message }, '[IMPORT-WORKER]');
    }

    const summary = JSON.stringify({ total: 0, processed: 0, inserted: 0, skipped: 0, errors: 0, partial: true });
    await pool.execute(
      `UPDATE import_jobs SET status = 'cancelled', processed_lines = 0, successful_lines = 0,
       skipped_lines = 0, error_count = 0, error_message = ?, import_summary = ?,
       completed_at = NOW(), updated_at = NOW()
       WHERE id = ? AND cancel_requested_at IS NOT NULL AND status NOT IN ('completed', 'completed_with_errors', 'failed', 'cancelled')`,
      ['Import annulé avant son démarrage.', summary, jobId]
    );
    this.activeJobs.set(jobId, { status: 'cancelled', completedAt: Date.now(), processedLines: 0, successfulLines: 0 });
    logger.info({ event: 'queued_import_cancelled', jobId }, '[IMPORT-WORKER]');
    return true;
  }

  async isCancellationRequested(jobId) {
    const [rows] = await pool.execute('SELECT cancel_requested_at FROM import_jobs WHERE id = ?', [jobId]);
    return Boolean(rows[0]?.cancel_requested_at);
  }

  // Traiter les jobs en parallèle
  async process() {
    logger.info({ event: 'worker_process_called', processing: this.processing, queue_length: this.queue.length, concurrency: this.concurrency }, '[IMPORT-WORKER]');

    while (this.processing < this.concurrency && this.queue.length > 0) {
      this.processing++;
      const job = this.queue.shift();

      logger.info({ event: 'worker_starting_job', jobId: job.jobId, filename: job.filename }, '[IMPORT-WORKER]');

      this.handleJob(job)
        .catch(e => {
          logger.error({ event: 'job_error', jobId: job.jobId, error: e.message }, '[IMPORT-WORKER]');
          this.activeJobs.set(job.jobId, { status: 'failed', error: e.message });
        })
        .finally(() => {
          this.processing--;
          this.process(); // Continue processing next jobs
        });
    }
  }

  // Traiter UN job complet avec dissociation import/décompte
  async handleJob({ jobId, sourcePath, filename, userId, source, service, locale }) {
    let filePath = null;
    let extractionDirectory = null;
    let uniqueFilename = null;
    let totalLines = 0;
    let processedFiles = 0;
    let streamingStarted = false;
    let streamingStats = { processedLines: 0, successfulLines: 0, skippedLines: 0, errorCount: 0 };
    let jsonlRejectedLineCount = 0;
    const jsonlRejectedLines = [];
    const fileParseErrors = [];
    const MAX_REJECTED_LINE_DETAILS = 100;
    const recordJsonlParseError = (fileName, issue) => {
      jsonlRejectedLineCount++;
      totalLines++;
      streamingStats.processedLines++;
      streamingStats.errorCount++;
      if (jsonlRejectedLines.length < MAX_REJECTED_LINE_DETAILS) {
        jsonlRejectedLines.push({
          filename: path.basename(fileName || filename),
          lineNumber: issue.lineNumber,
          reason: issue.reason,
        });
      }
    };
    const buildImportSummary = ({ partial = false } = {}) => ({
      total: totalLines,
      processed: streamingStats.processedLines,
      inserted: streamingStats.successfulLines,
      skipped: streamingStats.skippedLines,
      errors: streamingStats.errorCount,
      partial,
      rejectedLineCount: jsonlRejectedLineCount,
      rejectedLines: jsonlRejectedLines,
      rejectedLineDetailsTruncated: Math.max(0, jsonlRejectedLineCount - jsonlRejectedLines.length),
    });
    try {
      this.activeJobs.set(jobId, { status: 'processing', startedAt: Date.now() });

      // ÉTAPE 1: DÉPÔT - Placer le fichier dans le répertoire de dépôt
      // Keep worker states within the deployed import_jobs enum. Older Docker
      // volumes may not have the optional 'depositing'/'counting' enum values.
      await this.updateJobStatus(jobId, 'processing', 0, 0);
      if (await this.isCancellationRequested(jobId)) throw new ImportCancelledError(jobId);

      uniqueFilename = `${jobId}_${path.basename(filename)}`;
      filePath = path.join(UPLOAD_DEPOT_DIR, uniqueFilename);
      try {
        fs.renameSync(sourcePath, filePath);
      } catch (moveError) {
        if (moveError.code !== 'EXDEV') throw moveError;
        fs.copyFileSync(sourcePath, filePath);
        fs.unlinkSync(sourcePath);
      }
      logger.info({ event: 'file_deposited', jobId, filePath }, '[IMPORT-WORKER]');

      // ÉTAPE 2: EXTRACTION - Extraire l'archive si nécessaire
      await this.updateJobStatus(jobId, 'extracting', 0, 0);

      let filesToProcess;
      const archiveExtension = path.extname(filename).toLowerCase();
      if (archiveExtension === '.rar' || archiveExtension === '.zip') {
        extractionDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), `logsystem-${jobId}-`));
        logger.info({ event: 'archive_extraction_start', jobId, filename, type: archiveExtension.slice(1), mode: 'disk' });
        const extractedFiles = archiveExtension === '.rar'
          ? await extractRarToDirectory(filePath, filename, extractionDirectory)
          : await extractZipToDirectory(filePath, filename, extractionDirectory);
        filesToProcess = extractedFiles.map(file => ({ ...file, archiveDepth: 0 }));
        logger.info({
          event: 'archive_extraction_success',
          jobId,
          validLogs: filesToProcess.length,
          mode: 'disk',
        });
      } else {
        const buffer = fs.readFileSync(filePath);
        if (isArchive(filename, buffer)) {
          logger.info({ event: 'archive_extraction_start', jobId, filename, type: path.extname(filename) });

          try {
            filesToProcess = await extractLogFiles(buffer, filename);

            if (filesToProcess.length === 0) {
              throw new Error('Aucun fichier log valide trouvé dans l\'archive');
            }

            logger.info({
              event: 'archive_extraction_success',
              jobId,
              validLogs: filesToProcess.length,
            });
          } catch (error) {
            logger.error({
              event: 'archive_extraction_failed',
              jobId,
              filename,
              error: error.message,
              code: error.code
            });

            const userError = mapArchiveError(error);
            throw userError;
          }
        } else {
          filesToProcess = [{ filename, content: buffer }];
        }
      }

      await pool.execute('UPDATE import_jobs SET total_files = ? WHERE id = ?', [filesToProcess.length, jobId]);

      // ÉTAPE 3: PARSING - Parser les fichiers (séparé du décompte)
      await this.updateJobStatus(jobId, 'parsing', 0, 0);

      for (let fileIndex = 0; fileIndex < filesToProcess.length; fileIndex++) {
        if (await this.isCancellationRequested(jobId)) throw new ImportCancelledError(jobId);
        const file = filesToProcess[fileIndex];
        if (file.path && isArchive(file.filename)) {
          const currentDepth = Number(file.archiveDepth) || 0;
          if (currentDepth >= MAX_NESTED_ARCHIVE_DEPTH) {
            throw new Error(`Imbrication d'archives trop profonde (max ${MAX_NESTED_ARCHIVE_DEPTH}).`);
          }
          const nestedExtension = path.extname(file.filename).toLowerCase();
          let nestedEntries;
          if (nestedExtension === '.rar' || nestedExtension === '.zip') {
            const nestedDirectory = await fs.promises.mkdtemp(path.join(extractionDirectory, `nested-${fileIndex}-`));
            nestedEntries = nestedExtension === '.rar'
              ? await extractRarToDirectory(file.path, file.filename, nestedDirectory)
              : await extractZipToDirectory(file.path, file.filename, nestedDirectory);
          } else {
            nestedEntries = await extractLogFiles(fs.readFileSync(file.path), file.filename);
          }
          filesToProcess.splice(fileIndex + 1, 0, ...nestedEntries.map(entry => ({
            ...entry,
            archiveDepth: currentDepth + 1,
          })));
          continue;
        }
        processedFiles++;

        const contentSize = file.path ? (file.size ?? fs.statSync(file.path).size) : file.content.length;
        let content = file.content;
        let sample = content;
        if (file.path) {
          const sampleFd = fs.openSync(file.path, 'r');
          try {
            sample = Buffer.alloc(Math.min(contentSize, 64 * 1024));
            fs.readSync(sampleFd, sample, 0, sample.length, 0);
          } finally {
            fs.closeSync(sampleFd);
          }
        }
        const detectedFormat = path.extname(file.filename || filename).toLowerCase() === '.jsonl'
          ? 'jsonl'
          : detectFormat(sample);
        const isLargeContent = contentSize > LARGE_FILE_THRESHOLD;
        let physicalLineCount = null;
        if (shouldCountPhysicalLines(INSERT_BATCH_SIZE, contentSize, LARGE_FILE_THRESHOLD)) {
          physicalLineCount = await countPhysicalLines(file);
        }
        const batchSelection = resolveImportBatchSize(INSERT_BATCH_SIZE, physicalLineCount, contentSize);
        const fileBatchSize = batchSelection.batchSize;
        if (isLargeContent && INSERT_BATCH_SIZE > LARGE_IMPORT_BATCH_SIZE) {
          logger.info({
            event: 'import_batch_size_selected',
            jobId,
            file: file.filename,
            fileBytes: contentSize,
            physicalLineCount,
            configuredBatchSize: INSERT_BATCH_SIZE,
            effectiveBatchSize: fileBatchSize,
            reason: batchSelection.reason,
          });
        }
        logger.info({ event: 'format_detected', jobId, format: detectedFormat, file: file.filename });
        const fallbackSource = source || path.basename(file.filename || filename);

        try {
          // Keep large line-oriented logs on disk and stream them in bounded
          // batches. Java uses its dedicated parser to preserve stack traces.
          if (isLargeContent && (detectedFormat === 'java' || !['json', 'xml'].includes(detectedFormat))) {
            const parseOptions = {
              source: fallbackSource || null,
              service: service || (detectedFormat === 'java' ? 'java' : null),
              locale: locale || 'fr',
              batchSize: fileBatchSize,
              onParseError: detectedFormat === 'jsonl'
                ? issue => recordJsonlParseError(file.filename, issue)
                : undefined,
            };
            let streamedLogs = 0;
            const parseInput = file.path ? fs.createReadStream(file.path) : file.content;
            await parseLogContent(parseInput, detectedFormat, {
              ...parseOptions,
              onBatch: async batch => {
                const withMetadata = batch.map(log => ({
                  ...log,
                  source: log.source || fallbackSource || null,
                  parser_format: detectedFormat,
                  log_format: detectedFormat,
                }));
                streamedLogs += withMetadata.length;
                totalLines += withMetadata.length;
                if (!streamingStarted) {
                  await this.updateJobStatus(jobId, 'inserting', 0, 0);
                  streamingStarted = true;
                }
                streamingStats = await this.processLogsBatch(
                  withMetadata, jobId, userId, source, service, streamingStats, fileBatchSize
                );
              },
            });
            logger.info({ event: 'file_stream_parsed', jobId, file: file.filename, logs: streamedLogs });
            continue;
          }

          if (file.path) content = fs.readFileSync(file.path);

          let parsedLogs;
          try {
            parsedLogs = await parseLogContent(content, detectedFormat, {
              source: fallbackSource || null,
              service: service || null,
              locale: locale || 'fr',
              onParseError: detectedFormat === 'jsonl'
                ? issue => recordJsonlParseError(file.filename, issue)
                : undefined,
            });
          } catch (parseError) {
            if (parseError instanceof ImportCancelledError) throw parseError;
            logger.warn({ event: 'parsing_error', jobId, file: file.filename, error: parseError.message });
            if (detectedFormat === 'java' && isLargeContent) throw parseError;
            fileParseErrors.push({ filename: file.filename, error: parseError.message });
            streamingStats.errorCount++;
            continue;
          }

          const logsWithMetadata = parsedLogs.map(log => ({
            ...log,
            source: log.source || fallbackSource || null,
          }));
          totalLines += parsedLogs.length;
          logger.info({ event: 'file_parsed', jobId, file: file.filename, lines: parsedLogs.length });

          if (logsWithMetadata.length > 0) {
            if (!streamingStarted) {
              await this.updateJobStatus(jobId, 'inserting', 0, 0);
              streamingStarted = true;
            }
            streamingStats = await this.processLogsBatch(
              logsWithMetadata, jobId, userId, source, service, streamingStats, fileBatchSize
            );
          }
        } catch (e) {
          if (e instanceof ImportCancelledError) throw e;
          logger.error({ event: 'file_processing_error', jobId, file: file.filename, error: e.message });
          fileParseErrors.push({ filename: file.filename, error: e.message });
          streamingStats.errorCount++;
        }
      }

      // Update total lines count
      await pool.execute(
        'UPDATE import_jobs SET total_lines = ?, total_files = ? WHERE id = ?',
        [totalLines, processedFiles, jobId]
      );

      logger.info({ event: 'total_lines_parsed', jobId, totalLines });

      const fileErrorMessage = fileParseErrors.length
        ? fileParseErrors.map(({ filename: failedFilename, error }) => `${failedFilename}: ${error}`).join('; ').slice(0, 1000)
        : null;
      const rejectedLinePreview = jsonlRejectedLines.slice(0, 25).map(({ filename: rejectedFilename, lineNumber }) =>
        `${rejectedFilename}:${lineNumber}`
      );
      const rejectedLineMessage = jsonlRejectedLineCount > 0
        ? `JSONL : ${jsonlRejectedLineCount} ligne(s) rejetée(s). Lignes : ${rejectedLinePreview.join(', ')}` +
          (jsonlRejectedLineCount > rejectedLinePreview.length ? `, et ${jsonlRejectedLineCount - rejectedLinePreview.length} autre(s)` : '')
        : null;
      const importErrorMessage = [rejectedLineMessage, fileErrorMessage].filter(Boolean).join('; ').slice(0, 1000) || null;
      if (await this.isCancellationRequested(jobId)) throw new ImportCancelledError(jobId);

      if (totalLines === 0) {
        const finalStatus = fileParseErrors.length ? 'failed' : 'completed';
        const [result] = await pool.execute(
          `UPDATE import_jobs SET status = ?, processed_lines = 0, successful_lines = 0, skipped_lines = 0,
           error_count = ?, completed_at = NOW(), error_message = ?, import_summary = ?, updated_at = NOW()
           WHERE id = ? AND cancel_requested_at IS NULL`,
          [finalStatus, fileParseErrors.length, importErrorMessage || 'Aucun journal valide détecté.', JSON.stringify(buildImportSummary()), jobId]
        );
        if (!Number(result.affectedRows)) throw new ImportCancelledError(jobId);
        // Déplacer vers traité même si vide
        await this.moveToTreated(filePath, uniqueFilename);
        return;
      }

      const returnGapDays = Number.parseInt(process.env.ERROR_RETURN_GAP_DAYS || '7', 10);
      const refreshedGroups = await refreshErrorGroupsForImport(pool, userId, jobId, returnGapDays);
      logger.info({ event: 'import_error_groups_refreshed', jobId, refreshedGroups }, '[IMPORT-WORKER]');

      // ÉTAPE 4: DÉCOMPTE ET INDEXATION - Insérer en BD par BATCH
      if (!streamingStarted) await this.updateJobStatus(jobId, 'inserting', 0, 0);
      const finalStats = streamingStats;
      const { processedLines, successfulLines, skippedLines, errorCount } = finalStats;

      // ÉTAPE 5: DÉPLACEMENT VERS TRAITÉ
      await this.moveToTreated(filePath, uniqueFilename);

      // ÉTAPE 6: Marquer comme complété
      const finalStatus = errorCount > 0 && successfulLines === 0 && skippedLines === 0
        ? 'failed'
        : errorCount > 0
          ? 'completed_with_errors'
          : 'completed';
      const [finalizeResult] = await pool.execute(
        `UPDATE import_jobs SET status = ?, processed_lines = ?, successful_lines = ?, skipped_lines = ?,
         error_count = ?, completed_at = NOW(), error_message = ?, import_summary = ?, updated_at = NOW()
         WHERE id = ? AND cancel_requested_at IS NULL`,
        [
          finalStatus,
          processedLines,
          successfulLines,
          skippedLines,
          errorCount,
          finalStatus === 'failed' ? (importErrorMessage || 'Aucune ligne n’a pu être enregistrée.') : importErrorMessage,
          JSON.stringify(buildImportSummary()),
          jobId,
        ]
      );
      if (!Number(finalizeResult.affectedRows)) throw new ImportCancelledError(jobId);

      logger.info({
        event: finalStatus === 'completed' ? 'import_completed' : finalStatus === 'failed' ? 'import_failed' : 'import_completed_with_errors',
        jobId,
        totalLines,
        processedLines,
        successfulLines,
        skippedLines,
        errorCount
      });

      this.activeJobs.set(jobId, {
        status: finalStatus,
        completedAt: Date.now(),
        totalLines,
        processedLines,
        successfulLines,
        skippedLines,
        errorCount
      });

      if (processedLines > 0) await invalidateDashboard(userId);

    } catch (error) {
      if (error instanceof ImportCancelledError) {
        if (error.partialStats) streamingStats = { ...streamingStats, ...error.partialStats };
        const processedLines = streamingStats.processedLines;
        const successfulLines = streamingStats.successfulLines;
        const skippedLines = streamingStats.skippedLines;
        const errorCount = streamingStats.errorCount;
        const cancelMessage = 'Import annulé à la demande de l’utilisateur. Les lignes déjà importées sont conservées.';
        const summary = JSON.stringify(buildImportSummary({ partial: true }));
        try {
          if (successfulLines > 0) {
            const returnGapDays = Number.parseInt(process.env.ERROR_RETURN_GAP_DAYS || '7', 10);
            await refreshErrorGroupsForImport(pool, userId, jobId, returnGapDays);
            await invalidateDashboard(userId);
          }
        } catch (refreshError) {
          logger.warn({ event: 'cancelled_import_refresh_failed', jobId, error: refreshError.message }, '[IMPORT-WORKER]');
        }
        await pool.execute(
          `UPDATE import_jobs SET status = 'cancelled', total_lines = ?, total_files = ?, processed_lines = ?,
           successful_lines = ?, skipped_lines = ?, error_count = ?, error_message = ?, import_summary = ?,
           completed_at = NOW(), updated_at = NOW()
           WHERE id = ? AND cancel_requested_at IS NOT NULL AND status NOT IN ('completed', 'completed_with_errors', 'failed', 'cancelled')`,
          [totalLines, processedFiles, processedLines, successfulLines, skippedLines, errorCount, cancelMessage, summary, jobId]
        );
        if (filePath) await this.moveToTreated(filePath, uniqueFilename || path.basename(filePath));
        else if (sourcePath && fs.existsSync(sourcePath)) {
          try { fs.unlinkSync(sourcePath); } catch (cleanupError) {
            logger.warn({ event: 'cancelled_import_source_cleanup_failed', jobId, error: cleanupError.message }, '[IMPORT-WORKER]');
          }
        }
        this.activeJobs.set(jobId, {
          status: 'cancelled', completedAt: Date.now(), totalLines, processedLines,
          successfulLines, skippedLines, errorCount, partial: true,
        });
        logger.info({ event: 'import_cancelled', jobId, totalLines, processedLines, successfulLines, skippedLines, errorCount });
        return;
      }
      logger.error({ event: 'import_failed', jobId, error: error.message, code: error.code });

      let errorMessage = error.message;
      if (error.code) {
        try {
          const mappedError = mapArchiveError(error);
          errorMessage = mappedError.message;
        } catch {
          // Si le mapping échoue, utiliser le message original
        }
      }

      const [failureResult] = await pool.execute(
        `UPDATE import_jobs SET status = 'failed', error_message = ?, completed_at = NOW(), updated_at = NOW()
         WHERE id = ? AND cancel_requested_at IS NULL`,
        [errorMessage.substring(0, 1000), jobId]
      );

      if (!Number(failureResult.affectedRows) && await this.isCancellationRequested(jobId)) {
        if (error.partialStats) streamingStats = { ...streamingStats, ...error.partialStats };
        const processedLines = streamingStats.processedLines;
        const successfulLines = streamingStats.successfulLines;
        const skippedLines = streamingStats.skippedLines;
        const errorCount = streamingStats.errorCount;
        const cancelMessage = 'Import annulé à la demande de l’utilisateur. Les lignes déjà importées sont conservées.';
        await pool.execute(
          `UPDATE import_jobs SET status = 'cancelled', total_lines = ?, total_files = ?, processed_lines = ?,
           successful_lines = ?, skipped_lines = ?, error_count = ?, error_message = ?, import_summary = ?,
           completed_at = NOW(), updated_at = NOW()
           WHERE id = ? AND cancel_requested_at IS NOT NULL AND status NOT IN ('completed', 'completed_with_errors', 'failed', 'cancelled')`,
          [totalLines, processedFiles, processedLines, successfulLines, skippedLines, errorCount, cancelMessage,
            JSON.stringify(buildImportSummary({ partial: true })), jobId]
        );
        if (filePath) await this.moveToTreated(filePath, uniqueFilename || path.basename(filePath));
        else if (sourcePath && fs.existsSync(sourcePath)) {
          try { fs.unlinkSync(sourcePath); } catch (cleanupError) {
            logger.warn({ event: 'cancelled_import_source_cleanup_failed', jobId, error: cleanupError.message }, '[IMPORT-WORKER]');
          }
        }
        this.activeJobs.set(jobId, {
          status: 'cancelled', completedAt: Date.now(), totalLines, processedLines,
          successfulLines, skippedLines, errorCount, partial: true,
        });
        logger.info({ event: 'import_cancelled_after_error', jobId, totalLines, processedLines, successfulLines, skippedLines, errorCount });
        return;
      }

      this.activeJobs.set(jobId, {
        status: 'failed',
        error: errorMessage,
        failedAt: Date.now()
      });

      // En cas d'erreur, déplacer quand même vers traité pour nettoyer le dépôt
      if (filePath) {
        await this.moveToTreated(filePath, path.basename(filePath));
      }
    } finally {
      if (extractionDirectory) {
        try {
          fs.rmSync(extractionDirectory, { recursive: true, force: true });
        } catch (cleanupError) {
          logger.warn({ event: 'rar_temp_cleanup_failed', jobId, path: extractionDirectory, error: cleanupError.message });
        }
      }
    }
  }

  // Process logs in batch
  async processLogsBatch(logs, jobId, userId, source, service, initialStats = {}, batchSize = INSERT_BATCH_SIZE) {
    let processedLines = Number(initialStats.processedLines) || 0;
    let successfulLines = Number(initialStats.successfulLines) || 0;
    let skippedLines = Number(initialStats.skippedLines) || 0;
    let errorCount = Number(initialStats.errorCount) || 0;

    const conn = await pool.getConnection();
    let transactionOpen = false;
    try {
      const columns = `raw_log, timestamp, created_time, timezone, log_level, source, source_server, source_system,
        service, message, normalized_message, event_type, fingerprint, user_id, source_type, ingested_realtime,
        client_ip, module, error_type, stack_trace, target_user, parser_format, timestamp_inferred,
        classification_confidence, file_created_at, file_modified_at, imported_by_user_id, imported_at,
        log_source, import_job_id`;
      const singleInsert = `INSERT IGNORE INTO logs (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

      let batchIndex = 0;
      for (let start = 0; start < logs.length; start += batchSize) {
        if (await this.isCancellationRequested(jobId)) throw new ImportCancelledError(jobId);
        await conn.beginTransaction();
        transactionOpen = true;
        batchIndex++;
        const end = Math.min(start + batchSize, logs.length);
        const isLastBatch = end >= logs.length;
        const batchRows = [];

        for (let i = start; i < end; i++) {
          try {
            const logEntry = logs[i];
            const message = logEntry.message || '';
            const eventType = classifyLog(message, logEntry.source || '', logEntry.service || '');
            const normalizedMessage = normalizeMessage(message);
            const importedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');

            batchRows.push([
              logEntry.raw_log || JSON.stringify(logEntry),
              logEntry.timestamp || importedAt,
              logEntry.created_time || String(logEntry.timestamp || '').slice(11, 19) || null,
              logEntry.timezone || null,
              normalizeLevel(logEntry.log_level || 'INFO'),
              logEntry.source || source || null,
              logEntry.source_server || logEntry.host || logEntry.source || null,
              logEntry.source_system || logEntry.source || null,
              logEntry.service || service || null,
              message,
              normalizedMessage,
              eventType,
              generateFingerprint(logEntry.service || '', eventType, normalizedMessage, userId),
              userId,
              'import',
              0,
              logEntry.ip_address || logEntry.client_ip || null,
              logEntry.module || null,
              logEntry.error_type || null,
              logEntry.stack_trace || null,
              logEntry.target_user || null,
              logEntry.parser_format || logEntry.log_format || null,
              logEntry.timestamp_inferred ? 1 : 0,
              logEntry.classification_confidence || null,
              logEntry.file_created_at || null,
              logEntry.file_modified_at || null,
              userId,
              importedAt,
              logEntry.source || source || null,
              jobId,
            ]);
          } catch (e) {
            processedLines++;
            errorCount++;
            logger.warn({ event: 'log_normalization_error', jobId, lineIndex: i, error: e.message });
          }
        }

        if (batchRows.length > 0) {
          batchRows.sort((a, b) => {
            const aFingerprint = String(a[12] || '');
            const bFingerprint = String(b[12] || '');
            if (aFingerprint !== bFingerprint) return aFingerprint < bFingerprint ? -1 : 1;
            const aTimestamp = String(a[1] || '');
            const bTimestamp = String(b[1] || '');
            return aTimestamp === bTimestamp ? 0 : (aTimestamp < bTimestamp ? -1 : 1);
          });
          try {
            const [insertResult] = await conn.query(`INSERT IGNORE INTO logs (${columns}) VALUES ?`, [batchRows]);
            processedLines += batchRows.length;
            successfulLines += Number(insertResult.affectedRows) || 0;
            skippedLines += batchRows.length - (Number(insertResult.affectedRows) || 0);
          } catch (batchError) {
            logger.warn({
              event: 'log_batch_insertion_error',
              jobId,
              startIndex: start,
              endIndex: end - 1,
              batchSize: batchRows.length,
              error: batchError.message,
            });

            // Isoler les éventuelles lignes invalides sans abandonner tout le lot.
            for (let offset = 0; offset < batchRows.length; offset++) {
              try {
                const [insertResult] = await conn.execute(singleInsert, batchRows[offset]);
                processedLines++;
                if (Number(insertResult.affectedRows) > 0) successfulLines++;
                else skippedLines++;
              } catch (e) {
                processedLines++;
                errorCount++;
                logger.warn({
                  event: 'log_insertion_error',
                  jobId,
                  lineIndex: start + offset,
                  error: e.message,
                });
              }
            }
          }

        }

        // Keep the batch's rows and visible progress in the same transaction.
        // A second pool connection here can stall when the database pool is busy.
        // Status update is throttled: 1 less round-trip per batch, progress stays
        // consistent because it commits atomically with the batch rows.
        if (isLastBatch || batchIndex % STATUS_UPDATE_EVERY_N_BATCHES === 0) {
          await this.updateJobStatus(jobId, 'inserting', processedLines, errorCount, successfulLines, skippedLines, conn);
        }
        await conn.commit();
        transactionOpen = false;
      }

      logger.info({
        event: 'batch_processed',
        jobId,
        processedLines,
        successfulLines,
        skippedLines,
        errorCount
      });
      return { processedLines, successfulLines, skippedLines, errorCount };

    } catch (e) {
      if (transactionOpen) await conn.rollback();
      if (e instanceof ImportCancelledError) {
        e.partialStats = { processedLines, successfulLines, skippedLines, errorCount };
      }
      throw e;
    } finally {
      conn.release();
    }
  }

  // Déplacer un fichier traité vers le répertoire traité
  async moveToTreated(sourcePath, filename) {
    try {
      const destPath = path.join(UPLOAD_TRAITED_DIR, filename);

      if (fs.existsSync(sourcePath)) {
        fs.renameSync(sourcePath, destPath);
        logger.info({
          event: 'file_moved_to_treated',
          source: sourcePath,
          destination: destPath
        }, '[IMPORT-WORKER]');
      }
    } catch (error) {
      logger.error({
        event: 'file_move_failed',
        sourcePath,
        error: error.message
      }, '[IMPORT-WORKER]');
    }
  }

  // Mettre à jour le status du job
  async updateJobStatus(jobId, status, processedLines, errorCount, successfulLines = null, skippedLines = null, connection = null) {
    const execute = connection ? connection.execute.bind(connection) : pool.execute.bind(pool);
    if (successfulLines == null || skippedLines == null) {
      await execute(
        `UPDATE import_jobs SET status = ?, processed_lines = ?, error_count = ?, updated_at = NOW()
         WHERE id = ?`,
        [status, processedLines, errorCount, jobId]
      );
    } else {
      await execute(
        `UPDATE import_jobs SET status = ?, processed_lines = ?, successful_lines = ?, skipped_lines = ?,
         error_count = ?, updated_at = NOW() WHERE id = ?`,
        [status, processedLines, successfulLines, skippedLines, errorCount, jobId]
      );
    }

    logger.info({
      event: 'job_status_updated',
      jobId,
      status,
      processedLines,
      errorCount
    });
  }

  // Obtenir le statut d'un job
  getJobStatus(jobId) {
    return this.activeJobs.get(jobId) || { status: 'unknown' };
  }

  // Obtenir les jobs actifs
  getActiveJobs() {
    return Array.from(this.activeJobs.entries()).map(([id, data]) => ({ id, ...data }));
  }
}

// Instance singleton - garantir une seule instance
let importWorkerInstance = null;
function getImportWorkerInstance() {
  if (!importWorkerInstance) {
    const isRender = !!(process.env.RENDER || process.env.RENDER_SERVICE_NAME);
    const defaultConcurrency = isRender ? 1 : 3;
    const concurrency = Math.max(1, Number.parseInt(process.env.IMPORT_CONCURRENCY || `${defaultConcurrency}`, 10) || defaultConcurrency);
    importWorkerInstance = new ImportWorker(concurrency);
  }
  return importWorkerInstance;
}

export const importWorker = getImportWorkerInstance();
