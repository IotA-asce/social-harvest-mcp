import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const DEFAULT_EXPORT_READ_BYTES = 512 * 1024;
const ALLOWED_EXTENSIONS = new Set(['.json', '.ndjson']);

export class ExportReaderError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExportReaderError';
    this.code = code;
    this.details = details;
  }
}

function resolvedRegularFile(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    throw new ExportReaderError('file_not_found', 'Export file does not exist.', { file: resolved });
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw new ExportReaderError('symbolic_link_not_allowed', 'Symbolic links cannot be read as exports.', {
      file: resolved,
    });
  }
  if (!stat.isFile()) {
    throw new ExportReaderError('not_a_file', 'Export path is not a regular file.', { file: resolved });
  }
  const extension = path.extname(resolved).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    throw new ExportReaderError(
      'unsupported_file_type',
      'Only .json and .ndjson export files can be read.',
      { file: resolved, extension },
    );
  }
  return { resolved, stat, extension };
}

async function readNdjsonPage({ resolved, offset, limit, maxBytes }) {
  const stream = fs.createReadStream(resolved, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const records = [];
  let recordIndex = 0;
  let returnedBytes = 0;
  let hasMore = false;
  let truncatedByBytes = false;

  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (recordIndex < offset) {
        recordIndex += 1;
        continue;
      }
      if (records.length >= limit) {
        hasMore = true;
        break;
      }

      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (returnedBytes + lineBytes > maxBytes) {
        if (!records.length) {
          throw new ExportReaderError(
            'record_too_large',
            'The next NDJSON record exceeds the bounded read size.',
            { file: resolved, offset, max_bytes: maxBytes, record_bytes: lineBytes },
          );
        }
        hasMore = true;
        truncatedByBytes = true;
        break;
      }

      try {
        records.push(JSON.parse(line));
      } catch {
        records.push({ _parse_error: true, _line: recordIndex + 1, raw: line });
      }
      returnedBytes += lineBytes;
      recordIndex += 1;
    }
  } finally {
    lines.close();
    stream.destroy();
  }

  return {
    file: resolved,
    format: 'ndjson',
    offset,
    limit,
    returned: records.length,
    returned_bytes: returnedBytes,
    total_records: null,
    next_offset: hasMore ? offset + records.length : null,
    truncated_by_bytes: truncatedByBytes,
    records,
  };
}

export async function readExportFile({
  file,
  offset = 0,
  limit = 20,
  maxBytes = DEFAULT_EXPORT_READ_BYTES,
}) {
  const { resolved, stat, extension } = resolvedRegularFile(file);
  if (extension === '.json') {
    if (stat.size > maxBytes) {
      throw new ExportReaderError(
        'file_too_large',
        'JSON export exceeds the bounded read size.',
        { file: resolved, size_bytes: stat.size, max_bytes: maxBytes },
      );
    }
    try {
      return {
        file: resolved,
        format: 'json',
        size_bytes: stat.size,
        data: JSON.parse(fs.readFileSync(resolved, 'utf8')),
      };
    } catch (error) {
      throw new ExportReaderError(
        'invalid_json',
        'JSON export could not be parsed.',
        { file: resolved, message: error.message },
      );
    }
  }
  return readNdjsonPage({ resolved, offset, limit, maxBytes });
}

export function listExportFiles(directory) {
  const resolved = path.resolve(directory);
  if (!fs.existsSync(resolved)) {
    throw new ExportReaderError(
      'directory_not_found',
      'Export directory does not exist.',
      { directory: resolved },
    );
  }
  const directoryStat = fs.lstatSync(resolved);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new ExportReaderError(
      'not_a_directory',
      'Export path is not a regular directory.',
      { directory: resolved },
    );
  }

  const files = fs.readdirSync(resolved, { withFileTypes: true })
    .map((entry) => {
      const file = path.join(resolved, entry.name);
      const stat = fs.lstatSync(file);
      return {
        name: entry.name,
        file,
        type: entry.isSymbolicLink()
          ? 'symbolic_link'
          : (entry.isDirectory() ? 'directory' : 'file'),
        size_bytes: stat.size,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  return { directory: resolved, files };
}
