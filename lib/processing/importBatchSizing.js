import fs from 'node:fs';

export const LARGE_IMPORT_LINE_THRESHOLD = 100000;
export const LARGE_IMPORT_BATCH_SIZE = 3000;
export const LARGE_IMPORT_SIZE_THRESHOLD = 64 * 1024 * 1024;

export function shouldCountPhysicalLines(configuredBatchSize, fileBytes, streamingThresholdBytes) {
  return Number(configuredBatchSize) > LARGE_IMPORT_BATCH_SIZE &&
    Number(fileBytes) > Number(streamingThresholdBytes) &&
    Number(fileBytes) < LARGE_IMPORT_SIZE_THRESHOLD;
}

export async function countPhysicalLines(file) {
  let lineCount = 0;
  let byteCount = 0;
  let lastByte = null;

  const countChunk = chunk => {
    byteCount += chunk.length;
    if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
    let newlineIndex = chunk.indexOf(0x0A);
    while (newlineIndex !== -1) {
      lineCount++;
      newlineIndex = chunk.indexOf(0x0A, newlineIndex + 1);
    }
  };

  if (file.path) {
    for await (const chunk of fs.createReadStream(file.path)) countChunk(chunk);
  } else if (Buffer.isBuffer(file.content)) {
    countChunk(file.content);
  } else {
    return 0;
  }

  return lineCount + (byteCount > 0 && lastByte !== 0x0A ? 1 : 0);
}

export function resolveImportBatchSize(configuredBatchSize, physicalLineCount, fileBytes) {
  const configured = Math.max(500, Number.parseInt(configuredBatchSize, 10) || 3000);
  const largeByLineCount = Number(physicalLineCount) > LARGE_IMPORT_LINE_THRESHOLD;
  const largeByBytes = Number(fileBytes) >= LARGE_IMPORT_SIZE_THRESHOLD;
  const isLargeImport = largeByLineCount || largeByBytes;

  return {
    batchSize: configured > LARGE_IMPORT_BATCH_SIZE && isLargeImport
      ? Math.min(configured, LARGE_IMPORT_BATCH_SIZE)
      : configured,
    reason: largeByLineCount && largeByBytes
      ? 'line_count_and_file_size'
      : largeByLineCount
        ? 'line_count'
        : largeByBytes
          ? 'file_size'
          : 'configured',
  };
}
