import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseThemeTokens(cssText) {
  const rootMatch = cssText.match(/:root\s*\{([\s\S]*?)\}/);
  const darkMatch = cssText.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
  const extract = (block) => {
    const map = {};
    if (!block) return map;
    const re = /(--color-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
    let m;
    while ((m = re.exec(block)) !== null) {
      map[m[1]] = m[2].toUpperCase();
    }
    return map;
  };
  return {
    light: extract(rootMatch ? rootMatch[1] : ''),
    dark: extract(darkMatch ? darkMatch[1] : '')
  };
}

function hexToRelativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const r8 = parseInt(clean.slice(0, 2), 16) / 255;
  const g8 = parseInt(clean.slice(2, 4), 16) / 255;
  const b8 = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r8) + 0.7152 * lin(g8) + 0.0722 * lin(b8);
}

export function contrastRatio(hex1, hex2) {
  const l1 = hexToRelativeLuminance(hex1);
  const l2 = hexToRelativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function computeTokenContrastReport() {
  const css = fs.readFileSync(path.join(ROOT, 'tokens.css'), 'utf8');
  const tokens = parseThemeTokens(css);

  const semanticPairs = [
    { label: 'Chữ chính / Nền trang', fg: '--color-foreground', bg: '--color-background', minTarget: 4.5, usage: 'Normal body text (16px)' },
    { label: 'Chữ chính / Mặt thẻ', fg: '--color-card-foreground', bg: '--color-card', minTarget: 4.5, usage: 'Card body & headings (14–22px)' },
    { label: 'Chữ phụ / Mặt thẻ', fg: '--color-muted-foreground', bg: '--color-card', minTarget: 4.5, usage: 'Secondary descriptions (12–14px)' },
    { label: 'Chữ phụ / Nền phụ', fg: '--color-muted-foreground', bg: '--color-muted', minTarget: 4.5, usage: 'Helper & diagnostic notes (12–14px)' },
    { label: 'Nút chính (On-Primary / Primary)', fg: '--color-on-primary', bg: '--color-primary', minTarget: 4.5, usage: 'Primary CTA button text (14px bold)' },
    { label: 'Huy hiệu Xác nhận ngay', fg: '--color-instant-fg', bg: '--color-instant-bg', minTarget: 4.5, usage: 'Instant-confirm status badge (12px bold)' },
    { label: 'Huy hiệu Giữ sổ thủ công', fg: '--color-manual-fg', bg: '--color-manual-bg', minTarget: 4.5, usage: 'Manual-hold status badge (12px bold)' },
    { label: 'Thông báo lỗi / Hết phòng', fg: '--color-danger-fg', bg: '--color-danger-bg', minTarget: 4.5, usage: 'Alert & error summary text (12–13px)' },
    { label: 'Thông báo thông tin', fg: '--color-info-fg', bg: '--color-info-bg', minTarget: 4.5, usage: 'Sandbox & cache info banner (12px)' }
  ];

  const flattened18 = [];
  const grouped = semanticPairs.map((p) => {
    const lFg = tokens.light[p.fg];
    const lBg = tokens.light[p.bg];
    const dFg = tokens.dark[p.fg];
    const dBg = tokens.dark[p.bg];
    const lRatio = Number(contrastRatio(lFg, lBg).toFixed(2));
    const dRatio = Number(contrastRatio(dFg, dBg).toFixed(2));
    const lLevel = lRatio >= 7 ? 'AAA' : (lRatio >= 4.5 ? 'AA' : 'FAIL');
    const dLevel = dRatio >= 7 ? 'AAA' : (dRatio >= 4.5 ? 'AA' : 'FAIL');

    flattened18.push({
      pair_index: flattened18.length + 1,
      theme: 'light',
      label: p.label,
      fg_token: p.fg,
      bg_token: p.bg,
      fg_hex: lFg,
      bg_hex: lBg,
      ratio: lRatio,
      wcag_level: lLevel,
      min_required: p.minTarget,
      pass: lRatio >= p.minTarget
    });
    flattened18.push({
      pair_index: flattened18.length + 1,
      theme: 'dark',
      label: p.label,
      fg_token: p.fg,
      bg_token: p.bg,
      fg_hex: dFg,
      bg_hex: dBg,
      ratio: dRatio,
      wcag_level: dLevel,
      min_required: p.minTarget,
      pass: dRatio >= p.minTarget
    });

    return {
      ...p,
      lightFg: lFg,
      lightBg: lBg,
      lightRatio: lRatio,
      lightLevel: lLevel,
      darkFg: dFg,
      darkBg: dBg,
      darkRatio: dRatio,
      darkLevel: dLevel,
      passesAA: lRatio >= p.minTarget && dRatio >= p.minTarget
    };
  });

  const passedCount = flattened18.filter((x) => x.pass).length;
  assert.equal(flattened18.length, 18);
  assert.equal(passedCount, 18);

  return {
    source_file: './tokens.css',
    measurement_condition: 'WCAG 2.2 relative luminance on opaque sRGB hex tokens (alpha = 1.0)',
    semantic_groups_count: grouped.length,
    total_evaluated_pairs: flattened18.length,
    passed_aa_pairs: passedCount,
    grouped_summary: grouped,
    evaluated_18_pairs: flattened18
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outDirIdx = process.argv.indexOf('--out-dir');
  const outDir = outDirIdx !== -1 && process.argv[outDirIdx + 1]
    ? path.resolve(ROOT, process.argv[outDirIdx + 1])
    : path.join(ROOT, 'evidence');
  fs.mkdirSync(outDir, { recursive: true });

  const report = computeTokenContrastReport();
  const outFile = path.join(outDir, '02a1_contrast_18_pairs.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`[CONTRAST-WCAG] Verified ${report.passed_aa_pairs}/${report.total_evaluated_pairs} light+dark token pairs -> ${path.relative(ROOT, outFile)}`);
}
