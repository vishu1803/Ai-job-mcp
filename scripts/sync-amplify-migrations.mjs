#!/usr/bin/env node
/**
 * @file Synchronizes Drizzle SQL migrations (`drizzle/*.sql`) into AWS Amplify Gen 3
 * SQL migrations (`migrations/<14-digit-timestamp>_<name>.sql`).
 *
 * Strips Drizzle-specific `--> statement-breakpoint` markers so each file contains
 * pure PostgreSQL DDL compatible with Amplify Gen 3's migration runner, without
 * modifying any existing `drizzle/*.sql` source files.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIZZLE_DIR = path.join(ROOT_DIR, 'drizzle');
const AMPLIFY_MIGRATIONS_DIR = path.join(ROOT_DIR, 'migrations');
const BASE_TIMESTAMP_PREFIX = '2026121700';

function normalizeSql(rawSql) {
  return (
    rawSql
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .replace(/--> statement-breakpoint[ \t]*\n?/g, '\n')
      .trim() + '\n'
  );
}

function toAmplifyMigrationName(drizzleFilename, index) {
  const stem = drizzleFilename.replace(/\.sql$/i, '');
  const seq = String(index).padStart(4, '0');
  const sanitizedStem = stem.replace(/[^a-zA-Z0-9_]+/g, '_');
  return `${BASE_TIMESTAMP_PREFIX}${seq}_${sanitizedStem}.sql`;
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const entries = await fs.readdir(DRIZZLE_DIR, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && /^\d+.*\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (sqlFiles.length === 0) {
    throw new Error(`No Drizzle SQL files found in ${DRIZZLE_DIR}`);
  }

  if (!checkOnly) {
    await fs.mkdir(AMPLIFY_MIGRATIONS_DIR, { recursive: true });
  }

  const expectedFiles = new Map();
  for (let i = 0; i < sqlFiles.length; i++) {
    const srcName = sqlFiles[i];
    const targetName = toAmplifyMigrationName(srcName, i);
    const rawSql = await fs.readFile(path.join(DRIZZLE_DIR, srcName), 'utf8');
    expectedFiles.set(targetName, normalizeSql(rawSql));
  }

  if (checkOnly) {
    const existingEntries = await fs.readdir(AMPLIFY_MIGRATIONS_DIR, { withFileTypes: true });
    const existingNames = existingEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    const expectedNames = [...expectedFiles.keys()];
    if (JSON.stringify(existingNames) !== JSON.stringify(expectedNames)) {
      console.error('Amplify migrations directory is out of sync with drizzle/*.sql');
      process.exit(1);
    }

    for (const [name, expectedContent] of expectedFiles) {
      const actualContent = await fs.readFile(path.join(AMPLIFY_MIGRATIONS_DIR, name), 'utf8');
      if (actualContent.replace(/\r\n/g, '\n') !== expectedContent) {
        console.error(`Amplify migration content mismatch: ${name}`);
        process.exit(1);
      }
    }
    console.log(`PASS — ${expectedFiles.size} Amplify migrations are in sync with drizzle/*.sql`);
    return;
  }

  // Remove stale .sql files not in expected set
  const existingEntries = await fs.readdir(AMPLIFY_MIGRATIONS_DIR, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (entry.isFile() && entry.name.endsWith('.sql') && !expectedFiles.has(entry.name)) {
      await fs.unlink(path.join(AMPLIFY_MIGRATIONS_DIR, entry.name));
    }
  }

  for (const [name, content] of expectedFiles) {
    await fs.writeFile(path.join(AMPLIFY_MIGRATIONS_DIR, name), content, 'utf8');
  }

  console.log(`Synchronized ${expectedFiles.size} migrations into ${AMPLIFY_MIGRATIONS_DIR}`);
}

main().catch((err) => {
  console.error('Failed to sync Amplify migrations:', err.message);
  process.exit(1);
});
