import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.pg-data', 'dist-release', 'clean-repro-output']);
const EXCLUDE_FILES = new Set(['SHA256SUMS.txt']);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ico', '.bundle', '.zip', '.tgz']);

function walkFiles(dir, relPrefix = '') {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const e of entries) {
    if (EXCLUDE_DIRS.has(e.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...walkFiles(full, rel));
    } else if (e.isFile() && !EXCLUDE_FILES.has(rel)) {
      out.push({ rel, full });
    }
  }
  return out;
}

const files = walkFiles(REPO_ROOT);
const lines = [];
const nonPortableViolations = [];

for (const f of files) {
  const ext = path.extname(f.rel).toLowerCase();
  let rawBuf = fs.readFileSync(f.full);

  // Normalize any stray CRLF or UTF-8 BOM on tracked text files in-place BEFORE hashing,
  // so raw byte SHA-256 on disk equals sha256sum -c across Windows/Linux/macOS (.gitattributes eol=lf)
  if (!BINARY_EXTS.has(ext)) {
    let txt = rawBuf.toString('utf8');
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    const lfTxt = txt.replace(/\r\n/g, '\n');
    const lfBuf = Buffer.from(lfTxt, 'utf8');
    if (!rawBuf.equals(lfBuf)) {
      fs.writeFileSync(f.full, lfBuf);
      rawBuf = lfBuf;
    }
  }

  const digest = crypto.createHash('sha256').update(rawBuf).digest('hex');
  lines.push(`${digest}  ./${f.rel}`);

  if (['.md', '.html', '.json', '.xml', '.diff'].includes(ext)) {
    const txt = rawBuf.toString('utf8');
    if (/C:[/\\]Users[/\\]/i.test(txt)) {
      nonPortableViolations.push(f.rel);
    }
  }
}

if (nonPortableViolations.length > 0) {
  console.error('[PORTABILITY-FAIL] Found hardcoded machine paths in:', nonPortableViolations.join(', '));
  process.exit(1);
}

fs.writeFileSync(path.join(REPO_ROOT, 'SHA256SUMS.txt'), Buffer.from(lines.join('\n') + '\n', 'utf8'));
console.log(`[SHA256SUMS] Generated exact byte-level checksums for ${lines.length} portable files (0 machine-local path violations).`);
