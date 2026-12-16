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
 *   --stage=1b (~2 k writes, ~28 k reads):
 *     - `route_catalog` (WITHOUT ROWID, 1 fila por shape_id -> 13.7x menos lecturas en arranque frío)
 *
 *   --stage=2a (~75 k writes, ~2 k reads; crea tabla staging con la 1ª mitad):
 *   --stage=2b (~75 k writes, ~2 k reads; al día UTC siguiente completa la 2ª mitad y renombra atómicamente):
 *     - `canonical_stop_times` (WITHOUT ROWID PRIMARY KEY (stop_id, trip_id, stop_sequence):
 *       1 solo trip canónico por shape_id en vez de 5–8 copias por service_id -> 5x–15x menos lecturas)
 *
 * Uso (desde worker/):
 *   node scripts/optimize-d1.mjs --stage=1 --local     # prueba en D1 local
 *   node scripts/optimize-d1.mjs --stage=1 --remote    # aplica etapa 1 en D1 producción
 *   node scripts/optimize-d1.mjs --stage=2a --remote   # 1ª mitad en staging (hoy)
 *   node scripts/optimize-d1.mjs --stage=2b --remote   # 2ª mitad + rename atómico (mañana)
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

function runStage1b() {
    console.log(`\n=== Etapa 1b (${MODE_FLAG}): route_catalog (WITHOUT ROWID, 1 fila por shape_id) ===`);
    const ddl = [
        'DROP TABLE IF EXISTS route_catalog;',
        'CREATE TABLE route_catalog (shape_id TEXT PRIMARY KEY, route_id TEXT, route_short_name TEXT, trip_id TEXT, trip_headsign TEXT, direction_id INTEGER) WITHOUT ROWID;',
    ];
    writeAndApplyChunks('stage1b_ddl', ddl);

    const rows = runD1Json(`
        SELECT t.shape_id, CAST(r.route_id AS TEXT) AS route_id, r.route_short_name,
               MIN(t.trip_id) AS trip_id, t.trip_headsign, t.direction_id
        FROM routes r
        JOIN trips t ON t.route_id = CAST(r.route_id AS TEXT)
        WHERE t.shape_id IS NOT NULL
        GROUP BY t.shape_id;
    `);
    console.log(`  Filas a escribir en route_catalog: ${rows.length}`);
    const tuples = rows.map(r =>
        `(${sqlQuote(r.shape_id)},${sqlQuote(r.route_id)},${sqlQuote(r.route_short_name)},${sqlQuote(r.trip_id)},${sqlQuote(r.trip_headsign)},${r.direction_id === null || r.direction_id === undefined ? 'NULL' : Number(r.direction_id)})`
    );
    const inserts = [];
    for (let i = 0; i < tuples.length; i += 200) {
        inserts.push(`INSERT OR REPLACE INTO route_catalog (shape_id, route_id, route_short_name, trip_id, trip_headsign, direction_id) VALUES\n${tuples.slice(i, i + 200).join(',\n')};`);
    }
    writeAndApplyChunks('stage1b_catalog', inserts, 700_000);
    console.log('Etapa 1b completada.');
}

function loadCanonicalStopTuples(part = 'all') {
    const tripIds = runD1Json('SELECT trip_id FROM canonical_trip_stops ORDER BY trip_id;')
        .map(r => String(r.trip_id))
        .filter(Boolean);
    const half = Math.ceil(tripIds.length / 2);
    const selected = part === '2a' ? tripIds.slice(0, half)
        : part === '2b' ? tripIds.slice(half)
        : tripIds;
    console.log(`  Trips canónicos seleccionados (${part}): ${selected.length} / ${tripIds.length}`);

    const valueTuples = [];
    for (let i = 0; i < selected.length; i += 40) {
        const batch = selected.slice(i, i + 40);
        const inList = batch.map(sqlQuote).join(',');
        const rows = runD1Json(`SELECT trip_id, stops_json FROM canonical_trip_stops WHERE trip_id IN (${inList});`);
        for (const r of rows) {
            const tid = String(r.trip_id);
            const stops = JSON.parse(r.stops_json || '[]');
            for (const s of stops) {
                valueTuples.push(`(${sqlQuote(s[0])},${sqlQuote(tid)},${Number(s[1])})`);
            }
        }
        if (REMOTE) sleepSync(250);
    }
    return valueTuples;
}

function runStage2(part = 'all') {
    const targetTable = part === 'all' ? 'canonical_stop_times' : 'canonical_stop_times_staging';
    console.log(`\n=== Etapa ${part === 'all' ? '2' : part} (${MODE_FLAG}): ${targetTable} (WITHOUT ROWID, 1 trip por shape) ===`);
    if (part === 'all' || part === '2a') {
        const ddl = [
            `DROP TABLE IF EXISTS ${targetTable};`,
            `CREATE TABLE ${targetTable} (stop_id TEXT NOT NULL, trip_id TEXT NOT NULL, stop_sequence INTEGER NOT NULL, PRIMARY KEY (stop_id, trip_id, stop_sequence)) WITHOUT ROWID;`,
        ];
        writeAndApplyChunks(`stage${part}_ddl`, ddl);
    }

    const valueTuples = loadCanonicalStopTuples(part);
    console.log(`  Filas a escribir en ${targetTable}: ${valueTuples.length} (sin índice secundario: 1 escritura/fila)`);

    const inserts = [];
    for (let i = 0; i < valueTuples.length; i += 400) {
        inserts.push(`INSERT OR IGNORE INTO ${targetTable} (stop_id, trip_id, stop_sequence) VALUES\n${valueTuples.slice(i, i + 400).join(',\n')};`);
    }
    writeAndApplyChunks(`stage${part}_stop_times`, inserts, 700_000);

    if (part === '2b') {
        const swap = [
            'DROP TABLE IF EXISTS canonical_stop_times;',
            'ALTER TABLE canonical_stop_times_staging RENAME TO canonical_stop_times;',
        ];
        writeAndApplyChunks('stage2b_swap', swap);
        console.log('  Swap atómico completado: canonical_stop_times ya está activa.');
    }
    console.log(`Etapa ${part === 'all' ? '2' : part} completada.`);
}

if (stageArg === '1') runStage1();
else if (stageArg === '1b') runStage1b();
else if (stageArg === '2') runStage2('all');
else if (stageArg === '2a') runStage2('2a');
else if (stageArg === '2b') runStage2('2b');
else if (stageArg === 'all') {
    runStage1();
    runStage1b();
    runStage2('all');
} else {
    console.error('Usá --stage=1, --stage=1b, --stage=2a, --stage=2b, --stage=2 o --stage=all');
    process.exit(1);
}
