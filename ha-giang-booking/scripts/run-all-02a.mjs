import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const outDirIdx = process.argv.indexOf('--out-dir');
const customOutDir = outDirIdx !== -1 && process.argv[outDirIdx + 1] ? process.argv[outDirIdx + 1] : null;

function runStep(label, scriptRelPath, extraArgs = []) {
  console.log(`\n================================================================`);
  console.log(`[02A.1-PIPELINE] ${label} -> node ${scriptRelPath} ${extraArgs.join(' ')}`);
  console.log(`================================================================`);
  execFileSync(process.execPath, [path.join(REPO_ROOT, scriptRelPath), ...extraArgs], {
    cwd: REPO_ROOT,
    stdio: 'inherit'
  });
}

const evArgs = customOutDir ? ['--out-dir', path.join(customOutDir, 'evidence')] : [];
const uiArgs = customOutDir ? ['--out-dir', path.join(customOutDir, 'qa-evidence')] : [];

runStep('1/5 WCAG 2.2 18-Pair Contrast Audit from tokens.css', 'scripts/compute-contrast.mjs', evArgs);
runStep('2/5 Backend, 2-Session PG16, W50/W51 Finance & 3-State Restore Suite (AT-01..AT-12)', 'tests/run-acceptance-02a.mjs', evArgs);
runStep('3/5 Chrome Headless Static Prototype Suite (360px/390px & Offline SW)', 'tests/run-ui-rc2.mjs', uiArgs);
runStep('4/5 End-to-End Two-Browser Live UI -> HTTP API -> PG16 -> Offline Pass + HAR Suite', 'tests/run-e2e-ui-api-02a1.mjs', evArgs);

if (!customOutDir) {
  runStep('5/5 Portability Scan & Byte-Exact SHA256SUMS Generation', 'scripts/generate-sha256sums.mjs');
} else {
  runStep('5/5 Verify Original Committed SHA256SUMS Manifest Intact', 'scripts/verify-sha256sums.mjs');
}

console.log(`\n[02A.1-PIPELINE] ALL PACKAGE 02A.1 VERIFICATION STEPS PASSED.`);
