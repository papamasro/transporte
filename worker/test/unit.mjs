// Tests unitarios sin wrangler: importa index.js en Node con fetch/KV simulados.
// Uso: node test/unit.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, condition, detail = '') => {
    if (!condition) failures += 1;
    console.log(`${condition ? 'OK  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

let moduleCounter = 0;
const freshWorker = async () => (await import(`../index.js?unit=${moduleCounter++}`)).default;
const ctx = { waitUntil() {} };
const ORIGIN = 'https://papamasro.github.io';
const baseEnv = { GCBA_CLIENT_ID: 'test-id', GCBA_CLIENT_SECRET: 'test-secret', ALLOWED_ORIGINS: `${ORIGIN},http://localhost:*` };
const call = (worker, path, init = {}, env = baseEnv) => worker.fetch(new Request(`https://w.test${path}`, {
    ...init,
    headers: { Origin: ORIGIN, ...(init.headers || {}) },
}), env, ctx);

{
    const worker = await freshWorker();
    const response = await call(worker, '/');
    const health = await response.json();
    check('GET / devuelve health del Worker', response.status === 200
        && health.status === 'ok' && health.service === 'transporte-be'
        && response.headers.get('cache-control') === 'no-store');
    const head = await call(worker, '/', { method: 'HEAD' });
    check('HEAD / devuelve health sin body', head.status === 200 && await head.text() === '');
}

// ─── Encoder protobuf mínimo para armar feeds de prueba ─────────────────────
const varint = value => {
    const out = [];
    let rest = BigInt(value);
    do {
        let byte = Number(rest & 0x7fn);
        rest >>= 7n;
        if (rest > 0n) byte |= 0x80;
        out.push(byte);
    } while (rest > 0n);
    return out;
};
const tag = (field, wire) => varint(field * 8 + wire);
const fieldVarint = (field, value) => [...tag(field, 0), ...varint(value)];
const fieldBytes = (field, bytes) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const fieldString = (field, text) => fieldBytes(field, [...new TextEncoder().encode(text)]);
const translated = translations => translations.flatMap(([text, language]) => fieldBytes(1, [
    ...fieldString(1, text), ...(language ? fieldString(2, language) : []),
]));

const LONG_ES = 'Por obras de renovación integral en la estación, los trenes no se detienen en Medrano. '
    + 'Se recomienda utilizar las estaciones Ángel Gallardo o Carlos Gardel. Disculpe las molestias ocasionadas.';
const LONG_EN = 'Due to renovation works, trains do not stop at Medrano station. Please use nearby stations instead of this one.';
const feedBytes = Uint8Array.from([
    ...fieldBytes(1, [...fieldString(1, '2.0'), ...fieldVarint(2, 0), ...fieldVarint(3, 1793750000)]),
    ...fieldBytes(2, [
        ...fieldString(1, 'Alert_LineaB'),
        ...fieldBytes(5, [
            ...fieldBytes(1, [...fieldVarint(1, 1793700000), ...fieldVarint(2, 1796300000)]),
            ...fieldBytes(5, [...fieldString(2, 'LineaB')]),
            ...fieldBytes(5, [...fieldString(2, 'LineaB'), ...fieldString(5, 'BMED'), ...fieldVarint(6, 1)]),
            ...fieldVarint(6, 10),
            ...fieldVarint(7, 1),
            ...fieldBytes(10, translated([['Medrano cerrada', 'en'], ['Estación Medrano cerrada', 'es']])),
            ...fieldBytes(11, translated([[LONG_EN, 'en'], [LONG_ES, 'es']])),
        ]),
    ]),
    ...fieldBytes(2, [
        ...fieldString(1, 'Alert_152'),
        ...fieldBytes(5, [
            ...fieldBytes(5, [...fieldString(1, '20'), ...fieldString(2, '835')]),
            ...fieldVarint(7, 4),
            ...fieldBytes(10, translated([['Desvío línea 152 por obras en Av. Mitre', null]])),
        ]),
    ]),
]);
// Lo que hace el upstream del GCBA: decodificar como UTF-8 con reemplazo y volver a codificar.
const corruptedBytes = new TextEncoder().encode(new TextDecoder().decode(feedBytes));

function mockGcbaFetch(bodyByPath, counter) {
    return async url => {
        const { pathname } = new URL(url);
        counter[pathname] = (counter[pathname] || 0) + 1;
        const body = bodyByPath[pathname];
        if (body === undefined) return new Response('no', { status: 404 });
        if (body instanceof Error) throw body;
        return new Response(body, { headers: { 'Content-Type': 'application/octet-stream; charset=UTF-8' } });
    };
}

// ─── Alertas ─────────────────────────────────────────────────────────────────
{
    const worker = await freshWorker();
    const hits = {};
    globalThis.fetch = mockGcbaFetch({ '/subtes/serviceAlerts': feedBytes, '/colectivos/serviceAlerts': corruptedBytes }, hits);

    const clean = await (await call(worker, '/subtes/serviceAlertsJson')).json();
    const [lineaB, linea152] = clean.alerts;
    check('alertas protobuf sano: 2 alertas, sin corrupción', clean.alerts.length === 2 && clean.corrupted_input === false);
    check('alertas: header_text/description_text en español', lineaB.header_text === 'Estación Medrano cerrada' && lineaB.description_text === LONG_ES);
    check('alertas: cause/effect', lineaB.cause === 'CONSTRUCTION' && lineaB.effect === 'NO_SERVICE' && linea152.effect === 'DETOUR');
    check('alertas: informed_entity', JSON.stringify(lineaB.informed_entity) === JSON.stringify([{ route_id: 'LineaB' }, { route_id: 'LineaB', stop_id: 'BMED', direction_id: 1 }])
        && linea152.informed_entity[0].agency_id === '20' && linea152.informed_entity[0].route_id === '835');
    check('alertas: active_period exacto', lineaB.active_period[0].start === 1793700000 && lineaB.active_period[0].end === 1796300000);
    check('alertas: header timestamp', clean.header.timestamp === 1793750000 && clean.header.gtfs_realtime_version === '2.0');
    check('alertas: traducción sin idioma', linea152.header_text === 'Desvío línea 152 por obras en Av. Mitre');

    check('feed corrupto de prueba tiene EF BF BD', corruptedBytes.length > feedBytes.length);
    const broken = await (await call(worker, '/colectivos/serviceAlertsJson')).json();
    check('alertas protobuf corrupto: mismos textos', broken.alerts.length === 2
        && broken.alerts[0].description_text === LONG_ES && broken.alerts[0].header_text === 'Estación Medrano cerrada'
        && broken.alerts[1].header_text === linea152.header_text, JSON.stringify(broken.alerts.map(a => a.description_text?.length)));
    check('alertas corrupto: marca corrupted_input y periodo incompleto', broken.corrupted_input === true
        && broken.alerts[0].active_period[0].incomplete === true && !('start' in broken.alerts[0].active_period[0]));
    check('alertas corrupto: entidades y enums intactos', JSON.stringify(broken.alerts[0].informed_entity) === JSON.stringify(lineaB.informed_entity) && broken.alerts[0].cause === 'CONSTRUCTION');

    const second = await call(worker, '/subtes/serviceAlertsJson');
    check('alertas JSON 2ª llamada HIT sin upstream', second.headers.get('x-worker-cache') === 'HIT' && hits['/subtes/serviceAlerts'] === 1);
    check('alertas JSON Cache-Control 60 s', /max-age=60\b/.test(second.headers.get('cache-control')));
    const raw = await call(worker, '/subtes/serviceAlerts');
    check('proxy crudo comparte la entrada del feed (HIT)', raw.headers.get('x-worker-cache') === 'HIT' && hits['/subtes/serviceAlerts'] === 1);

    const fixture = readFileSync(new URL('./fixtures/alerts.bin', import.meta.url));
    const fixtureWorker = await freshWorker();
    globalThis.fetch = mockGcbaFetch({ '/subtes/serviceAlerts': fixture }, {});
    const real = await (await call(fixtureWorker, '/subtes/serviceAlertsJson')).json();
    check('fixture real (subte): 3 alertas legibles', real.alerts.length === 3 && real.alerts.every(a => /obras de renovación integral\.$/.test(a.description_text)),
        real.alerts.map(a => a.informed_entity[0]?.route_id).join(','));

    const failingWorker = await freshWorker();
    globalThis.fetch = mockGcbaFetch({ '/subtes/serviceAlerts': new Error('red caída') }, {});
    const failed = await call(failingWorker, '/subtes/serviceAlertsJson');
    check('alertas upstream caído sin copia -> 502 no-store', failed.status === 502 && failed.headers.get('cache-control') === 'no-store');
    globalThis.fetch = mockGcbaFetch({ '/subtes/serviceAlerts': Uint8Array.from([0xff, 0x00, 0x13]) }, {});
    const garbage = await call(failingWorker, '/subtes/serviceAlertsJson');
    check('alertas basura -> 502', garbage.status === 502);
    check('alertas sin secrets -> 500', (await call(failingWorker, '/subtes/serviceAlertsJson', {}, { ALLOWED_ORIGINS: '*' })).status === 500);
}

// ─── Trenes por línea ────────────────────────────────────────────────────────
{
    const lines = { lines: { MITRE2: { name: 'Mitre', stationIds: ['TR-1', 'TR-2', 'TR-3', 'TR-4'] }, VACIA: { stationIds: ['TR-9'] } } };
    const stations = { stations: {
        'TR-1': { sofseStationId: 101, sofseRamalId: 5 },
        'TR-2': { sofseStationId: 102, sofseRamalId: 5 },
        'TR-3': { sofseStationId: 403 },
        'TR-4': { sofseStationId: null },
        'TR-9': { sofseStationId: null },
    } };
    const kv = { get: async key => ({ 'train-lines': JSON.stringify(lines), 'train-stations': JSON.stringify(stations) }[key] ?? null) };
    const env = { ...baseEnv, MY_REDIS: kv, TRENES_BASE_URL: 'http://sofse.test' };
    const hits = {};
    let failAll = false;
    globalThis.fetch = async url => {
        const parsed = new URL(url);
        const key = `${parsed.pathname}?${parsed.searchParams}`;
        hits[key] = (hits[key] || 0) + 1;
        if (failAll) return new Response('caído', { status: 500 });
        if (parsed.pathname.endsWith('/403')) return new Response('<h1>403</h1>', { status: 403, headers: { 'Content-Type': 'text/html' } });
        const payload = { timestamp: 1793750000, results: [{
            arribo: { segundos: 90, anden: { nombre: '2' }, extra: 'x'.repeat(500) },
            servicio: { numero: 'A1', hasta: { estacion: { nombre: 'Tigre' } }, ramal: { nombre: 'Retiro - Tigre', geo: [1, 2, 3] } },
        }] };
        return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
    };

    const worker = await freshWorker();
    const started = Date.now();
    const first = await call(worker, '/trenes/arribosLinea?linea=MITRE2', {}, env);
    const body = await first.json();
    check('arribosLinea 200 + MISS', first.status === 200 && first.headers.get('x-worker-cache') === 'MISS');
    check('arribosLinea solo estaciones con sofseStationId', Object.keys(body.stations).join(',') === 'TR-1,TR-2,TR-3' && body.partial === true);
    check('arribosLinea payload recortado con la misma estructura', body.stations['TR-1'].ok && body.stations['TR-1'].data.results[0].arribo.segundos === 90
        && body.stations['TR-1'].data.results[0].servicio.hasta.estacion.nombre === 'Tigre' && !('extra' in body.stations['TR-1'].data.results[0].arribo)
        && !('geo' in body.stations['TR-1'].data.results[0].servicio.ramal));
    check('arribosLinea 403: 1 reintento y estado 403', body.stations['TR-3'].ok === false && body.stations['TR-3'].status === 403
        && hits['/arribos/estacion/403?cantidad=6&paraApp=true'] === 2 && Date.now() - started >= 1400);
    check('arribosLinea usa ramal y query ordenada', hits['/arribos/estacion/101?cantidad=6&paraApp=true&ramal=5'] === 1);

    const second = await call(worker, '/trenes/arribosLinea?linea=MITRE2', {}, env);
    check('arribosLinea 2ª llamada HIT', second.headers.get('x-worker-cache') === 'HIT' && hits['/arribos/estacion/101?cantidad=6&paraApp=true&ramal=5'] === 1);
    const station = await call(worker, '/trenes/arribos/estacion/101?ramal=5&cantidad=6&paraApp=true', {}, env);
    check('arribos por estación comparte la caché de la línea', station.headers.get('x-worker-cache') === 'HIT');

    check('arribosLinea línea inexistente -> 404', (await call(worker, '/trenes/arribosLinea?linea=NOEXISTE', {}, env)).status === 404);
    check('arribosLinea sin linea -> 400', (await call(worker, '/trenes/arribosLinea', {}, env)).status === 400);
    check('arribosLinea linea inválida -> 400', (await call(worker, '/trenes/arribosLinea?linea=%3Cscript%3E', {}, env)).status === 400);
    const empty = await (await call(worker, '/trenes/arribosLinea?linea=VACIA', {}, env)).json();
    check('arribosLinea línea sin estaciones SOFSE -> 200 vacío', Object.keys(empty.stations).length === 0);
    check('arribosLinea sin MY_REDIS -> 500', (await call(worker, '/trenes/arribosLinea?linea=MITRE2', {}, baseEnv)).status === 500);

    // Breaker: muchas estaciones con 403 -> se dejan de pedir.
    const many = { lines: { ROCA: { stationIds: Array.from({ length: 8 }, (_, i) => `R-${i}`) } } };
    const manyStations = { stations: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`R-${i}`, { sofseStationId: 403 }])) };
    const breakerEnv = { ...env, MY_REDIS: { get: async key => ({ 'train-lines': JSON.stringify(many), 'train-stations': JSON.stringify(manyStations) }[key] ?? null) } };
    const breakerWorker = await freshWorker();
    Object.keys(hits).forEach(key => delete hits[key]);
    const blocked = await call(breakerWorker, '/trenes/arribosLinea?linea=ROCA', {}, breakerEnv);
    check('arribosLinea todo 403 -> error sin caché', blocked.status === 403 && blocked.headers.get('cache-control') === 'no-store');
    check('arribosLinea breaker corta los pedidos', (hits['/arribos/estacion/403?cantidad=6&paraApp=true'] || 0) <= SOFSE_BREAKER_MAX_CALLS(), String(hits['/arribos/estacion/403?cantidad=6&paraApp=true']));

    // Upstream caído: a +50 s cada estación sirve su copia (stale-if-error 120 s); a +200 s ya no,
    // y se sirve el agregado anterior (stale-if-error de la línea, 300 s).
    const realNow = Date.now;
    failAll = true;
    Date.now = () => realNow() + 50_000;
    const stationStale = await call(worker, '/trenes/arribosLinea?linea=MITRE2', {}, env);
    const stationStaleBody = await stationStale.json();
    Date.now = () => realNow() + 200_000;
    const stale = await call(worker, '/trenes/arribosLinea?linea=MITRE2', {}, env);
    Date.now = realNow;
    failAll = false;
    check('arribosLinea upstream caído: estaciones con copia vieja', stationStale.status === 200 && stationStaleBody.stations['TR-1'].ok === true);
    check('arribosLinea stale-if-error del agregado', stale.status === 200 && stale.headers.get('x-worker-cache') === 'STALE-ERROR');
}

function SOFSE_BREAKER_MAX_CALLS() {
    // 4 en paralelo: cada uno 1 intento + a lo sumo 1 reintento antes de que el breaker (3) corte.
    return 6;
}

// ─── /client-errors ──────────────────────────────────────────────────────────
{
    const worker = await freshWorker();
    const logs = [];
    const realLog = console.log;
    const post = (body, headers = {}) => call(worker, '/client-errors', {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'CF-Connecting-IP': '203.0.113.7', ...headers },
    });
    console.log = line => logs.push(line);
    const ok = await post({
        message: 'TypeError: x is undefined', kind: 'error', source: 'https://papamasro.github.io/transporte/js/app/ui.js?v=3#a',
        line: 10, col: 5, stack: 'at f (https://papamasro.github.io/transporte/js/app/ui.js?v=3:10:5)', url: 'https://papamasro.github.io/transporte/?lat=-34.6&lon=-58.4',
        ua: 'UA', appVersion: 'v4', ts: 1793750000000, extra: 'ignored',
    });
    const big = await post({ message: 'x'.repeat(5000) });
    const invalid = await post('no es json');
    const noMessage = await post({ source: 'a.js' });
    console.log = realLog;

    const logged = logs.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    check('client-errors válido -> 204 + CORS', ok.status === 204 && ok.headers.get('access-control-allow-origin') === ORIGIN);
    check('client-errors loguea JSON estructurado', logged.length === 1 && logged[0].event === 'client-error' && logged[0].message === 'TypeError: x is undefined' && logged[0].line === 10);
    check('client-errors quita query strings', logged[0]?.url === 'https://papamasro.github.io/transporte/' && !logged[0]?.source.includes('?') && !logged[0]?.stack.includes('?v='));
    check('client-errors no loguea IP ni campos extra', !JSON.stringify(logged[0]).includes('203.0.113.7') && !('extra' in (logged[0] || {})));
    check('client-errors > 4 KB -> 413', big.status === 413);
    check('client-errors JSON inválido -> 400', invalid.status === 400 && noMessage.status === 400);
    check('client-errors GET -> 405', (await call(worker, '/client-errors')).status === 405);
    const preflight = await call(worker, '/client-errors', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } });
    check('client-errors preflight permite POST', preflight.status === 204 && preflight.headers.get('access-control-allow-methods') === 'POST, OPTIONS');
    check('POST en otras rutas sigue -> 405', (await call(worker, '/subtes/forecastGTFS', { method: 'POST' })).status === 405);
    check('client-errors origen ajeno -> 403', (await call(worker, '/client-errors', { method: 'POST', body: '{"message":"x"}', headers: { Origin: 'https://otro.example' } })).status === 403);

    console.log = () => {};
    const statuses = [];
    for (let i = 0; i < 12; i += 1) statuses.push((await post({ message: `e${i}` }, { 'CF-Connecting-IP': '198.51.100.1' })).status);
    const otherIp = await post({ message: 'otra ip' }, { 'CF-Connecting-IP': '198.51.100.2' });
    console.log = realLog;
    check('client-errors rate limit por IP (10/min)', statuses.filter(s => s === 204).length === 10 && statuses.at(-1) === 429 && otherIp.status === 204, statuses.join(','));
}

// ─── /paradas-cercanas ───────────────────────────────────────────────────────
{
    const stopsRows = [
        { stop_id: 'N1', stop_name: '3225 SANTA FE AV.', lat: -34.5888, lon: -58.4105 },
        { stop_id: 'N2', stop_name: '3325 SANTA FE AV.', lat: -34.5878, lon: -58.4117 },
        { stop_id: 'S1', stop_name: '3236 SANTA FE AV.', lat: -34.5887, lon: -58.4106 },
        { stop_id: 'S2', stop_name: '3136 SANTA FE AV.', lat: -34.5897, lon: -58.4094 },
    ];
    const stopTimeRows = [
        { stop_id: 'N1', trip_id: 'T_NW_1', stop_sequence: 1, route_short_name: '60C', trip_headsign: 'C - EstaciÃ³n Vicente LÃ³pez' },
        { stop_id: 'N1', trip_id: 'T_NW_2', stop_sequence: 1, route_short_name: '60F', trip_headsign: 'Alto A' },
        { stop_id: 'N2', trip_id: 'T_NW_1', stop_sequence: 2, route_short_name: '60C', trip_headsign: 'C - EstaciÃ³n Vicente LÃ³pez' },
        { stop_id: 'S1', trip_id: 'T_SE_1', stop_sequence: 1, route_short_name: '60C', trip_headsign: 'C - a ConstituciÃ³n' },
        { stop_id: 'S2', trip_id: 'T_SE_1', stop_sequence: 2, route_short_name: '60C', trip_headsign: 'C - a ConstituciÃ³n' },
    ];
    const fakeDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/FROM stops/i.test(sql)) return { results: stopsRows, meta: { rows_read: stopsRows.length } };
                            if (/FROM stop_times/i.test(sql)) {
                                const allowed = new Set(params.map(String));
                                const results = stopTimeRows.filter(row => allowed.has(String(row.stop_id)));
                                return { results, meta: { rows_read: results.length } };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const res = await call(worker, '/paradas-cercanas?lat=-34.5887&lon=-58.4105&radius=400', {}, { ...baseEnv, MY_FEED: fakeDb });
    const body = await res.json();
    const n1 = body.stops.find(s => s.id === 'N1');
    const s1 = body.stops.find(s => s.id === 'S1');
    check('paradas-cercanas devuelve 200 con bearing ida/vuelta opuestos', res.status === 200
        && Number.isInteger(n1?.bearing) && n1.bearing > 290 && n1.bearing < 340
        && Number.isInteger(s1?.bearing) && s1.bearing > 110 && s1.bearing < 160,
        `N1=${n1?.bearing} S1=${s1?.bearing}`);
    check('paradas-cercanas limpia prefijos y prioriza destinos legibles sobre códigos crípticos',
        JSON.stringify(n1?.destinations?.['60']) === JSON.stringify(['Estación Vicente López'])
        && JSON.stringify(s1?.destinations?.['60']) === JSON.stringify(['Constitución']),
        JSON.stringify({ n1: n1?.destinations, s1: s1?.destinations }));
}

// ─── /planificar-colectivo (directionId + approachCoords) ────────────────────
{
    const stopsRows = [
        { trip_id: 'T60', stop_id: 'S_BOARD', stop_sequence: 5, stop_name: '1000 CABILDO AV.', lat: -34.6000, lon: -58.4000, side: 'o' },
        { trip_id: 'T60', stop_id: 'S_ALIGHT', stop_sequence: 10, stop_name: '3000 CABILDO AV.', lat: -34.5800, lon: -58.4000, side: 'd' },
    ];
    const tripMetaRows = [
        { trip_id: 'T60', shape_id: 'SH60', trip_headsign: 'A Tigre', direction_id: 0, route_short_name: '60A' },
    ];
    const tripStopsRows = [
        { trip_id: 'T60', stop_id: 'S_BOARD', stop_sequence: 5, stop_name: '1000 CABILDO AV.', lat: -34.6000, lon: -58.4000 },
        { trip_id: 'T60', stop_id: 'S_ALIGHT', stop_sequence: 10, stop_name: '3000 CABILDO AV.', lat: -34.5800, lon: -58.4000 },
    ];
    const shapeRows = [
        { shape_id: 'SH60', lat: -34.6200, lon: -58.4000 },
        { shape_id: 'SH60', lat: -34.6100, lon: -58.4000 },
        { shape_id: 'SH60', lat: -34.6000, lon: -58.4000 },
        { shape_id: 'SH60', lat: -34.5900, lon: -58.4000 },
        { shape_id: 'SH60', lat: -34.5800, lon: -58.4000 },
    ];
    const fakeDb = {
        prepare(sql) {
            return {
                bind() {
                    return {
                        async all() {
                            if (/UNION ALL/i.test(sql)) return { results: stopsRows, meta: { rows_read: stopsRows.length } };
                            if (/FROM trips t/i.test(sql)) return { results: tripMetaRows, meta: { rows_read: tripMetaRows.length } };
                            if (/FROM trip_stop_ranges|FROM stop_times st/i.test(sql)) return { results: tripStopsRows, meta: { rows_read: tripStopsRows.length } };
                            if (/FROM shape_ranges|FROM shapes/i.test(sql)) return { results: shapeRows, meta: { rows_read: shapeRows.length } };
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const res = await call(
        worker,
        '/planificar-colectivo?origin_lat=-34.6005&origin_lon=-58.4000&destination_lat=-34.5805&destination_lon=-58.4000',
        {},
        { ...baseEnv, MY_FEED: fakeDb }
    );
    const body = await res.json();
    const busLeg = body.routes?.[0]?.legs?.find(l => l.mode === 'bus');
    check('planificar-colectivo incluye directionId y approachCoords previos a la parada de subida',
        res.status === 200
        && busLeg?.directionId === 0
        && Array.isArray(busLeg?.approachCoords)
        && busLeg.approachCoords.length >= 2
        && busLeg.approachCoords[0][0] < -34.605
        && Math.abs(busLeg.approachCoords.at(-1)[0] - (-34.6000)) < 0.0005,
        JSON.stringify({ directionId: busLeg?.directionId, approachCoords: busLeg?.approachCoords }));
}

// ─── /planificar-colectivo (transbordo espacial entre postes distintos <= 250 m) ─
{
    const stopsTable = [
        { stop_id: 'O1', stop_name: '1000 CABILDO AV.', lat: -34.5624, lon: -58.4564 },
        { stop_id: 'X1', stop_name: '2000 LIBERTADOR AV.', lat: -34.5580, lon: -58.4400 },
        { stop_id: 'X2', stop_name: '2050 LIBERTADOR AV.', lat: -34.5588, lon: -58.4392 }, // ~115 m de X1
        { stop_id: 'D1', stop_name: 'AEROPARQUE', lat: -34.5592, lon: -58.4156 },
    ];
    const tripStops = {
        T1: [
            { trip_id: 'T1', stop_id: 'O1', stop_sequence: 1, stop_name: '1000 CABILDO AV.', lat: -34.5624, lon: -58.4564 },
            { trip_id: 'T1', stop_id: 'X1', stop_sequence: 5, stop_name: '2000 LIBERTADOR AV.', lat: -34.5580, lon: -58.4400 },
        ],
        T2: [
            { trip_id: 'T2', stop_id: 'X2', stop_sequence: 2, stop_name: '2050 LIBERTADOR AV.', lat: -34.5588, lon: -58.4392 },
            { trip_id: 'T2', stop_id: 'D1', stop_sequence: 8, stop_name: 'AEROPARQUE', lat: -34.5592, lon: -58.4156 },
        ],
    };
    const boardByStop = {
        O1: [{ trip_id: 'T1', stop_id: 'O1', stop_sequence: 1, shape_id: 'SH1', trip_headsign: 'A Retiro', direction_id: 0, route_short_name: '152A' }],
        D1: [{ trip_id: 'T2', stop_id: 'D1', stop_sequence: 8, shape_id: 'SH2', trip_headsign: 'A Aeroparque', direction_id: 0, route_short_name: '37A' }],
    };
    const shapeRows = [
        { shape_id: 'SH1', lat: -34.5624, lon: -58.4564 },
        { shape_id: 'SH1', lat: -34.5580, lon: -58.4400 },
        { shape_id: 'SH2', lat: -34.5588, lon: -58.4392 },
        { shape_id: 'SH2', lat: -34.5592, lon: -58.4156 },
    ];
    const fakeDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/UNION ALL/i.test(sql)) return { results: [], meta: { rows_read: 0 } };
                            if (/FROM stops\s+WHERE/i.test(sql)) return { results: stopsTable, meta: { rows_read: stopsTable.length } };
                            if (/MIN\(st\.trip_id\)/i.test(sql)) {
                                const out = params.flatMap(id => boardByStop[String(id)] || []);
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM trip_stop_ranges|FROM stop_times st/i.test(sql)) {
                                const out = params.flatMap(id => tripStops[String(id)] || []);
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM shape_ranges|FROM shapes/i.test(sql)) {
                                const allowed = new Set(params.map(String));
                                const out = shapeRows.filter(r => allowed.has(String(r.shape_id)));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const res = await call(
        worker,
        '/planificar-colectivo?origin_lat=-34.5624&origin_lon=-58.4564&destination_lat=-34.5592&destination_lon=-58.4156&max_walk=1000',
        {},
        { ...baseEnv, MY_FEED: fakeDb }
    );
    const body = await res.json();
    const first = body.routes?.[0];
    const busLegs = first?.legs?.filter(l => l.mode === 'bus') || [];
    check('planificar-colectivo encuentra transbordo espacial entre paradas distintas (<= 250 m)',
        res.status === 200 && busLegs.length === 2 && first?.title === 'Línea 152A + Línea 37A',
        JSON.stringify({ title: first?.title, busLegs: busLegs.length }));
}

// ─── /buscar-linea (fallback de ramal 60A -> base 60) ────────────────────────
{
    const fakeDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/FROM routes r/i.test(sql)) {
                                const pat = String(params[0] || '');
                                if (pat.startsWith('60A')) return { results: [], meta: { rows_read: 0 } };
                                return {
                                    results: [{ route_id: 'R60', route_short_name: '60C', trip_id: 'T60C', shape_id: 'SH60C', trip_headsign: 'A Tigre' }],
                                    meta: { rows_read: 1 },
                                };
                            }
                            if (/FROM shape_ranges|FROM shapes/i.test(sql)) {
                                return {
                                    results: [
                                        { shape_id: 'SH60C', lat: -34.60, lon: -58.38 },
                                        { shape_id: 'SH60C', lat: -34.58, lon: -58.42 },
                                    ],
                                    meta: { rows_read: 2 },
                                };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const res = await call(worker, '/buscar-linea?numero=60A', {}, { ...baseEnv, MY_FEED: fakeDb });
    const body = await res.json();
    check('buscar-linea hace fallback al número base (60A -> 60) si el ramal exacto no existe en D1',
        res.status === 200 && Array.isArray(body.recorridos) && body.recorridos.length === 1 && body.recorridos[0].route_short_name === '60C',
        JSON.stringify(body.recorridos?.map(r => r.route_short_name)));
}

// ─── /planificar-colectivo (diversificación: 18 paradas locales no tapan a 130A) ─
{
    const localStops = Array.from({ length: 18 }, (_, i) => ({
        stop_id: `L${i}`,
        stop_name: `PARADA LOCAL ${i}`,
        lat: -34.5091 + (i + 1) * 0.00012,
        lon: -58.5667,
    }));
    const stopsTable = [
        ...localStops,
        { stop_id: 'S130', stop_name: 'AV. BERNARDO ADER 108', lat: -34.5130, lon: -58.5667 }, // ~435 m (más allá del puesto 12)
        { stop_id: 'X130', stop_name: 'AV. CABILDO 2000', lat: -34.5600, lon: -58.4560 },
        { stop_id: 'X59', stop_name: 'AV. CABILDO 2050', lat: -34.5604, lon: -58.4555 },
        { stop_id: 'D59', stop_name: 'OBELISCO', lat: -34.6037, lon: -58.3816 },
    ];
    const tripStops = {
        T130: [
            { trip_id: 'T130', stop_id: 'S130', stop_sequence: 1, stop_name: 'AV. BERNARDO ADER 108', lat: -34.5130, lon: -58.5667 },
            { trip_id: 'T130', stop_id: 'X130', stop_sequence: 20, stop_name: 'AV. CABILDO 2000', lat: -34.5600, lon: -58.4560 },
        ],
        T59: [
            { trip_id: 'T59', stop_id: 'X59', stop_sequence: 5, stop_name: 'AV. CABILDO 2050', lat: -34.5604, lon: -58.4555 },
            { trip_id: 'T59', stop_id: 'D59', stop_sequence: 25, stop_name: 'OBELISCO', lat: -34.6037, lon: -58.3816 },
        ],
    };
    const boardByStop = {
        S130: [{ trip_id: 'T130', stop_id: 'S130', stop_sequence: 1, shape_id: 'SH130', trip_headsign: 'a La Boca x Munro', direction_id: 1, route_short_name: '130A' }],
        D59: [{ trip_id: 'T59', stop_id: 'D59', stop_sequence: 25, shape_id: 'SH59', trip_headsign: 'a Est. Buenos Aires', direction_id: 1, route_short_name: '59A' }],
    };
    localStops.forEach((s, i) => {
        const tid = `TLOC${i}`;
        boardByStop[s.stop_id] = [{ trip_id: tid, stop_id: s.stop_id, stop_sequence: 1, shape_id: `SHLOC${i}`, trip_headsign: 'Local', direction_id: 0, route_short_name: i % 2 === 0 ? '314A' : '707AZU' }];
        tripStops[tid] = [{ trip_id: tid, stop_id: s.stop_id, stop_sequence: 1, stop_name: s.stop_name, lat: s.lat, lon: s.lon }];
    });
    const shapeRows = [
        { shape_id: 'SH130', lat: -34.5130, lon: -58.5667 },
        { shape_id: 'SH130', lat: -34.5600, lon: -58.4560 },
        { shape_id: 'SH59', lat: -34.5604, lon: -58.4555 },
        { shape_id: 'SH59', lat: -34.6037, lon: -58.3816 },
    ];
    const fakeDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/UNION ALL/i.test(sql)) return { results: [], meta: { rows_read: 0 } };
                            if (/FROM stops\s+WHERE/i.test(sql)) return { results: stopsTable, meta: { rows_read: stopsTable.length } };
                            if (/MIN\(st\.trip_id\)/i.test(sql)) {
                                const out = params.flatMap(id => boardByStop[String(id)] || []);
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM trip_stop_ranges|FROM stop_times st/i.test(sql)) {
                                const out = params.flatMap(id => tripStops[String(id)] || []);
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM shape_ranges|FROM shapes/i.test(sql)) {
                                const allowed = new Set(params.map(String));
                                const out = shapeRows.filter(r => allowed.has(String(r.shape_id)));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const res = await call(
        worker,
        '/planificar-colectivo?origin_lat=-34.5091&origin_lon=-58.5667&destination_lat=-34.6037&destination_lon=-58.3816&max_walk=1000',
        {},
        { ...baseEnv, MY_FEED: fakeDb }
    );
    const body = await res.json();
    const titles = (body.routes || []).map(r => r.title);
    check('planificar-colectivo incluye línea troncal (130A) aunque haya >12 paradas locales más cercanas',
        res.status === 200 && titles.includes('Línea 130A + Línea 59A'),
        JSON.stringify(titles));
}

// ─── Optimización D1: catálogo cacheado, tablas compactas y grilla de 55 m ───
{
    let routeCatalogQueries = 0;
    let shapeGeomQueries = 0;
    let compactStopsQueries = 0;
    let canonicalStopTimesQueries = 0;

    const fakeDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/FROM routes r/i.test(sql)) {
                                routeCatalogQueries += 1;
                                return {
                                    results: [
                                        { route_id: 'R60', route_short_name: '60A', trip_id: 'T60', shape_id: 'SH60', trip_headsign: 'A Tigre', direction_id: 0 },
                                        { route_id: 'R152', route_short_name: '152A', trip_id: 'T152', shape_id: 'SH152', trip_headsign: 'A Retiro', direction_id: 0 },
                                    ],
                                    meta: { rows_read: 2 },
                                };
                            }
                            if (/FROM shape_geoms/i.test(sql)) {
                                shapeGeomQueries += 1;
                                const geoms = {
                                    SH60: '[[-34.60,-58.40],[-34.58,-58.40]]',
                                    SH152: '[[-34.60,-58.40],[-34.59,-58.40],[-34.58,-58.40]]',
                                };
                                const out = params.filter(id => geoms[id]).map(id => ({ shape_id: id, coords: geoms[id] }));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM shape_schedules/i.test(sql)) {
                                const schedules = {
                                    SH152: JSON.stringify({
                                        f: {
                                            HI: [[21600, 79200, 600]],
                                            SI: [[25200, 75600, 900]],
                                        },
                                        t: {
                                            HI: [[0, 0], [2, 600]],
                                            SI: [[0, 0], [2, 480]],
                                        },
                                    }),
                                };
                                const out = params.filter(id => schedules[id]).map(id => ({ shape_id: id, schedule_json: schedules[id] }));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/FROM canonical_trip_stops/i.test(sql)) {
                                compactStopsQueries += 1;
                                const stops = {
                                    T152: '[["S0",0,"500 CABILDO AV.",-34.605,-58.40],["S1",1,"1000 CABILDO AV.",-34.60,-58.40],["S2",5,"3000 CABILDO AV.",-34.58,-58.40]]',
                                };
                                const out = params.filter(id => stops[id]).map(id => ({ trip_id: id, stops_json: stops[id] }));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/canonical_stop_times/i.test(sql)) {
                                canonicalStopTimesQueries += 1;
                                return {
                                    results: [
                                        { trip_id: 'T152', stop_id: 'S1', stop_sequence: 1, stop_name: '1000 CABILDO AV.', lat: -34.60, lon: -58.40, side: 'o' },
                                        { trip_id: 'T152', stop_id: 'S2', stop_sequence: 5, stop_name: '3000 CABILDO AV.', lat: -34.58, lon: -58.40, side: 'd' },
                                    ],
                                    meta: { rows_read: 2 },
                                };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };

    const worker = await freshWorker();
    const env = { ...baseEnv, MY_FEED: fakeDb };

    const l60 = await call(worker, '/buscar-linea?numero=60', {}, env);
    const l152 = await call(worker, '/buscar-linea?numero=152', {}, env);
    const tr152 = await call(worker, '/info-trayecto?linea=152A&direction=0', {}, env);
    check('catálogo GTFS cacheado: 2 líneas + 1 fallback consultan routes/trips solo 1 vez',
        l60.status === 200 && l152.status === 200 && tr152.status === 200 && routeCatalogQueries === 1,
        `routeCatalogQueries=${routeCatalogQueries}`);
    check('tablas compactas shape_geoms y canonical_trip_stops se usan automáticamente',
        shapeGeomQueries >= 2 && compactStopsQueries === 1 && (await tr152.json()).stops?.length === 3,
        `shapeGeoms=${shapeGeomQueries} compactStops=${compactStopsQueries}`);

    const p1 = await call(worker, '/planificar-colectivo?origin_lat=-34.6001&origin_lon=-58.4001&destination_lat=-34.5801&destination_lon=-58.4001', {}, env);
    const p1Body = await p1.json();
    const p1BusLeg = p1Body.routes?.[0]?.legs?.find(l => l.mode === 'bus');
    const p2 = await call(worker, '/planificar-colectivo?origin_lat=-34.6002&origin_lon=-58.4002&destination_lat=-34.5802&destination_lon=-58.4002', {}, env);
    check('planificar-colectivo usa canonical_stop_times, grilla 55 m (HIT con drift) y TTL 24 h',
        p1.status === 200 && p2.status === 200
        && canonicalStopTimesQueries >= 1
        && p2.headers.get('x-worker-cache') === 'HIT'
        && /max-age=86400\b/.test(p2.headers.get('cache-control') || ''),
        `cache2=${p2.headers.get('x-worker-cache')} cc=${p2.headers.get('cache-control')}`);
    check('planificar-colectivo adjunta schedule interpolado desde shape_schedules en el tramo bus',
        p1BusLeg?.schedule?.offsetSec === 300
        && p1BusLeg?.schedule?.offsets?.HI === 300
        && p1BusLeg?.schedule?.offsets?.SI === 240
        && p1BusLeg?.schedule?.windows?.HI?.[0]?.[2] === 600,
        JSON.stringify(p1BusLeg?.schedule));
}

// 13. /planificar-colectivo agrupa ramales con destinos legibles + rápido/semirrápido en vez de letras sueltas
{
    const fakeMultiBranchDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/FROM trips t/i.test(sql) && /JOIN routes r/i.test(sql)) {
                                const rows = [
                                    { trip_id: 'T60J', shape_id: 'SH60J', trip_headsign: 'a Panamericana R', direction_id: 0, route_short_name: '60J', route_desc: 'J - Barracas x Autop. y Acc. Norte - Rincón de Milberg' },
                                    { trip_id: 'T60E', shape_id: 'SH60E', trip_headsign: 'a Panamericana', direction_id: 0, route_short_name: '60ENIE', route_desc: 'Ñ - Barracas x Av. Sir A. Fleming y Bajo Tigre - Rincón de Milberg' },
                                    { trip_id: 'T60V', shape_id: 'SH60V', trip_headsign: 'Semirápido - IDA', direction_id: 0, route_short_name: '60V', route_desc: 'V - Pza. Italia - Est. Escobar' },
                                    { trip_id: 'T60L', shape_id: 'SH60L', trip_headsign: 'a Maschwitz', direction_id: 0, route_short_name: '60L', route_desc: 'L - Barracas x Au. Palazzo y Acc. Norte - Ing. Maschwitz' },
                                ];
                                const out = rows.filter(r => params.includes(r.trip_id));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/canonical_stop_times/i.test(sql)) {
                                return {
                                    results: [
                                        { trip_id: 'T60J', stop_id: 'S_CAB1', stop_sequence: 10, stop_name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, side: 'o' },
                                        { trip_id: 'T60J', stop_id: 'S_UNI', stop_sequence: 25, stop_name: 'PANAMERICANA 80', lat: -34.5080, lon: -58.5260, side: 'd' },
                                        { trip_id: 'T60E', stop_id: 'S_CAB1', stop_sequence: 10, stop_name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, side: 'o' },
                                        { trip_id: 'T60E', stop_id: 'S_UNI', stop_sequence: 25, stop_name: 'PANAMERICANA 80', lat: -34.5080, lon: -58.5260, side: 'd' },
                                        { trip_id: 'T60V', stop_id: 'S_CAB1', stop_sequence: 10, stop_name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, side: 'o' },
                                        { trip_id: 'T60V', stop_id: 'S_UNI', stop_sequence: 25, stop_name: 'PANAMERICANA 80', lat: -34.5080, lon: -58.5260, side: 'd' },
                                        { trip_id: 'T60L', stop_id: 'S_CAB2', stop_sequence: 12, stop_name: '2975 CABILDO AV.', lat: -34.5550, lon: -58.4630, side: 'o' },
                                        { trip_id: 'T60L', stop_id: 'S_UNI', stop_sequence: 26, stop_name: 'PANAMERICANA 80', lat: -34.5080, lon: -58.5260, side: 'd' },
                                    ],
                                    meta: { rows_read: 8 },
                                };
                            }
                            if (/FROM canonical_trip_stops/i.test(sql)) {
                                const stops = '[["S_CAB1",10,"2647 CABILDO AV.",-34.5574,-58.4602],["S_UNI",25,"PANAMERICANA 80",-34.5080,-58.5260]]';
                                return { results: params.map(id => ({ trip_id: id, stops_json: stops })), meta: { rows_read: 1 } };
                            }
                            if (/FROM shape_geoms/i.test(sql)) {
                                const coords = '[[-34.565,-58.455],[-34.5574,-58.4602],[-34.508,-58.526]]';
                                return { results: params.map(id => ({ shape_id: id, coords })), meta: { rows_read: 1 } };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const env = { ...baseEnv, MY_FEED: fakeMultiBranchDb };
    const res = await call(worker, '/planificar-colectivo?origin_lat=-34.5574&origin_lon=-58.4606&destination_lat=-34.5079&destination_lon=-58.5266', {}, env);
    const body = await res.json();
    const fastRoute = body.routes?.find(r => r.serviceTier === 'fast');
    const commonRoute = body.routes?.find(r => r.serviceTier === 'common');
    const fastBusLeg = fastRoute?.legs?.find(l => l.mode === 'bus');
    const commonBusLeg = commonRoute?.legs?.find(l => l.mode === 'bus');
    const vBranch = fastBusLeg?.validBranches?.find(b => b.line === '60V');
    const enieBranch = commonBusLeg?.validBranches?.find(b => b.line === '60Ñ');
    const fastSteps = fastRoute?.steps?.map(s => s.text).join(' ') || '';
    const commonSteps = commonRoute?.steps?.map(s => s.text).join(' ') || '';
    check('planificar-colectivo separa ramales rápidos/semirrápidos de comunes con destinos legibles y detalle por ramal',
        res.status === 200
        && body.routes?.length === 2
        && vBranch?.destination === 'Est. Escobar'
        && vBranch?.serviceType === 'Semirrápido'
        && Number.isFinite(vBranch?.busMinutes)
        && fastBusLeg?.serviceTypes?.includes('Semirrápido')
        && enieBranch?.destination === 'Rincón de Milberg'
        && enieBranch?.via === 'x Av. Fleming'
        && commonBusLeg?.hasCommonService === true
        && commonRoute?.summaryPills?.some(p => p.text === 'Línea 60')
        && /Est\. Escobar/.test(fastSteps)
        && /Semirrápido/.test(fastSteps)
        && /Rincón de Milberg/.test(commonSteps)
        && /2975 CABILDO AV\./.test(commonSteps),
        JSON.stringify({ routes: body.routes?.map(r => ({ title: r.title, tier: r.serviceTier })), vBranch, enieBranch }));
}

// 14. /planificar-colectivo usa tiempos reales de GTFS (shape_schedules.t) ignorando vstop_ y distingue rapidez por paradas
{
    const fakeGtfsTimingDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            if (/FROM trips t/i.test(sql) && /JOIN routes r/i.test(sql)) {
                                const rows = [
                                    { trip_id: 'T60W', shape_id: 'SH60W', trip_headsign: 'Rápido - IDA', direction_id: 0, route_short_name: '60W', route_desc: 'W - Pza. Italia x Autop. - Est. Escobar' },
                                    { trip_id: 'T60S', shape_id: 'SH60S', trip_headsign: 'a Escobar', direction_id: 0, route_short_name: '60S', route_desc: 'S - Barracas x Autop. - Est. Escobar' },
                                ];
                                const out = rows.filter(r => params.includes(r.trip_id));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            if (/canonical_stop_times/i.test(sql)) {
                                return {
                                    results: [
                                        { trip_id: 'T60W', stop_id: 'S_CAB', stop_sequence: 1, stop_name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, side: 'o' },
                                        { trip_id: 'T60W', stop_id: 'S_PAR', stop_sequence: 11, stop_name: 'PARANA 3919', lat: -34.5080, lon: -58.5260, side: 'd' },
                                        { trip_id: 'T60S', stop_id: 'S_CAB', stop_sequence: 1, stop_name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, side: 'o' },
                                        { trip_id: 'T60S', stop_id: 'S_PAR', stop_sequence: 11, stop_name: 'PARANA 3919', lat: -34.5080, lon: -58.5260, side: 'd' },
                                    ],
                                    meta: { rows_read: 4 },
                                };
                            }
                            if (/FROM canonical_trip_stops/i.test(sql)) {
                                // Incluye vstop_ al principio (seq -1) para verificar que el índice de stop_times ignora vstop_
                                const makeStops = () => {
                                    const arr = [['vstop_pre', -1, 'VIRTUAL PRE', -34.57, -58.45], ['S_0', 0, 'INICIO', -34.565, -58.455]];
                                    for (let s = 1; s <= 11; s++) {
                                        const frac = (s - 1) / 10;
                                        arr.push([
                                            s === 1 ? 'S_CAB' : (s === 11 ? 'S_PAR' : `S_${s}`),
                                            s,
                                            s === 1 ? '2647 CABILDO AV.' : (s === 11 ? 'PARANA 3919' : `PARADA ${s}`),
                                            -34.5574 + frac * (-34.5080 - (-34.5574)),
                                            -58.4602 + frac * (-58.5260 - (-58.4602)),
                                        ]);
                                    }
                                    return JSON.stringify(arr);
                                };
                                const json = makeStops();
                                return { results: params.map(id => ({ trip_id: id, stops_json: json })), meta: { rows_read: params.length } };
                            }
                            if (/FROM shape_geoms/i.test(sql)) {
                                const coords = '[[-34.565,-58.455],[-34.5574,-58.4602],[-34.53,-58.495],[-34.508,-58.526]]';
                                return { results: params.map(id => ({ shape_id: id, coords })), meta: { rows_read: params.length } };
                            }
                            if (/FROM shape_schedules/i.test(sql)) {
                                // SH60W: entre realIdx 1 (S_CAB) y 11 (S_PAR) -> 1800 s (30 min HI) / 1500 s (25 min DI)
                                // SH60S: entre realIdx 1 y 11 -> 2820 s (47 min HI) / 2400 s (40 min DI)
                                const byShape = {
                                    SH60W: JSON.stringify({ f: { HI: [[21600, 79200, 480]], DI: [[25200, 75600, 900]] }, t: { HI: [[0, 0], [1, 300], [11, 2100]], DI: [[0, 0], [1, 240], [11, 1740]] } }),
                                    SH60S: JSON.stringify({ f: { HI: [[21600, 79200, 1800]], DI: [[25200, 75600, 2400]] }, t: { HI: [[0, 0], [1, 420], [11, 3240]], DI: [[0, 0], [1, 360], [11, 2760]] } }),
                                };
                                const out = params.filter(id => byShape[id]).map(id => ({ shape_id: id, schedule_json: byShape[id] }));
                                return { results: out, meta: { rows_read: out.length } };
                            }
                            return { results: [], meta: { rows_read: 0 } };
                        },
                    };
                },
            };
        },
    };
    const worker = await freshWorker();
    const env = { ...baseEnv, MY_FEED: fakeGtfsTimingDb };
    const res = await call(worker, '/planificar-colectivo?origin_lat=-34.5574&origin_lon=-58.4606&destination_lat=-34.5079&destination_lon=-58.5266', {}, env);
    const body = await res.json();
    const fastLeg = body.routes?.find(r => r.serviceTier === 'fast')?.legs?.find(l => l.mode === 'bus');
    const commonLeg = body.routes?.find(r => r.serviceTier === 'common')?.legs?.find(l => l.mode === 'bus');
    check('planificar-colectivo usa tiempos reales de GTFS (HI/DI) ignorando vstop_ y ordena 60W Rápido antes que 60S Común',
        res.status === 200
        && fastLeg?.timeSource === 'gtfs'
        && fastLeg?.durationMin === 30
        && fastLeg?.rideMinByService?.HI === 30
        && fastLeg?.rideMinByService?.DI === 25
        && fastLeg?.schedule?.offsetSec === 300
        && commonLeg?.timeSource === 'gtfs'
        && commonLeg?.durationMin === 47
        && body.routes?.[0]?.serviceTier === 'fast',
        JSON.stringify({ fast: { dur: fastLeg?.durationMin, bySvc: fastLeg?.rideMinByService, off: fastLeg?.schedule?.offsetSec }, common: { dur: commonLeg?.durationMin }, first: body.routes?.[0]?.title }));
}

console.log(failures === 0 ? '\nTodo OK' : `\n${failures} fallas`);
process.exit(failures === 0 ? 0 : 1);
