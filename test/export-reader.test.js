import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ExportReaderError,
  listExportFiles,
  readExportFile,
} from '../src/core/export-reader.js';

function fixtureDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-reader-'));
}

test('readExportFile reads bounded JSON', async () => {
  const dir = fixtureDir();
  const file = path.join(dir, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify({ ok: true }));
  const result = await readExportFile({ file, offset: 0, limit: 20 });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.format, 'json');
});

test('readExportFile pages NDJSON without reading all records into the result', async () => {
  const dir = fixtureDir();
  const file = path.join(dir, 'posts.ndjson');
  fs.writeFileSync(file, [1, 2, 3, 4, 5].map((n) => JSON.stringify({ n })).join('\n'));
  const result = await readExportFile({ file, offset: 1, limit: 2 });
  assert.deepEqual(result.records, [{ n: 2 }, { n: 3 }]);
  assert.equal(result.returned, 2);
  assert.equal(result.next_offset, 3);
  assert.equal(result.total_records, null);
});

test('readExportFile enforces byte limits and allowed extensions', async () => {
  const dir = fixtureDir();
  const largeJson = path.join(dir, 'large.json');
  const textFile = path.join(dir, 'notes.txt');
  fs.writeFileSync(largeJson, JSON.stringify({ value: 'x'.repeat(500) }));
  fs.writeFileSync(textFile, 'not an export');

  await assert.rejects(
    readExportFile({ file: largeJson, maxBytes: 100 }),
    (error) => error instanceof ExportReaderError && error.code === 'file_too_large',
  );
  await assert.rejects(
    readExportFile({ file: textFile }),
    (error) => error instanceof ExportReaderError && error.code === 'unsupported_file_type',
  );
});

test('readExportFile stops an NDJSON page at the byte boundary', async () => {
  const dir = fixtureDir();
  const file = path.join(dir, 'comments.ndjson');
  fs.writeFileSync(file, [
    JSON.stringify({ text: 'first' }),
    JSON.stringify({ text: 'second-record-is-longer' }),
    JSON.stringify({ text: 'third' }),
  ].join('\n'));
  const result = await readExportFile({ file, limit: 20, maxBytes: 30 });
  assert.deepEqual(result.records, [{ text: 'first' }]);
  assert.equal(result.truncated_by_bytes, true);
  assert.equal(result.next_offset, 1);
});

test('listExportFiles lists regular export files and rejects non-directories', () => {
  const dir = fixtureDir();
  const file = path.join(dir, 'manifest.json');
  fs.writeFileSync(file, '{}');
  const result = listExportFiles(dir);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, 'manifest.json');
  assert.throws(
    () => listExportFiles(file),
    (error) => error instanceof ExportReaderError && error.code === 'not_a_directory',
  );
});
