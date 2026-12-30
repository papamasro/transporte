#!/usr/bin/env node
/**
 * Auto-incrementa `CACHE_VERSION` en `sw.js` y `appVersion` en `js/app/config.js`
 * cuando el commit en curso modifica archivos del app shell (HTML, CSS, JS, manifest, íconos, sw.js)
 * y la versión todavía no fue subida respecto de HEAD.
 *
 * Se ejecuta automáticamente en pre-commit (vía `scripts/run-all-checks.mjs`) y también
 * puede correrse a mano con `npm run bump:cache` (con `--force` para forzar el salto).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SW_PATH = path.join(ROOT, 'sw.js');
const CONFIG_PATH = path.join(ROOT, 'js', 'app', 'config.js');
const FORCE = process.argv.includes('--force');
const STAGE = process.argv.includes('--stage');

const APP_SHELL_PATTERN = /^(?:index\.html|manifest\.webmanifest|sw\.js|js\/|assets\/)/;

function git(args) {
    const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    return res.status === 0 ? (res.stdout || '').trim() : '';
}

function extractSwVersion(source) {
    const m = String(source || '').match(/const\s+CACHE_VERSION\s*=\s*'v(\d+)'/);
    return m ? Number(m[1]) : null;
}

const currentSw = fs.readFileSync(SW_PATH, 'utf8');
const currentVer = extractSwVersion(currentSw);
if (!Number.isInteger(currentVer)) {
    console.error('❌ No se pudo leer CACHE_VERSION en sw.js');
    process.exit(1);
}

if (!FORCE) {
    const staged = git(['diff', '--cached', '--name-only']).split(/\r?\n/).filter(Boolean);
    const touchesAppShell = staged.some(file => APP_SHELL_PATTERN.test(file));
    if (!touchesAppShell) {
        process.exit(0);
    }
    const headSw = git(['show', 'HEAD:sw.js']);
    const headVer = extractSwVersion(headSw);
    if (Number.isInteger(headVer) && currentVer > headVer) {
        // Ya fue subida manualmente en este commit: sincronizar appVersion por las dudas y salir.
        const targetTag = `v${currentVer}`;
        const cfg = fs.readFileSync(CONFIG_PATH, 'utf8');
        const syncedCfg = cfg.replace(/(appVersion:\s*)'v\d+'/, `$1'${targetTag}'`);
        if (syncedCfg !== cfg) {
            fs.writeFileSync(CONFIG_PATH, syncedCfg, 'utf8');
            if (STAGE) git(['add', 'js/app/config.js']);
        }
        process.exit(0);
    }
}

const nextVer = currentVer + 1;
const nextTag = `v${nextVer}`;

const updatedSw = currentSw.replace(/(const\s+CACHE_VERSION\s*=\s*)'v\d+'/, `$1'${nextTag}'`);
const currentCfg = fs.readFileSync(CONFIG_PATH, 'utf8');
const updatedCfg = currentCfg.replace(/(appVersion:\s*)'v\d+'/, `$1'${nextTag}'`);

fs.writeFileSync(SW_PATH, updatedSw, 'utf8');
fs.writeFileSync(CONFIG_PATH, updatedCfg, 'utf8');

if (STAGE) {
    git(['add', 'sw.js', 'js/app/config.js']);
}

console.log(`🔄 CACHE_VERSION y appVersion actualizados automáticamente: v${currentVer} → ${nextTag}`);
