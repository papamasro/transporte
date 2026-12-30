#!/usr/bin/env node
/**
 * Corre localmente los mismos 5 checks que GitHub Actions CI antes de commitear o pushear:
 *   1. CSS compilado al día (build:css + git diff)
 *   2. Sintaxis JS (node --check en todos los .js / .mjs)
 *   3. Tests unitarios del front (npm run test:unit)
 *   4. Tests unitarios del worker (npm run test:worker)
 *   5. Tests E2E Playwright (npm run test:e2e)
 *
 * Compatible con Windows (PowerShell / Git Bash), Linux y macOS.
 * En pre-commit guarda un sello con el hash del árbol verificado para que pre-push
 * no vuelva a correr todo dos veces seguidas sobre el mismo commit.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STAMP_FILE = path.join(ROOT, '.git', '.last-checks-ok');
const IS_WIN = process.platform === 'win32';
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';

const argv = process.argv.slice(2);
const hookArg = (argv.find(a => a.startsWith('--hook=')) || '').split('=')[1] || '';
const FAST_MODE = argv.includes('--fast');

if (process.env.SKIP_HOOKS === '1') {
    console.log('⚠️  SKIP_HOOKS=1 activo: omitiendo checks de git hook.');
    process.exit(0);
}

function capture(cmd, args) {
    const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', shell: IS_WIN && cmd.endsWith('.cmd') });
    return res.status === 0 ? (res.stdout || '').trim() : '';
}

function runStep(title, fn) {
    const started = Date.now();
    console.log(`\n▶ ${title}`);
    fn();
    const sec = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`✅ ${title} (${sec} s)`);
}

function execOrFail(cmd, args, label) {
    const res = spawnSync(cmd, args, {
        cwd: ROOT,
        stdio: 'inherit',
        shell: IS_WIN && cmd.endsWith('.cmd'),
    });
    if (res.status !== 0) {
        console.error(`\n❌ Falló: ${label} (exit ${res.status ?? 1})`);
        process.exit(res.status || 1);
    }
}

function collectJsFiles() {
    const files = [];
    const direct = ['sw.js', 'playwright.config.mjs', 'worker/index.js'];
    for (const rel of direct) {
        const abs = path.join(ROOT, rel);
        if (fs.existsSync(abs)) files.push(abs);
    }
    const dirs = ['js', 'scripts', 'tests', 'worker/test', 'worker/scripts'];
    const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) files.push(full);
        }
    };
    for (const rel of dirs) walk(path.join(ROOT, rel));
    return files;
}

function currentTreeSignature() {
    if (hookArg === 'pre-commit') {
        return capture('git', ['write-tree']);
    }
    const headTree = capture('git', ['rev-parse', 'HEAD^{tree}']);
    const dirty = capture('git', ['status', '--porcelain', '--untracked-files=no']);
    return dirty ? '' : headTree;
}

function readStamp() {
    try { return fs.readFileSync(STAMP_FILE, 'utf8').trim(); } catch { return ''; }
}

function writeStamp(sig) {
    if (!sig) return;
    try { fs.writeFileSync(STAMP_FILE, `${sig}\n`, 'utf8'); } catch {}
}

// Si pre-commit ya verificó exactamente este árbol hace un momento, pre-push no duplica la corrida.
if (hookArg === 'pre-push' && !FAST_MODE) {
    const sig = currentTreeSignature();
    if (sig && sig === readStamp()) {
        console.log('✅ Todos los checks (CSS, JS, unitarios, worker y E2E) ya pasaron en pre-commit para este commit.');
        process.exit(0);
    }
}

console.log(`=== Radar AMBA — Verificación completa${hookArg ? ` (${hookArg})` : ''} ===`);

if (hookArg === 'pre-commit') {
    execOrFail(process.execPath, [path.join(ROOT, 'scripts', 'bump-cache-version.mjs'), '--stage'], 'auto-bump CACHE_VERSION');
}

runStep('1/5 CSS compilado al día', () => {
    execOrFail(NPM_BIN, ['run', 'build:css'], 'npm run build:css');
    const diff = spawnSync('git', ['diff', '--exit-code', '--', 'assets/styles/tailwind.css', 'assets/styles/main.css'], {
        cwd: ROOT,
        stdio: 'inherit',
    });
    if (diff.status !== 0) {
        console.error("\n❌ CSS desactualizado: corrí 'npm run build:css', revisá los cambios y agregalos al commit.");
        process.exit(1);
    }
});

runStep('2/5 Sintaxis JS (node --check)', () => {
    const files = collectJsFiles();
    for (const file of files) {
        const res = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, stdio: 'inherit' });
        if (res.status !== 0) {
            console.error(`\n❌ Error de sintaxis en ${path.relative(ROOT, file)}`);
            process.exit(res.status || 1);
        }
    }
    console.log(`   ${files.length} archivos JS/MJS verificados OK`);
});

runStep('3/5 Tests unitarios del front', () => {
    execOrFail(NPM_BIN, ['run', 'test:unit'], 'npm run test:unit');
});

runStep('4/5 Tests unitarios del worker', () => {
    execOrFail(NPM_BIN, ['run', 'test:worker'], 'npm run test:worker');
});

if (!FAST_MODE) {
    runStep('5/5 Tests E2E (Playwright, mobile + desktop)', () => {
        execOrFail(NPM_BIN, ['run', 'test:e2e'], 'npm run test:e2e');
    });
    writeStamp(currentTreeSignature());
}

console.log('\n🎉 Todos los checks pasaron OK.');
