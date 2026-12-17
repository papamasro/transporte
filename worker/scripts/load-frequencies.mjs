#!/usr/bin/env node
/**
 * Carga la tabla compacta `shape_schedules` (1 fila por shape_id, ~2.000 filas) en D1
 * (`transporte-feed`) a partir de un GTFS Frequency de colectivos del GCBA (`trips.txt`,
 * `frequencies.txt` y `stop_times.txt`).
 *
 * Cada fila guarda JSON compacto con:
 *   - `f`: franjas de frecuencia por service_id (`HI`, `SI`, `DI`, `FI`):
 *          `[[startSec, endSec, headwaySec], ...]`
 *   - `t`: puntos de tiempo relativos desde cabecera por service_id (índice de parada 0-based):
 *          `[[stopIdx, offsetSec], ...]`
 *
 * Costo en D1: ~2.000 escrituras (2 % de la cuota diaria Free de 100.000) y 0 lecturas al
 * leer el GTFS localmente.
 *
 * Uso (desde worker/):
 *   node scripts/load-frequencies.mjs --dir=/ruta/gtfs-extraido --local
 *   node scripts/load-frequencies.mjs --zip=/ruta/colectivos-gtfs-frequency.zip --remote
 *   node scripts/load-frequencies.mjs --remote                 # baja BA Data público si no se pasa --zip/--dir
 *   GCBA_CLIENT_ID=... GCBA_CLIENT_SECRET=... node scripts/load-frequencies.mjs --gcba --remote
 *   node scripts/load-frequencies.mjs --dir=... --dry-run
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, '..');
const DB_NAME = 'transporte-feed';
const WRANGLER_BIN = path.join(WORKER_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const OUT_DIR = path.join(os.tmpdir(), 'radaramba-d1-schedules');
const PUBLIC_BA_DATA_URL = 'https://cdn.buenosaires.gob.ar/datosabiertos/datasets/transporte-y-obras-publicas/colectivos-gtfs-frequency/colectivos-gtfs-frequency.zip';
const GCBA_FREQ_BASE_URL = 'https://apitransporte.buenosaires.gob.ar/colectivos/feed-gtfs-frequency';

const argv = process.argv.slice(2);
const REMOTE = argv.includes('--remote');
const DRY_RUN = argv.includes('--dry-run');
const USE_GCBA = argv.includes('--gcba');
const MODE_FLAG = REMOTE ? '--remote' : '--local';
const argValue = prefix => {
    const found = argv.find(a => a.startsWith(`${prefix}=`));
    return found ? found.slice(prefix.length + 1) : '';
};
const ZIP_ARG = argValue('--zip');
const DIR_ARG = argValue('--dir');

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sqlQuote(value) {
    if (value === null || value === undefined) return 'NULL';
    return `'${String(value).replaceAll("'", "''")}'`;
}

// Parser CSV RFC 4180 mínimo (soporta campos entre comillas y "" escapadas).
function parseCsvLine(line) {
    const out = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"') {
                if (line[i + 1] === '"') {
                    current += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                current += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            out.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    out.push(current.trim());
    return out;
}

function parseGtfsTimeToSec(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const match = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = match[3] ? Number(match[3]) : 0;
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
}

async function forEachCsvRow(filePath, onRow) {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let headers = null;
    for await (const rawLine of rl) {
        const line = headers === null ? rawLine.replace(/^\uFEFF/, '') : rawLine;
        if (!line) continue;
        const fields = parseCsvLine(line);
        if (headers === null) {
            headers = fields;
            continue;
        }
        const row = {};
        for (let i = 0; i < headers.length; i += 1) {
            row[headers[i]] = fields[i] ?? '';
        }
        onRow(row);
    }
}

function downloadZip(url, destPath) {
    console.log(`  Descargando GTFS Frequency en ${destPath}...`);
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const res = spawnSync(curlBin, ['-fsSL', '--retry', '3', '--max-time', '180', '-o', destPath, url], {
        encoding: 'utf8',
    });
    if (res.status !== 0) {
        throw new Error(`No se pudo descargar el GTFS Frequency: ${res.stderr || res.stdout}`);
    }
}

function extractRequiredFromZip(zipPath, targetDir) {
    fs.mkdirSync(targetDir, { recursive: true });
    const required = ['trips.txt', 'frequencies.txt', 'stop_times.txt'];
    if (process.platform === 'win32') {
        const ps = [
            'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
            `$z = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(path.resolve(zipPath))});`,
            'try {',
            '  foreach ($e in $z.Entries) {',
            '    $bn = [System.IO.Path]::GetFileName($e.FullName);',
            `    if (${JSON.stringify(required)} -contains $bn) {`,
            `      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path ${JSON.stringify(path.resolve(targetDir))} $bn), $true);`,
            '    }',
            '  }',
            '} finally { $z.Dispose(); }',
        ].join(' ');
        const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
        if (res.status !== 0) throw new Error(`Error extrayendo ZIP: ${res.stderr || res.stdout}`);
    } else {
        const res = spawnSync('unzip', ['-o', '-j', zipPath, ...required, '-d', targetDir], { encoding: 'utf8' });
        if (res.status !== 0) throw new Error(`Error extrayendo ZIP: ${res.stderr || res.stdout}`);
    }
    for (const file of required) {
        if (!fs.existsSync(path.join(targetDir, file))) {
            throw new Error(`Falta ${file} dentro de ${zipPath}`);
        }
    }
}

function resolveGtfsDir() {
    if (DIR_ARG) return path.resolve(DIR_ARG);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const extractDir = path.join(OUT_DIR, 'extracted');
    let zipPath = ZIP_ARG ? path.resolve(ZIP_ARG) : path.join(OUT_DIR, 'colectivos-gtfs-frequency.zip');
    if (!ZIP_ARG) {
        if (USE_GCBA) {
            const clientId = process.env.GCBA_CLIENT_ID || '';
            const clientSecret = process.env.GCBA_CLIENT_SECRET || '';
            if (!clientId || !clientSecret) {
                throw new Error('Con --gcba definí las variables de entorno GCBA_CLIENT_ID y GCBA_CLIENT_SECRET.');
            }
            const url = `${GCBA_FREQ_BASE_URL}?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`;
            downloadZip(url, zipPath);
        } else {
            downloadZip(PUBLIC_BA_DATA_URL, zipPath);
        }
    }
    extractRequiredFromZip(zipPath, extractDir);
    return extractDir;
}

function runD1File(filePath, attempt = 1) {
    const res = spawnSync(
        process.execPath,
        [WRANGLER_BIN, 'd1', 'execute', DB_NAME, MODE_FLAG, '--file', filePath],
        { cwd: WORKER_DIR, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
    );
    if (res.status !== 0) {
        const msg = `${res.stderr || ''}\n${res.stdout || ''}`;
        if ((msg.includes('7429') || /overloaded|too many resources/i.test(msg)) && attempt <= 5) {
            const waitMs = attempt * 5000;
            console.log(`   [D1 throttle] esperando ${waitMs / 1000}s en ${path.basename(filePath)} (reintento ${attempt}/5)...`);
            sleepSync(waitMs);
            return runD1File(filePath, attempt + 1);
        }
        throw new Error(`Wrangler D1 file error (${path.basename(filePath)}): ${res.stderr || res.stdout}`);
    }
}

function writeAndApplyChunks(prefix, statements, maxChunkBytes = 700_000) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const files = [];
    let current = [];
    let currentBytes = 0;
    const flush = () => {
        if (!current.length) return;
        const idx = String(files.length + 1).padStart(3, '0');
        const filePath = path.join(OUT_DIR, `${prefix}_${idx}.sql`);
        fs.writeFileSync(filePath, `${current.join('\n')}\n`, 'utf8');
        files.push(filePath);
        current = [];
        currentBytes = 0;
    };
    for (const stmt of statements) {
        const bytes = Buffer.byteLength(stmt, 'utf8') + 1;
        if (current.length > 0 && currentBytes + bytes > maxChunkBytes) flush();
        current.push(stmt);
        currentBytes += bytes;
    }
    flush();

    console.log(`  Generados ${files.length} archivos SQL (${prefix}) en ${OUT_DIR}`);
    if (DRY_RUN) return;
    for (let i = 0; i < files.length; i += 1) {
        runD1File(files[i]);
        console.log(`  [${i + 1}/${files.length}] OK ${path.basename(files[i])}`);
        if (REMOTE && i + 1 < files.length) sleepSync(1200);
    }
}

async function buildShapeSchedules(gtfsDir) {
    // 1. trips.txt -> trip_id -> { shapeId, serviceId }
    const tripMeta = new Map();
    await forEachCsvRow(path.join(gtfsDir, 'trips.txt'), row => {
        const tripId = row.trip_id;
        const shapeId = row.shape_id;
        const serviceId = (row.service_id || '').toUpperCase();
        if (!tripId || !shapeId || !serviceId) return;
        tripMeta.set(tripId, { shapeId, serviceId });
    });
    console.log(`  trips.txt leídos: ${tripMeta.size}`);

    // 2. frequencies.txt -> shapeId -> serviceId -> [[startSec, endSec, headwaySec], ...]
    const freqByShape = new Map();
    const activeTripIds = new Set();
    let freqRows = 0;
    await forEachCsvRow(path.join(gtfsDir, 'frequencies.txt'), row => {
        const meta = tripMeta.get(row.trip_id);
        if (!meta) return;
        const startSec = parseGtfsTimeToSec(row.start_time);
        const endSec = parseGtfsTimeToSec(row.end_time);
        const headwaySec = Number(row.headway_secs);
        if (startSec === null || endSec === null || endSec < startSec || !Number.isFinite(headwaySec) || headwaySec < 60) {
            return;
        }
        freqRows += 1;
        activeTripIds.add(row.trip_id);
        let bySvc = freqByShape.get(meta.shapeId);
        if (!bySvc) {
            bySvc = new Map();
            freqByShape.set(meta.shapeId, bySvc);
        }
        let list = bySvc.get(meta.serviceId);
        if (!list) {
            list = [];
            bySvc.set(meta.serviceId, list);
        }
        list.push([startSec, endSec, Math.round(headwaySec)]);
    });
    console.log(`  frequencies.txt válidas: ${freqRows} (${freqByShape.size} shapes, ${activeTripIds.size} trips)`);

    // 3. stop_times.txt -> timepoints relativos por trip_id (índice 0-based en la secuencia del trip)
    const seqsByTrip = new Map();
    const timesByTrip = new Map();
    await forEachCsvRow(path.join(gtfsDir, 'stop_times.txt'), row => {
        const tripId = row.trip_id;
        if (!activeTripIds.has(tripId)) return;
        const seq = Number(row.stop_sequence);
        if (!Number.isFinite(seq)) return;
        let seqList = seqsByTrip.get(tripId);
        if (!seqList) {
            seqList = [];
            seqsByTrip.set(tripId, seqList);
        }
        seqList.push(seq);
        const timeSec = parseGtfsTimeToSec(row.arrival_time) ?? parseGtfsTimeToSec(row.departure_time);
        if (timeSec !== null) {
            let tMap = timesByTrip.get(tripId);
            if (!tMap) {
                tMap = new Map();
                timesByTrip.set(tripId, tMap);
            }
            tMap.set(seq, timeSec);
        }
    });

    const timepointsByShape = new Map();
    for (const tripId of activeTripIds) {
        const meta = tripMeta.get(tripId);
        const seqList = seqsByTrip.get(tripId);
        const tMap = timesByTrip.get(tripId);
        if (!meta || !seqList?.length || !tMap?.size) continue;
        const sortedSeqs = [...new Set(seqList)].sort((a, b) => a - b);
        const seqToIdx = new Map(sortedSeqs.map((seq, idx) => [seq, idx]));
        const rawPoints = [...tMap.entries()]
            .map(([seq, sec]) => [seqToIdx.get(seq), sec])
            .filter(([idx]) => Number.isInteger(idx))
            .sort((a, b) => a[0] - b[0]);
        if (rawPoints.length === 0) continue;
        const baseSec = rawPoints[0][1];
        const normalized = rawPoints.map(([idx, sec]) => [idx, Math.max(0, sec - baseSec)]);
        let bySvc = timepointsByShape.get(meta.shapeId);
        if (!bySvc) {
            bySvc = new Map();
            timepointsByShape.set(meta.shapeId, bySvc);
        }
        bySvc.set(meta.serviceId, normalized);
    }

    // 4. Compactar JSON por shape_id
    const SERVICE_ORDER = ['HI', 'SI', 'DI', 'FI'];
    const schedules = [];
    for (const [shapeId, bySvc] of freqByShape) {
        const f = {};
        const dedupeWindows = list => {
            const sorted = [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
            const out = [];
            for (const item of sorted) {
                const prev = out[out.length - 1];
                if (prev && prev[0] === item[0] && prev[1] === item[1] && prev[2] === item[2]) continue;
                out.push(item);
            }
            return out;
        };
        const orderedKeys = [...new Set([...SERVICE_ORDER, ...bySvc.keys()])].filter(k => bySvc.has(k));
        for (const svc of orderedKeys) {
            f[svc] = dedupeWindows(bySvc.get(svc));
        }
        // Si FI (feriado) es idéntico a DI (domingo), omitir FI para ahorrar bytes (el runtime cae FI -> DI).
        if (f.FI && f.DI && JSON.stringify(f.FI) === JSON.stringify(f.DI)) {
            delete f.FI;
        }

        const tBySvc = timepointsByShape.get(shapeId);
        const t = {};
        if (tBySvc && tBySvc.size > 0) {
            const baseKey = tBySvc.has('HI') ? 'HI' : [...tBySvc.keys()][0];
            const baseJson = JSON.stringify(tBySvc.get(baseKey));
            t[baseKey] = tBySvc.get(baseKey);
            for (const [svc, pts] of tBySvc) {
                if (svc === baseKey) continue;
                if (svc === 'FI' && tBySvc.has('DI') && JSON.stringify(pts) === JSON.stringify(tBySvc.get('DI'))) continue;
                if (JSON.stringify(pts) !== baseJson) t[svc] = pts;
            }
        }

        const payload = Object.keys(t).length > 0 ? { f, t } : { f };
        schedules.push({ shapeId: String(shapeId), json: JSON.stringify(payload) });
    }
    schedules.sort((a, b) => a.shapeId.localeCompare(b.shapeId));
    return schedules;
}

async function main() {
    console.log(`\n=== Carga de shape_schedules (${MODE_FLAG}${DRY_RUN ? ', dry-run' : ''}) ===`);
    const gtfsDir = resolveGtfsDir();
    const schedules = await buildShapeSchedules(gtfsDir);
    const totalBytes = schedules.reduce((acc, item) => acc + Buffer.byteLength(item.json, 'utf8'), 0);
    console.log(`  Shapes con horarios preparados: ${schedules.length} (~${Math.round(totalBytes / 1024)} KiB JSON)`);
    const sample = schedules.find(s => s.shapeId === '12770') || schedules[0];
    if (sample) console.log(`  Ejemplo (${sample.shapeId}): ${sample.json}`);

    const ddl = [
        'CREATE TABLE IF NOT EXISTS shape_schedules (shape_id TEXT PRIMARY KEY, schedule_json TEXT NOT NULL) WITHOUT ROWID;',
    ];
    writeAndApplyChunks('schedules_ddl', ddl);

    const inserts = [];
    for (let i = 0; i < schedules.length; i += 100) {
        const batch = schedules.slice(i, i + 100);
        const tuples = batch.map(item => `(${sqlQuote(item.shapeId)},${sqlQuote(item.json)})`);
        inserts.push(`INSERT OR REPLACE INTO shape_schedules (shape_id, schedule_json) VALUES\n${tuples.join(',\n')};`);
    }
    writeAndApplyChunks('schedules_data', inserts, 700_000);
    console.log('Carga de shape_schedules completada.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
