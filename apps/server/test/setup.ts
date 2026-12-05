// Runs before every server test file: an isolated data directory, so tests never touch .data.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pit-test-'));
process.env.LOG_LEVEL = 'error';
process.env.NODE_ENV = 'test';
