import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { detectFormat, parseLogContent } from '../lib/processing/universalParser.js';

describe('line-oriented log streaming', () => {
  it('parses JSONL across arbitrary stream chunk boundaries in bounded batches', async () => {
    const source = Buffer.from([
      '{"timestamp":"2026-10-01T10:00:00Z","level":"INFO","message":"first"}',
      '{"timestamp":"2026-10-01T10:00:01Z","level":"ERROR","message":"second"}',
      '{"timestamp":"2026-10-01T10:00:02Z","level":"WARN","message":"third"}',
    ].join('\n'));
    const batches = [];
    const readable = Readable.from([
      source.subarray(0, 17),
      source.subarray(17, 64),
      source.subarray(64),
    ]);

    await parseLogContent(readable, 'jsonl', {
      batchSize: 2,
      onBatch: async batch => batches.push(batch),
    });

    expect(batches.map(batch => batch.length)).toEqual([2, 1]);
    expect(batches.flat().map(log => log.message)).toEqual(['first', 'second', 'third']);
  });

  it('reuses a CSV header across streamed batches', async () => {
    const readable = Readable.from([
      Buffer.from('timestamp,level,message\n2026-10-01T10:00:00Z,INFO,first\n'),
      Buffer.from('2026-10-01T10:00:01Z,ERROR,second\n2026-10-01T10:00:02Z,WARN,third'),
    ]);
    const batches = [];

    await parseLogContent(readable, 'csv', {
      batchSize: 2,
      onBatch: async batch => batches.push(batch),
    });

    expect(batches.map(batch => batch.length)).toEqual([2, 1]);
    expect(batches.flat().map(log => log.message)).toEqual(['first', 'second', 'third']);
  });

  it('detects malformed JSONL and reports the physical line number', async () => {
    const source = Buffer.from([
      '{"message":"first"}',
      '{"message":broken}',
      '{"message":"third"}',
    ].join('\n'));
    const rejected = [];

    expect(detectFormat(source)).toBe('jsonl');
    const logs = await parseLogContent(source, detectFormat(source), {
      onParseError: issue => rejected.push(issue),
    });

    expect(logs.map(log => log.message)).toEqual(['first', 'third']);
    expect(rejected).toEqual([{
      format: 'jsonl',
      lineNumber: 2,
      reason: 'JSON malformé.',
    }]);
  });

  it('keeps original JSONL line numbers across streamed batches', async () => {
    const readable = Readable.from([
      Buffer.from('{"message":"first"}\n{broken}\n'),
      Buffer.from('{"message":"third"}\n'),
      Buffer.from('{bad}\n{"message":"fifth"}'),
    ]);
    const batches = [];
    const rejected = [];

    await parseLogContent(readable, 'jsonl', {
      batchSize: 1,
      onBatch: async batch => batches.push(...batch),
      onParseError: issue => rejected.push(issue),
    });

    expect(batches.map(log => log.message)).toEqual(['first', 'third', 'fifth']);
    expect(rejected.map(issue => issue.lineNumber)).toEqual([2, 4]);
  });

  it('prioritizes Docker and Kubernetes JSON parsers over generic JSON', async () => {
    const docker = Buffer.from('{"log":"docker payload","stream":"stdout","time":"2026-10-01T10:00:00Z"}');
    const kubernetes = Buffer.from('{"log":"pod payload","stream":"stderr","timestamp":"2026-10-01T10:00:00Z","kubernetes":{"namespace_name":"prod"}}');
    const dockerArray = Buffer.from('[{"log":"first container payload","stream":"stdout","time":"2026-10-01T10:00:00Z"},{"log":"second container payload","stream":"stderr","time":"2026-10-01T10:01:00Z"}]');

    expect(detectFormat(docker)).toBe('docker');
    expect((await parseLogContent(docker, detectFormat(docker)))[0].message).toBe('docker payload');
    expect(detectFormat(kubernetes)).toBe('kubernetes');
    expect((await parseLogContent(kubernetes, detectFormat(kubernetes)))[0].message).toBe('pod payload');
    expect(detectFormat(dockerArray)).toBe('docker');
    expect((await parseLogContent(dockerArray, detectFormat(dockerArray))).map(log => log.message)).toEqual([
      'first container payload',
      'second container payload',
    ]);
  });
});
