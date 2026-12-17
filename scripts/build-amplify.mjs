#!/usr/bin/env node
/**
 * @file Builds and packages the Fastify application for AWS Amplify Gen 3
 * using `@aws-amplifygen3/adapter-nodejs`, then copies runtime static assets
 * and validates `deployment-manifest.json` and bundle size quotas.
 */

import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageServer } from '@aws-amplifygen3/adapter-nodejs';
import { validateHostingManifest } from '@aws-amplifygen3/deployment-manifest';

const require = createRequire(import.meta.url);
// Resolve @vercel/nft through adapter-nodejs so nested or hoisted installs work identically.
const adapterRequire = createRequire(require.resolve('@aws-amplifygen3/adapter-nodejs'));
const { nodeFileTrace } = adapterRequire('@vercel/nft');

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_DIR = path.join(ROOT_DIR, '.amplify');
const COMPUTE_APP_DIR = path.join(OUTPUT_DIR, 'compute', 'default', 'app');

const MAX_COMPUTE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_FILE_COUNT = 10000;

const EXCLUDED_ROOT_PREFIXES = new Set([
  'storage',
  'chrome',
  'output',
  'tools',
  'docs',
  'tests',
  'migrations',
  'drizzle',
  '.venv',
  '.amplify',
  '.git',
  '.github',
  '.secrets',
]);

const EXCLUDED_DEV_MODULES = new Set(['playwright', 'eslint', 'prettier', 'drizzle-kit']);

function toPosixRelative(filePath) {
  let rel = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel.startsWith('./')) {
    rel = rel.slice(2);
  }
  return rel;
}

function isExcludedArtifactPath(filePath) {
  const rel = toPosixRelative(filePath);
  if (!rel) return false;
  const baseName = rel.split('/').at(-1) || '';
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return true;
  }
  const segments = rel.split('/');
  if (EXCLUDED_ROOT_PREFIXES.has(segments[0]) || segments[0].startsWith('.amplify.staging-')) {
    return true;
  }
  if (segments[0] === 'node_modules' && segments[1] && EXCLUDED_DEV_MODULES.has(segments[1])) {
    return true;
  }
  return false;
}

async function collectRelativeFiles(dirPath, rootDir) {
  const collected = [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectRelativeFiles(fullPath, rootDir)));
    } else if (entry.isFile()) {
      const rel = toPosixRelative(path.relative(rootDir, fullPath));
      if (!isExcludedArtifactPath(rel)) {
        collected.push(rel);
      }
    }
  }
  return collected;
}

function selectionFromFiles(files) {
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      directories.add(parts.slice(0, i).join('/'));
    }
  }
  return { files, directories };
}

async function buildFilteredTraceSelection(rootDir) {
  const trace = await nodeFileTrace(['src/index.js'], {
    base: rootDir,
    ignore: (targetPath) => isExcludedArtifactPath(targetPath),
  });

  const files = new Set(['package.json']);
  for (const tracedPath of trace.fileList) {
    const rel = toPosixRelative(tracedPath);
    if (rel && !isExcludedArtifactPath(rel)) {
      files.add(rel);
    }
  }

  // Ensure dynamically loaded runtime assets are always included.
  for (const assetDir of [
    path.join(rootDir, 'public'),
    path.join(rootDir, 'src', 'assets', 'fonts', 'latin-modern'),
  ]) {
    for (const rel of await collectRelativeFiles(assetDir, rootDir)) {
      files.add(rel);
    }
  }

  return selectionFromFiles(files);
}

async function measureDirectory(dir) {
  let bytes = 0;
  let files = 0;
  let largestFile = { path: '', bytes: 0 };

  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await measureDirectory(fullPath);
      bytes += sub.bytes;
      files += sub.files;
      if (sub.largestFile.bytes > largestFile.bytes) {
        largestFile = sub.largestFile;
      }
    } else if (entry.isFile()) {
      const stat = await fs.stat(fullPath);
      bytes += stat.size;
      files += 1;
      if (stat.size > largestFile.bytes) {
        largestFile = { path: path.relative(OUTPUT_DIR, fullPath), bytes: stat.size };
      }
    }
  }

  return { bytes, files, largestFile };
}

async function main() {
  const include = await buildFilteredTraceSelection(ROOT_DIR);

  const result = await packageServer({
    projectRoot: ROOT_DIR,
    outputDir: OUTPUT_DIR,
    include,
    servers: {
      default: {
        entrypoint: 'src/index.js',
        routes: ['/'],
      },
    },
  });

  // Defense-in-depth: never ship any .env* secret files inside packaged compute artifacts.
  const appEntries = await fs.readdir(COMPUTE_APP_DIR, { withFileTypes: true });
  for (const entry of appEntries) {
    if (entry.isFile() && (entry.name === '.env' || entry.name.startsWith('.env.'))) {
      await fs.unlink(path.join(COMPUTE_APP_DIR, entry.name));
    }
  }

  // Validate generated deployment manifest against Amplify Gen 3 schema
  const manifestPath = path.join(OUTPUT_DIR, 'deployment-manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  validateHostingManifest(manifest);

  const computeStats = await measureDirectory(path.join(OUTPUT_DIR, 'compute', 'default'));
  const totalStats = await measureDirectory(OUTPUT_DIR);

  if (computeStats.bytes > MAX_COMPUTE_BYTES) {
    throw new Error(
      `Compute bundle exceeds 512 MB Amplify limit: ${(computeStats.bytes / 1024 / 1024).toFixed(2)} MB`
    );
  }
  if (totalStats.bytes > MAX_TOTAL_BYTES) {
    throw new Error(
      `Total build output exceeds 1 GB Amplify limit: ${(totalStats.bytes / 1024 / 1024).toFixed(2)} MB`
    );
  }
  if (totalStats.files > MAX_FILE_COUNT) {
    throw new Error(`Build file count (${totalStats.files}) exceeds 10,000 Amplify limit`);
  }
  if (totalStats.largestFile.bytes > MAX_FILE_BYTES) {
    throw new Error(`Largest file ${totalStats.largestFile.path} exceeds 100 MB Amplify limit`);
  }

  console.log(
    `Amplify build complete (${result.classification}, compute=${result.computeNames.join(', ')}): ` +
      `${totalStats.files} files, ${(computeStats.bytes / 1024 / 1024).toFixed(2)} MB compute, ` +
      `${(totalStats.bytes / 1024 / 1024).toFixed(2)} MB total.`
  );
}

main().catch((err) => {
  console.error('Amplify build failed:', err);
  process.exit(1);
});
