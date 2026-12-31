#!/usr/bin/env node
/**
 * Validates mappings/crunchyroll.json (and cross-checks against data/index.json when present).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const mappingPath = path.join(ROOT, 'mappings', 'crunchyroll.json');
const indexPath = path.join(ROOT, 'data', 'index.json');

const errors = [];
const mapping = JSON.parse(fs.readFileSync(mappingPath, 'utf8'));
const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : null;

if (mapping.schemaVersion !== 1 || !mapping.series || typeof mapping.series !== 'object') {
  errors.push('mappings/crunchyroll.json must have schemaVersion: 1 and a "series" object');
}

for (const [seriesId, entry] of Object.entries(mapping.series || {})) {
  if (!/^[A-Z0-9]{6,20}$/.test(seriesId)) {
    errors.push(`Invalid Crunchyroll series_id "${seriesId}" (expected uppercase alphanumeric)`);
  }
  if (!entry || typeof entry.slug !== 'string' || !/^[a-z0-9-]+$/.test(entry.slug)) {
    errors.push(`Invalid AFL slug for ${seriesId}: ${JSON.stringify(entry)}`);
  }
  if (!entry?.title || typeof entry.title !== 'string') {
    errors.push(`Missing human-readable title for ${seriesId}`);
  }
  if (index && index.shows && Object.keys(index.shows).length > 50 && !index.shows[entry.slug]) {
    errors.push(`Mapped slug "${entry.slug}" (${seriesId}) not found in data/index.json`);
  }
}

if (errors.length > 0) {
  console.error('[validate-mappings] FAILED:\n - ' + errors.join('\n - '));
  process.exit(1);
}

console.log(`[validate-mappings] PASSED (${Object.keys(mapping.series).length} Crunchyroll series mappings valid)`);
