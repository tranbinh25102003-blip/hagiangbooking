import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const targetRoot = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');
const manifestPath = path.join(targetRoot, 'SHA256SUMS.txt');

if (!fs.existsSync(manifestPath)) {
  console.error(`[VERIFY-FAIL] Missing SHA256SUMS.txt at ${manifestPath}`);
  process.exit(1);
}

const manifestBuf = fs.readFileSync(manifestPath);
const manifestSha256 = crypto.createHash('sha256').update(manifestBuf).digest('hex');
const lines = manifestBuf.toString('utf8').split(/\r?\n/).filter((l) => l.trim() !== '');

let matched = 0;
const mismatches = [];
const missing = [];

for (const line of lines) {
  const m = line.match(/^([0-9a-f]{64})\s+\.\/(.+)$/i);
  if (!m) {
    mismatches.push({ file: line, reason: 'MALFORMED_LINE' });
    continue;
  }
  const expectedHash = m[1].toLowerCase();
  const relPath = m[2];
  const fullPath = path.join(targetRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    missing.push(relPath);
    continue;
  }
  const actualHash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
  if (actualHash !== expectedHash) {
    mismatches.push({ file: relPath, expected: expectedHash, actual: actualHash });
  } else {
    matched += 1;
  }
}

const summary = {
  verified_root: '.',
  manifest_sha256: manifestSha256,
  total_entries: lines.length,
  matched_entries: matched,
  missing_count: missing.length,
  mismatch_count: mismatches.length,
  missing,
  mismatches,
  ok: missing.length === 0 && mismatches.length === 0 && matched === lines.length
};

console.log(JSON.stringify(summary, null, 2));
if (!summary.ok) {
  process.exit(1);
}
