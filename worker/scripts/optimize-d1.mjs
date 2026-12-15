#!/usr/bin/env node
/**
 * Construye las tablas compactas e índices faltantes en D1 (`transporte-feed`) para reducir
 * ~10x–20x las lecturas diarias (`rows_read`) sin perder ningún colectivo, ramal ni parada.
 *
 * Respeta la cuota gratuita de Cloudflare D1 (5 M rows_read/día, 100 k rows_written/día)
 * separando la aplicación en 2 etapas seguras:
 *
 *   --stage=1  (~24 k writes, ~900 k reads):
 *     - Índices faltantes en routes/trips (0001_indexes.sql)
 *     - `shape_geoms` (1 fila por shape_id -> 480x menos lecturas de shapes)
 *     - `canonical_trip_stops` (1 fila por trip canónico -> 150x menos lecturas en transbordos)
 *
 *   --stage=2  (~80 k writes, ~160 k reads; correr en otro día UTC en plan Free):
 *     - `canonical_stop_times` (WITHOUT ROWID PRIMARY KEY (stop_id, trip_id, stop_sequence):
 *       1 solo trip canónico por shape_id en vez de 5–8 copias por service_id -> 5x–15x menos lecturas)
 *
 * Uso (desde worker/):
 *   node scripts/optimize-d1.mjs --stage=1 --local     # prueba en D1 local
 *   node scripts/optimize-d1.mjs --stage=1 --remote    # aplica etapa 1 en D1 producción
 *   node scripts/optimize-d1.mjs --stage=2 --remote    # aplica etapa 2 al día UTC siguiente
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, '..');
const DB_NAME = 'transporte-feed';
const WRANGLER_BIN = path.join(WORKER_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const OUT_DIR = path.join(os.tmpdir(), 'radaramba-d1-optimize');

const argv = process.argv.slice(2);
const REMOTE = argv.includes('--remote');
const LOCAL = argv.includes('--local') || !REMOTE;
const DRY_RUN = argv.includes('--dry-run');
const stageArg = (argv.find(a => a.startsWith('--stage=')) || '--stage=1').split('=')[1];
const MODE_FLAG = REMOTE ? '--remote' : '--local';

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sqlQuote(value) {
    if (value === null || value === undefined) return 'NULL';
    return `'${String(value).replace(/'/g, "''")}'`;
}

function runD1Json(sql, attempt = 1) {
    const res = spawnSync(
        process.execPath,
        [WRANGLER_BIN, 'd1', 'execute', DB_NAME, MODE_FLAG, '--json', '--command', sql],
        { cwd: WORKER_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.status !== 0) {
        const msg = `${res.stderr || ''}\n${res.stdout || ''}`;
        if ((msg.includes('7429') || /overloaded|too many resources/i.test(msg)) && attempt <= 5) {
            const waitMs = attempt * 4000;
            console.log(`   [D1 throttle] esperando ${waitMs / 1000}s (reintento ${attempt}/5)...`);
            sleepSync(waitMs);
            return runD1Json(sql, attempt + 1);
        }
        throw new Error(`Wrangler D1 error (exit ${res.status}): ${res.stderr || res.stdout}`);
    }
    const start = res.stdout.indexOf('[');
    if (start < 0) throw new Error(`Respuesta no JSON de D1: ${res.stdout.slice(0, 300)}`);
    const parsed = JSON.parse(res.stdout.slice(start));
    return parsed[0]?.results || [];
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

function writeAndApplyChunks(prefix, statements, maxChunkBytes = 900_000) {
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

function runStage1() {
    console.log(`\n=== Etapa 1 (${MODE_FLAG}): índices routes/trips + shape_geoms + canonical_trip_stops ===`);

    // 1. Índices baratos faltantes en routes/trips + DDL de tablas compactas
    const ddlStatements = [
        'CREATE INDEX IF NOT EXISTS idx_routes_short_name ON routes(route_short_name);',
        'CREATE INDEX IF NOT EXISTS idx_trips_route_id ON trips(route_id);',
        'CREATE TABLE IF NOT EXISTS shape_geoms (shape_id TEXT PRIMARY KEY, coords TEXT NOT NULL) WITHOUT ROWID;',
        'CREATE TABLE IF NOT EXISTS canonical_trip_stops (trip_id TEXT PRIMARY KEY, stops_json TEXT NOT NULL) WITHOUT ROWID;',
    ];
    writeAndApplyChunks('stage1_ddl', ddlStatements);

    // 2. Obtener 1 trip canónico por shape_id
    const canonicalTrips = runD1Json('SELECT shape_id, MIN(trip_id) AS trip_id FROM trips WHERE shape_id IS NOT NULL GROUP BY shape_id;');
    console.log(`  Shapes/trips canónicos detectados: ${canonicalTrips.length}`);

    // 3. Construir shape_geoms en lotes de 40 shape_ids
    const shapeIds = canonicalTrips.map(r => String(r.shape_id)).filter(Boolean);
    const shapeInserts = [];
    for (let i = 0; i < shapeIds.length; i += 40) {
        const batch = shapeIds.slice(i, i + 40);
        const inList = batch.map(sqlQuote).join(',');
        const rows = runD1Json(`SELECT shape_id, shape_pt_lat AS lat, shape_pt_lon AS lon FROM shapes WHERE shape_id IN (${inList}) ORDER BY shape_id, shape_pt_sequence;`);
        const byShape = new Map();
        for (const r of rows) {
            const sid = String(r.shape_id);
            if (!byShape.has(sid)) byShape.set(sid, []);
            byShape.get(sid).push([Math.round(Number(r.lat) * 1e5) / 1e5, Math.round(Number(r.lon) * 1e5) / 1e5]);
        }
        for (const [sid, pts] of byShape) {
            shapeInserts.push(`INSERT OR REPLACE INTO shape_geoms (shape_id, coords) VALUES (${sqlQuote(sid)}, ${sqlQuote(JSON.stringify(pts))});`);
        }
        if (REMOTE) sleepSync(400);
    }
    console.log(`  Filas preparadas para shape_geoms: ${shapeInserts.length}`);
    writeAndApplyChunks('stage1_shapes', shapeInserts);

    // 4. Construir canonical_trip_stops en lotes de 40 trip_ids canónicos
    const tripIds = [...new Set(canonicalTrips.map(r => String(r.trip_id)).filter(Boolean))];
    const tripStopInserts = [];
    for (let i = 0; i < tripIds.length; i += 40) {
        const batch = tripIds.slice(i, i + 40);
        const inList = batch.map(sqlQuote).join(',');
        const rows = runD1Json(`
            SELECT st.trip_id, st.stop_id, st.stop_sequence, s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon
            FROM stop_times st
            JOIN stops s ON s.stop_id = st.stop_id
            WHERE st.trip_id IN (${inList})
            ORDER BY st.trip_id, st.stop_sequence;
        `);
        const byTrip = new Map();
        for (const r of rows) {
            const tid = String(r.trip_id);
            if (!byTrip.has(tid)) byTrip.set(tid, []);
            byTrip.get(tid).push([
                String(r.stop_id),
                Number(r.stop_sequence),
                String(r.stop_name || 'Parada'),
                Math.round(Number(r.lat) * 1e6) / 1e6,
                Math.round(Number(r.lon) * 1e6) / 1e6,
            ]);
        }
        for (const [tid, list] of byTrip) {
            tripStopInserts.push(`INSERT OR REPLACE INTO canonical_trip_stops (trip_id, stops_json) VALUES (${sqlQuote(tid)}, ${sqlQuote(JSON.stringify(list))});`);
        }
        if (REMOTE) sleepSync(400);
    }
    console.log(`  Filas preparadas para canonical_trip_stops: ${tripStopInserts.length}`);
    writeAndApplyChunks('stage1_trip_stops', tripStopInserts);
    console.log('Etapa 1 completada.');
}

function runStage2() {
    console.log(`\n=== Etapa 2 (${MODE_FLAG}): canonical_stop_times (WITHOUT ROWID, 1 trip por shape) ===`);
    const ddl = [
        'CREATE TABLE IF NOT EXISTS canonical_stop_times (stop_id TEXT NOT NULL, trip_id TEXT NOT NULL, stop_sequence INTEGER NOT NULL, PRIMARY KEY (stop_id, trip_id, stop_sequence)) WITHOUT ROWID;',
    ];
    writeAndApplyChunks('stage2_ddl', ddl);

    const canonicalTrips = runD1Json('SELECT MIN(trip_id) AS trip_id FROM trips WHERE shape_id IS NOT NULL GROUP BY shape_id;');
    const tripIds = [...new Set(canonicalTrips.map(r => String(r.trip_id)).filter(Boolean))];
    console.log(`  Trips canónicos a indexar en canonical_stop_times: ${tripIds.length}`);

    const valueTuples = [];
    for (let i = 0; i < tripIds.length; i += 40) {
        const batch = tripIds.slice(i, i + 40);
        const inList = batch.map(sqlQuote).join(',');
        const rows = runD1Json(`SELECT stop_id, trip_id, stop_sequence FROM stop_times WHERE trip_id IN (${inList});`);
        for (const r of rows) {
            valueTuples.push(`(${sqlQuote(r.stop_id)},${sqlQuote(r.trip_id)},${Number(r.stop_sequence)})`);
        }
        if (REMOTE) sleepSync(300);
    }
    console.log(`  Filas totales en canonical_stop_times: ${valueTuples.length} (sin índice secundario: 1 escritura/fila)`);

    const inserts = [];
    for (let i = 0; i < valueTuples.length; i += 400) {
        inserts.push(`INSERT OR IGNORE INTO canonical_stop_times (stop_id, trip_id, stop_sequence) VALUES\n${valueTuples.slice(i, i + 400).join(',\n')};`);
    }
    writeAndApplyChunks('stage2_stop_times', inserts, 700_000);
    console.log('Etapa 2 completada.');
}

if (stageArg === '1') runStage1();
else if (stageArg === '2') runStage2();
else if (stageArg === 'all') {
    runStage1();
    runStage2();
} else {
    console.error('Usá --stage=1, --stage=2 o --stage=all');
    process.exit(1);
}
