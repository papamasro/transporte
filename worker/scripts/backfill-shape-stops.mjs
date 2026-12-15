#!/usr/bin/env node
/**
 * Completa en D1 (`transporte-feed`) las paradas faltantes al principio o final de los recorridos
 * cuando el GTFS del GCBA tiene el `shape` completo (ej. Boulogne para 130A/130B, Florida para
 * 133A/133C, Zona Norte para 60/15, etc.) pero `stop_times` corta antes de las cabeceras.
 *
 * Todas las paradas sintéticas llevan prefijo `vstop_` (100 % idempotente y reversible):
 *   DELETE FROM stop_times WHERE stop_id LIKE 'vstop_%';
 *   DELETE FROM stops WHERE stop_id LIKE 'vstop_%';
 *
 * Uso (desde worker/):
 *   node scripts/backfill-shape-stops.mjs --dry-run
 *   node scripts/backfill-shape-stops.mjs --apply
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

const MIN_GAP_METERS = 200;
const SAMPLE_STEP_METERS = 400;
const MIN_CLEARANCE_BEFORE_REAL_STOP = 220;
const MAX_ALIGN_DISTANCE_METERS = 350;
const GRID_CELL_SCALE = 2000; // ~50 m celda para deduplicar paradas virtuales compartidas entre ramales
const NEARBY_NAME_MAX_METERS = 120;

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const APPLY_EXISTING = args.has('--apply-existing');
const OUT_DIR = path.join(os.tmpdir(), 'radaramba-d1-backfill');

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function haversineMeters(a, b) {
    const rad = v => (v * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const lat1 = rad(a.lat);
    const lat2 = rad(b.lat);
    const h = Math.min(1, Math.max(0,
        Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
    ));
    return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function fixMojibake(value) {
    if (typeof value !== 'string' || !/[ÃÂ]/.test(value)) return value;
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
        const code = value.codePointAt(i);
        if (code > 255) return value;
        bytes[i] = code;
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return value;
    }
}

function cleanHeadsign(raw) {
    let text = fixMojibake(String(raw || '')).replace(/\s+/g, ' ').trim();
    text = text.replace(/^(?:ramal\s+)?[a-z0-9]{1,3}\s*[-–:]\s+/i, '').trim();
    text = text.replace(/^(?:hacia|hasta|a)\s+/i, '').trim();
    return text;
}

function runD1Json(sql, attempt = 1) {
    const res = spawnSync(
        process.execPath,
        [WRANGLER_BIN, 'd1', 'execute', DB_NAME, '--remote', '--json', '--command', sql],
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
        [WRANGLER_BIN, 'd1', 'execute', DB_NAME, '--remote', '--file', filePath],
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

function sqlQuote(str) {
    return `'${String(str).replace(/'/g, "''")}'`;
}

// Índice espacial simple para reutilizar nombres reales de paradas existentes cercanas (<= 120 m)
function buildStopNameIndex(stops) {
    const scale = 500; // ~220 m
    const grid = new Map();
    for (const s of stops) {
        if (!s.stop_name || String(s.stop_id).startsWith('vstop_')) continue;
        const cx = Math.floor(s.lat * scale);
        const cy = Math.floor(s.lon * scale);
        const key = `${cx}:${cy}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(s);
    }
    return (lat, lon) => {
        const cx = Math.floor(lat * scale);
        const cy = Math.floor(lon * scale);
        let best = null;
        let bestDist = NEARBY_NAME_MAX_METERS;
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const bucket = grid.get(`${cx + dx}:${cy + dy}`);
                if (!bucket) continue;
                for (const s of bucket) {
                    const d = haversineMeters({ lat, lon }, s);
                    if (d < bestDist) {
                        bestDist = d;
                        best = s;
                    }
                }
            }
        }
        return best ? fixMojibake(best.stop_name).trim() : null;
    };
}

function findStopIndexOnShape(shape, stop, fromIdx, toIdx, preferLast = false) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = fromIdx; i <= toIdx; i += 1) {
        const d = haversineMeters(shape[i], stop);
        if (d < bestDist || (preferLast && d <= 80 && d <= bestDist + 25)) {
            bestDist = d;
            bestIdx = i;
        }
    }
    return { idx: bestIdx, dist: bestDist };
}

function segmentPathDistance(shape, startIdx, endIdx) {
    let total = 0;
    for (let i = startIdx + 1; i <= endIdx; i += 1) {
        total += haversineMeters(shape[i - 1], shape[i]);
    }
    return total;
}

function sampleSegmentPoints(shape, startIdx, endIdx, mode) {
    // mode === 'leading': incluir shape[startIdx], luego cada SAMPLE_STEP_METERS hasta MIN_CLEARANCE antes de endIdx
    // mode === 'trailing': empezar MIN_CLEARANCE después de startIdx, cada SAMPLE_STEP_METERS, e incluir shape[endIdx]
    const totalDist = segmentPathDistance(shape, startIdx, endIdx);
    if (totalDist < MIN_GAP_METERS) return [];

    const points = [];
    if (mode === 'leading') {
        points.push({ ...shape[startIdx], isTerminal: true });
        let acc = 0;
        let sinceLast = 0;
        for (let i = startIdx + 1; i < endIdx; i += 1) {
            const step = haversineMeters(shape[i - 1], shape[i]);
            acc += step;
            sinceLast += step;
            const remaining = totalDist - acc;
            if (sinceLast >= SAMPLE_STEP_METERS && remaining >= MIN_CLEARANCE_BEFORE_REAL_STOP) {
                points.push({ ...shape[i], isTerminal: false });
                sinceLast = 0;
            }
        }
    } else {
        let acc = 0;
        let sinceLast = 0;
        for (let i = startIdx + 1; i < endIdx; i += 1) {
            const step = haversineMeters(shape[i - 1], shape[i]);
            acc += step;
            sinceLast += step;
            const remaining = totalDist - acc;
            if (acc >= MIN_CLEARANCE_BEFORE_REAL_STOP
                && (points.length === 0 || sinceLast >= SAMPLE_STEP_METERS)
                && remaining >= MIN_CLEARANCE_BEFORE_REAL_STOP) {
                points.push({ ...shape[i], isTerminal: false });
                sinceLast = 0;
            }
        }
        const lastSampled = points[points.length - 1];
        const endPt = shape[endIdx];
        if (!lastSampled || haversineMeters(lastSampled, endPt) >= 150) {
            points.push({ ...endPt, isTerminal: true });
        }
    }
    return points;
}

async function applyExistingSqlFiles() {
    if (!fs.existsSync(OUT_DIR)) throw new Error(`No existe ${OUT_DIR}. Corré primero --dry-run.`);
    const files = fs.readdirSync(OUT_DIR).filter(f => f.endsWith('.sql')).sort().map(f => path.join(OUT_DIR, f));
    if (!files.length) throw new Error(`No hay archivos .sql en ${OUT_DIR}.`);

    const existingVstops = runD1Json("SELECT COUNT(*) AS n FROM stops WHERE stop_id LIKE 'vstop_%';");
    const vstopCount = Number(existingVstops[0]?.n || 0);
    if (vstopCount > 0) {
        console.log(`Limpiando ${vstopCount} paradas vstop_* anteriores antes de aplicar...`);
        runD1Json("DELETE FROM stop_times WHERE stop_id LIKE 'vstop_%';");
        sleepSync(2000);
        runD1Json("DELETE FROM stops WHERE stop_id LIKE 'vstop_%';");
        sleepSync(2000);
    }

    console.log(`Aplicando ${files.length} archivos SQL en D1 remoto...`);
    for (let i = 0; i < files.length; i += 1) {
        const f = files[i];
        runD1File(f);
        console.log(`  [${i + 1}/${files.length}] OK ${path.basename(f)}`);
        if (i + 1 < files.length) sleepSync(1500);
    }
    console.log('Backfill completado con éxito en D1 remoto.');
}

async function main() {
    if (APPLY_EXISTING) {
        await applyExistingSqlFiles();
        return;
    }
    console.log(`Modo: ${APPLY ? 'APPLY (escribirá en D1 remoto)' : 'DRY-RUN (solo lectura + generación SQL)'}`);

    console.log('1/5 Verificando paradas sintéticas previas y cargando catálogo de paradas reales...');
    const existingVstops = runD1Json("SELECT COUNT(*) AS n FROM stops WHERE stop_id LIKE 'vstop_%';");
    const vstopCount = Number(existingVstops[0]?.n || 0);
    console.log(`   Paradas vstop_* existentes en D1: ${vstopCount}`);

    const realStops = runD1Json("SELECT stop_id, stop_name, stop_lat AS lat, stop_lon AS lon FROM stops WHERE stop_id NOT LIKE 'vstop_%';");
    console.log(`   Paradas reales cargadas: ${realStops.length}`);
    const findNearbyStopName = buildStopNameIndex(realStops);

    console.log('2/5 Auditando extremos de todos los shapes contra stop_times reales...');
    const gapShapes = runD1Json(
        "WITH rep AS (SELECT shape_id, MIN(trip_id) AS trip_id, route_id, trip_headsign FROM trips GROUP BY shape_id), " +
        "sh_bounds AS (SELECT shape_id, MIN(shape_pt_sequence) AS smin, MAX(shape_pt_sequence) AS smax FROM shapes GROUP BY shape_id), " +
        "st_bounds AS (SELECT st.trip_id, MIN(st.stop_sequence) AS tmin, MAX(st.stop_sequence) AS tmax FROM stop_times st JOIN rep ON rep.trip_id = st.trip_id WHERE st.stop_id NOT LIKE 'vstop_%' GROUP BY st.trip_id) " +
        "SELECT rep.shape_id, rep.trip_id, r.route_short_name, rep.trip_headsign, sb.tmin, sb.tmax, " +
        "sh1.shape_pt_lat AS sh_lat1, sh1.shape_pt_lon AS sh_lon1, s1.stop_lat AS st_lat1, s1.stop_lon AS st_lon1, " +
        "sh2.shape_pt_lat AS sh_lat2, sh2.shape_pt_lon AS sh_lon2, s2.stop_lat AS st_lat2, s2.stop_lon AS st_lon2 " +
        "FROM rep JOIN routes r ON r.route_id = rep.route_id " +
        "JOIN sh_bounds shb ON shb.shape_id = rep.shape_id " +
        "JOIN st_bounds sb ON sb.trip_id = rep.trip_id " +
        "JOIN shapes sh1 ON sh1.shape_id = rep.shape_id AND sh1.shape_pt_sequence = shb.smin " +
        "JOIN shapes sh2 ON sh2.shape_id = rep.shape_id AND sh2.shape_pt_sequence = shb.smax " +
        "JOIN stop_times st1 ON st1.trip_id = rep.trip_id AND st1.stop_sequence = sb.tmin " +
        "JOIN stops s1 ON s1.stop_id = st1.stop_id " +
        "JOIN stop_times st2 ON st2.trip_id = rep.trip_id AND st2.stop_sequence = sb.tmax " +
        "JOIN stops s2 ON s2.stop_id = st2.stop_id " +
        "WHERE ((sh1.shape_pt_lat - s1.stop_lat)*(sh1.shape_pt_lat - s1.stop_lat) + (sh1.shape_pt_lon - s1.stop_lon)*(sh1.shape_pt_lon - s1.stop_lon)) > 0.0000032 " +
        "OR ((sh2.shape_pt_lat - s2.stop_lat)*(sh2.shape_pt_lat - s2.stop_lat) + (sh2.shape_pt_lon - s2.stop_lon)*(sh2.shape_pt_lon - s2.stop_lon)) > 0.0000032;"
    );

    const candidates = gapShapes.filter(row => {
        const startGap = haversineMeters({ lat: row.sh_lat1, lon: row.sh_lon1 }, { lat: row.st_lat1, lon: row.st_lon1 });
        const endGap = haversineMeters({ lat: row.sh_lat2, lon: row.sh_lon2 }, { lat: row.st_lat2, lon: row.st_lon2 });
        row.startGap = Math.round(startGap);
        row.endGap = Math.round(endGap);
        return startGap >= MIN_GAP_METERS || endGap >= MIN_GAP_METERS;
    });
    console.log(`   Shapes con hueco >= ${MIN_GAP_METERS} m: ${candidates.length}`);

    console.log('3/5 Cargando trips por shape_id...');
    const allTrips = runD1Json('SELECT trip_id, shape_id FROM trips;');
    const tripsByShape = new Map();
    for (const t of allTrips) {
        const sid = String(t.shape_id);
        if (!tripsByShape.has(sid)) tripsByShape.set(sid, []);
        tripsByShape.get(sid).push(String(t.trip_id));
    }

    console.log('4/5 Descargando geometría de shapes afectados en lotes...');
    const shapePointsById = new Map();
    const BATCH_SIZE = 45;
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const inList = batch.map(c => sqlQuote(c.shape_id)).join(',');
        const rows = runD1Json(
            `SELECT shape_id, shape_pt_lat AS lat, shape_pt_lon AS lon FROM shapes WHERE shape_id IN (${inList}) ORDER BY shape_id, shape_pt_sequence;`
        );
        for (const pt of rows) {
            const sid = String(pt.shape_id);
            if (!shapePointsById.has(sid)) shapePointsById.set(sid, []);
            shapePointsById.get(sid).push({ lat: Number(pt.lat), lon: Number(pt.lon) });
        }
        process.stdout.write(`   Lote ${Math.min(i + BATCH_SIZE, candidates.length)}/${candidates.length}\r`);
        sleepSync(1200);
    }
    console.log('');

    console.log('5/5 Calculando paradas virtuales y sentencias SQL...');
    const vstopsById = new Map();
    const stopTimeRows = [];
    let patchedShapes = 0;
    let reusedRealNames = 0;
    let skippedMisaligned = 0;
    const spotlight = [];

    const getOrCreateVstop = (pt, routeShort, headsign, isLeading) => {
        const cLat = Math.round(pt.lat * GRID_CELL_SCALE);
        const cLon = Math.round(pt.lon * GRID_CELL_SCALE);
        const id = `vstop_${Math.abs(cLat)}_${Math.abs(cLon)}`;
        if (vstopsById.has(id)) return id;

        const nearbyName = findNearbyStopName(pt.lat, pt.lon);
        let name = nearbyName;
        if (nearbyName) {
            reusedRealNames += 1;
        } else {
            const cleanDest = cleanHeadsign(headsign);
            const baseLine = fixMojibake(String(routeShort || '')).trim();
            if (pt.isTerminal && !isLeading && cleanDest) {
                name = `Cabecera ${cleanDest}`;
            } else if (pt.isTerminal && isLeading) {
                name = `Cabecera Línea ${baseLine}`;
            } else {
                name = `Parada Línea ${baseLine}`;
            }
        }
        vstopsById.set(id, {
            stop_id: id,
            stop_name: name,
            lat: Math.round(pt.lat * 1e6) / 1e6,
            lon: Math.round(pt.lon * 1e6) / 1e6,
        });
        return id;
    };

    for (const c of candidates) {
        const sid = String(c.shape_id);
        const shape = shapePointsById.get(sid);
        if (!shape || shape.length < 3) continue;

        const firstStop = { lat: Number(c.st_lat1), lon: Number(c.st_lon1) };
        const lastStop = { lat: Number(c.st_lat2), lon: Number(c.st_lon2) };

        const firstLimit = Math.max(1, Math.floor(shape.length * 0.85));
        const firstMatch = findStopIndexOnShape(shape, firstStop, 0, firstLimit, false);
        if (firstMatch.idx < 0 || firstMatch.dist > MAX_ALIGN_DISTANCE_METERS) {
            skippedMisaligned += 1;
            continue;
        }
        const lastMatch = findStopIndexOnShape(shape, lastStop, firstMatch.idx, shape.length - 1, true);
        if (lastMatch.idx < 0 || lastMatch.dist > MAX_ALIGN_DISTANCE_METERS) {
            skippedMisaligned += 1;
            continue;
        }

        const leadingPts = c.startGap >= MIN_GAP_METERS && firstMatch.idx > 0
            ? sampleSegmentPoints(shape, 0, firstMatch.idx, 'leading')
            : [];
        const trailingPts = c.endGap >= MIN_GAP_METERS && lastMatch.idx < shape.length - 1
            ? sampleSegmentPoints(shape, lastMatch.idx, shape.length - 1, 'trailing')
            : [];

        if (!leadingPts.length && !trailingPts.length) continue;
        patchedShapes += 1;

        const leadingIds = leadingPts.map(pt => getOrCreateVstop(pt, c.route_short_name, c.trip_headsign, true));
        const trailingIds = trailingPts.map(pt => getOrCreateVstop(pt, c.route_short_name, c.trip_headsign, false));

        const shapeTrips = tripsByShape.get(sid) || [String(c.trip_id)];
        const minSeq = Number(c.tmin);
        const maxSeq = Number(c.tmax);

        for (const tripId of shapeTrips) {
            leadingIds.forEach((stopId, idx) => {
                const seq = minSeq - (leadingIds.length - idx);
                stopTimeRows.push({ trip_id: tripId, stop_id: stopId, stop_sequence: seq });
            });
            trailingIds.forEach((stopId, idx) => {
                const seq = maxSeq + 1 + idx;
                stopTimeRows.push({ trip_id: tripId, stop_id: stopId, stop_sequence: seq });
            });
        }

        if (/^(130|133|60Q|60V|60W|15D)/.test(c.route_short_name)) {
            spotlight.push({
                route: c.route_short_name,
                headsign: fixMojibake(c.trip_headsign),
                startGap: c.startGap,
                endGap: c.endGap,
                addedLead: leadingIds.map(id => `${vstopsById.get(id).stop_name} (${vstopsById.get(id).lat},${vstopsById.get(id).lon})`),
                addedTrailCount: trailingIds.length,
                addedTrailSample: trailingIds.slice(-2).map(id => `${vstopsById.get(id).stop_name} (${vstopsById.get(id).lat},${vstopsById.get(id).lon})`),
            });
        }
    }

    console.log('\n=== RESUMEN DRY-RUN ===');
    console.log(`Shapes completados:      ${patchedShapes} (omitidos por desalineación: ${skippedMisaligned})`);
    console.log(`Nuevas paradas vstop_*:  ${vstopsById.size} (con nombre de calle real cercano: ${reusedRealNames})`);
    console.log(`Nuevas filas stop_times: ${stopTimeRows.length}`);
    console.log('\n=== MUESTRA 130 / 133 / 60 / 15 ===');
    for (const s of spotlight) {
        console.log(`  ${s.route} (${s.headsign}) | startGap=${s.startGap}m endGap=${s.endGap}m`);
        if (s.addedLead.length) console.log(`    +lead (${s.addedLead.length}): ${s.addedLead.slice(0, 3).join(' | ')}`);
        if (s.addedTrailCount) console.log(`    +trail (${s.addedTrailCount}): ${s.addedTrailSample.join(' | ')}`);
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const f of fs.readdirSync(OUT_DIR)) {
        if (f.endsWith('.sql')) fs.unlinkSync(path.join(OUT_DIR, f));
    }

    // Escribir lotes SQL (multi-row INSERT de 100 filas por statement, 40 statements por archivo = 4000 filas/archivo)
    const files = [];
    const writeChunkedInserts = (prefix, rows, tableHeader, formatRow, rowsPerStmt = 100, stmtsPerFile = 40) => {
        let stmts = [];
        let fileIdx = 1;
        const flushFile = () => {
            if (!stmts.length) return;
            const filePath = path.join(OUT_DIR, `${prefix}_${String(fileIdx).padStart(3, '0')}.sql`);
            fs.writeFileSync(filePath, stmts.join('\n') + '\n', 'utf8');
            files.push(filePath);
            fileIdx += 1;
            stmts = [];
        };
        for (let i = 0; i < rows.length; i += rowsPerStmt) {
            const slice = rows.slice(i, i + rowsPerStmt);
            stmts.push(`${tableHeader} VALUES ${slice.map(formatRow).join(',')};`);
            if (stmts.length >= stmtsPerFile) flushFile();
        }
        flushFile();
    };

    const vstopList = [...vstopsById.values()];
    writeChunkedInserts(
        '01_stops',
        vstopList,
        'INSERT OR IGNORE INTO stops (stop_id, stop_code, stop_name, stop_lat, stop_lon)',
        s => `(${sqlQuote(s.stop_id)}, '', ${sqlQuote(s.stop_name)}, ${s.lat}, ${s.lon})`,
        100,
        40
    );
    writeChunkedInserts(
        '02_stop_times',
        stopTimeRows,
        'INSERT OR IGNORE INTO stop_times (trip_id, arrival_time, departure_time, stop_id, stop_sequence)',
        r => `(${sqlQuote(r.trip_id)}, '', '', ${sqlQuote(r.stop_id)}, ${r.stop_sequence})`,
        150,
        40
    );

    console.log(`\nArchivos SQL generados en ${OUT_DIR}: ${files.length}`);

    if (!APPLY) {
        console.log('Dry-run finalizado. Ejecutá con --apply-existing para aplicar los SQL generados en D1 remoto.');
        return;
    }

    await applyExistingSqlFiles();
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
