#!/usr/bin/env node
/**
 * Genera el resumen Markdown para GitHub Actions ($GITHUB_STEP_SUMMARY) y lo imprime en consola.
 * Muestra el estado de cada paso de CI, conteos de unitarios/Worker/Playwright y, si algo falló,
 * lista cada test fallido con proyecto, archivo:línea y error exacto directamente en la portada del run.
 */

import fs from 'node:fs';

const env = process.env;
const summaryFile = env.GITHUB_STEP_SUMMARY || '';

function iconFor(outcome) {
    if (outcome === 'success') return '✅';
    if (outcome === 'failure') return '❌';
    if (outcome === 'skipped') return '⏭️';
    if (outcome === 'cancelled') return '🚫';
    return 'ℹ️';
}

function readText(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return '';
    try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

function stripAnsi(text) {
    return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function parseNodeUnitLog(text) {
    const clean = stripAnsi(text);
    const num = key => {
        const m = clean.match(new RegExp(`^[ℹ#]\\s*${key}\\s+(\\d+)`, 'm'));
        return m ? Number(m[1]) : null;
    };
    const total = num('tests');
    const pass = num('pass');
    const fail = num('fail');
    const failedLines = clean
        .split('\n')
        .filter(line => /^\s*[✖✗]\s+/.test(line) || /AssertionError|Error:/.test(line))
        .slice(0, 25);
    return { total, pass, fail, failedLines };
}

function parseWorkerUnitLog(text) {
    const clean = stripAnsi(text);
    const okCount = (clean.match(/^OK\s+/gm) || []).length;
    const failLines = clean
        .split('\n')
        .filter(line => /^FAIL\s+|^ERROR\s+|fallas$/i.test(line.trim()))
        .slice(0, 25);
    return { okCount, failLines };
}

function collectPlaywrightFailures(suites, parentTitles = [], out = []) {
    for (const suite of suites || []) {
        const nextTitles = suite.title ? [...parentTitles, suite.title] : parentTitles;
        for (const spec of suite.specs || []) {
            for (const test of spec.tests || []) {
                const results = test.results || [];
                const last = results.at(-1);
                const status = test.status || last?.status;
                if (status === 'unexpected' || last?.status === 'failed' || last?.status === 'timedOut') {
                    const errMsg = stripAnsi(last?.error?.message || last?.errors?.[0]?.message || 'Error sin detalle')
                        .split('\n')
                        .slice(0, 6)
                        .join('\n');
                    out.push({
                        project: test.projectName || '',
                        title: [...nextTitles, spec.title].filter(Boolean).join(' › '),
                        location: `${spec.file || suite.file || ''}:${spec.line || ''}`,
                        status: last?.status || status,
                        error: errMsg,
                    });
                }
            }
        }
        collectPlaywrightFailures(suite.suites, nextTitles, out);
    }
    return out;
}

function parsePlaywrightJson(filePath) {
    const raw = readText(filePath);
    if (!raw) return null;
    try {
        const data = JSON.parse(raw);
        const stats = data.stats || {};
        const passed = Number(stats.expected || 0);
        const failed = Number(stats.unexpected || 0);
        const flaky = Number(stats.flaky || 0);
        const skipped = Number(stats.skipped || 0);
        const durationSec = Number.isFinite(Number(stats.duration))
            ? `${(Number(stats.duration) / 1000).toFixed(1)} s`
            : '';
        const failures = collectPlaywrightFailures(data.suites || []);
        return { passed, failed, flaky, skipped, durationSec, failures };
    } catch {
        return null;
    }
}

const steps = [
    { name: 'CSS compilado al día', outcome: env.OUTCOME_CSS },
    { name: 'Sintaxis JS (node --check)', outcome: env.OUTCOME_JS },
    { name: 'Tests unitarios del front', outcome: env.OUTCOME_UNIT },
    { name: 'Tests unitarios del worker', outcome: env.OUTCOME_WORKER },
    { name: 'Tests E2E (Playwright, mobile + desktop)', outcome: env.OUTCOME_E2E },
];

const unit = parseNodeUnitLog(readText(env.LOG_UNIT));
const worker = parseWorkerUnitLog(readText(env.LOG_WORKER));
const e2e = parsePlaywrightJson(env.PLAYWRIGHT_JSON);

const detailFor = name => {
    if (name === 'Tests unitarios del front' && unit.total !== null) {
        return `${unit.pass ?? 0}/${unit.total} pasaron${unit.fail ? ` (${unit.fail} fallaron)` : ''}`;
    }
    if (name === 'Tests unitarios del worker' && (worker.okCount > 0 || worker.failLines.length > 0)) {
        return `${worker.okCount} OK${worker.failLines.length ? ` (${worker.failLines.length} fallos)` : ''}`;
    }
    if (name.startsWith('Tests E2E') && e2e) {
        const parts = [`${e2e.passed} pasaron`];
        if (e2e.failed) parts.push(`**${e2e.failed} fallaron**`);
        if (e2e.flaky) parts.push(`${e2e.flaky} flaky`);
        if (e2e.skipped) parts.push(`${e2e.skipped} omitidos`);
        if (e2e.durationSec) parts.push(e2e.durationSec);
        return parts.join(' · ');
    }
    return '';
};

const anyFailed = steps.some(s => s.outcome === 'failure');
const lines = [
    `## ${anyFailed ? '❌' : '✅'} Resumen de CI — Radar AMBA`,
    '',
    '| Etapa | Estado | Detalle |',
    '| --- | :---: | --- |',
    ...steps.map(s => `| ${s.name} | ${iconFor(s.outcome)} ${s.outcome || 'n/a'} | ${detailFor(s.name)} |`),
    '',
];

if (env.OUTCOME_CSS === 'failure') {
    const cssLog = stripAnsi(readText(env.LOG_CSS)).trim().split('\n').slice(-20).join('\n');
    if (cssLog) {
        lines.push('### ❌ Error en CSS compilado', '```text', cssLog, '```', '');
    }
}

if (env.OUTCOME_JS === 'failure') {
    const jsLog = stripAnsi(readText(env.LOG_JS)).trim().split('\n').slice(-20).join('\n');
    if (jsLog) {
        lines.push('### ❌ Error de sintaxis JS', '```text', jsLog, '```', '');
    }
}

if (env.OUTCOME_UNIT === 'failure' && unit.failedLines.length > 0) {
    lines.push('### ❌ Unitarios del front fallidos', '```text', unit.failedLines.join('\n'), '```', '');
}

if (env.OUTCOME_WORKER === 'failure' && worker.failLines.length > 0) {
    lines.push('### ❌ Unitarios del worker fallidos', '```text', worker.failLines.join('\n'), '```', '');
}

if (e2e && e2e.failures.length > 0) {
    lines.push(`### ❌ Tests E2E fallidos (${e2e.failures.length})`, '');
    for (const f of e2e.failures.slice(0, 20)) {
        const proj = f.project ? `[${f.project}] ` : '';
        lines.push(`- **${proj}${f.title}** (\`${f.location}\` · ${f.status})`);
        if (f.error) {
            lines.push('  ```text', ...f.error.split('\n').map(l => `  ${l}`), '  ```');
        }
    }
    lines.push('');
} else if (env.OUTCOME_E2E === 'failure') {
    const e2eTail = stripAnsi(readText(env.LOG_E2E)).trim().split('\n').slice(-25).join('\n');
    if (e2eTail) {
        lines.push('### ❌ Error en Playwright E2E (sin JSON de resultados)', '```text', e2eTail, '```', '');
    }
}

const markdown = lines.join('\n');
console.log(markdown);
if (summaryFile) {
    fs.appendFileSync(summaryFile, `${markdown}\n`, 'utf8');
}
