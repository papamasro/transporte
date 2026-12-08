// Compila los parciales de assets/styles/partials/*.css en assets/styles/main.css (orden alfabético).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARTIALS_DIR = path.join(ROOT, 'assets', 'styles', 'partials');
const OUT_FILE = path.join(ROOT, 'assets', 'styles', 'main.css');

const files = readdirSync(PARTIALS_DIR)
    .filter(name => name.endsWith('.css'))
    .sort();

const header = '/* Archivo generado por scripts/build-styles.mjs a partir de assets/styles/partials/*.css. No editar a mano. */\n\n';
const body = files
    .map(name => readFileSync(path.join(PARTIALS_DIR, name), 'utf8').replace(/\r\n/g, '\n').trimEnd())
    .join('\n\n');

writeFileSync(OUT_FILE, `${header}${body}\n`, 'utf8');
console.log(`main.css generado (${files.length} parciales).`);
