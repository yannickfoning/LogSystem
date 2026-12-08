import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countPhysicalLines,
  LARGE_IMPORT_BATCH_SIZE,
  LARGE_IMPORT_SIZE_THRESHOLD,
  resolveImportBatchSize,
  shouldCountPhysicalLines,
} from '../lib/processing/importBatchSizing.js';

const configuredBatchSize = 10000;
const streamingThresholdBytes = 10 * 1024 * 1024;

test('keeps the configured 10000 batch for small inputs below 100000 lines', () => {
  assert.equal(shouldCountPhysicalLines(configuredBatchSize, 1024 * 1024, streamingThresholdBytes), false);
  assert.deepEqual(resolveImportBatchSize(configuredBatchSize, 99999, 1024 * 1024), {
    batchSize: 10000,
    reason: 'configured',
  });
});

test('counts CRLF, LF, and a final line without a newline', async () => {
  const content = Buffer.from('first\r\nsecond\nthird');
  assert.equal(await countPhysicalLines({ content }), 3);
});

test('scans mid-sized streamed files for line count but skips tiny and 64 MiB+ files', () => {
  assert.equal(shouldCountPhysicalLines(configuredBatchSize, streamingThresholdBytes, streamingThresholdBytes), false);
  assert.equal(shouldCountPhysicalLines(configuredBatchSize, streamingThresholdBytes + 1, streamingThresholdBytes), true);
  assert.equal(shouldCountPhysicalLines(configuredBatchSize, LARGE_IMPORT_SIZE_THRESHOLD, streamingThresholdBytes), false);
  assert.equal(shouldCountPhysicalLines(3000, streamingThresholdBytes + 1, streamingThresholdBytes), false);
});

test('caps imports above 100000 physical lines at 3000', () => {
  assert.deepEqual(resolveImportBatchSize(configuredBatchSize, 100001, 32 * 1024 * 1024), {
    batchSize: LARGE_IMPORT_BATCH_SIZE,
    reason: 'line_count',
  });
});

test('caps files of at least 64 MiB at 3000 without a line-count pass', () => {
  assert.deepEqual(resolveImportBatchSize(configuredBatchSize, null, LARGE_IMPORT_SIZE_THRESHOLD), {
    batchSize: LARGE_IMPORT_BATCH_SIZE,
    reason: 'file_size',
  });
});

test('counts a file path incrementally', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'logsystem-batch-count-'));
  const filePath = path.join(directory, 'sample.log');
  try {
    await fs.writeFile(filePath, 'one\ntwo\r\nthree');
    assert.equal(await countPhysicalLines({ path: filePath }), 3);
  } finally {
    await fs.unlink(filePath).catch(() => {});
    await fs.rmdir(directory).catch(() => {});
  }
});
