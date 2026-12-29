/**
 * Radar AMBA - backend (Cloudflare Worker). Archivo único, sin imports: sirve tanto para
 * `npx wrangler deploy` (ver wrangler.toml) como para pegar en el editor del dashboard.
 *
 * Bindings:
 * - MY_FEED   : D1 con el GTFS estático (routes, trips, shapes, stops, stop_times)
 * - MY_REDIS  : KV de solo lectura con datasets estáticos (train-lines, train-stations, ...)
 *
 * Secrets: GCBA_CLIENT_ID, GCBA_CLIENT_SECRET (apitransporte.buenosaires.gob.ar).
 *
 * Vars opcionales:
 * - ALLOWED_ORIGINS : orígenes CORS separados por coma ("http://localhost:*" admite cualquier
 *                     puerto). Vacío o "*" = cualquier origen.
 * - GTFS_VERSION    : cambiarlo invalida la caché interna de las rutas GTFS.
 * - GCBA_BASE_URL, TRENES_BASE_URL, BICISENDA_URL : overrides de upstream (tests locales).
 *
 * Rutas propias además de los proxies: /colectivos|subtes/serviceAlertsJson (GTFS-RT decodificado),
 * /trenes/arribosLinea?linea=<id> (arribos SOFSE de todas las estaciones de una línea) y
 * POST /client-errors (errores JS del frontend -> console.log, visible en Workers Logs / `wrangler tail`).
 *
 * Capas de caché (de afuera hacia adentro):
 * 1. Workers Cache (`[cache] enabled = true` en wrangler.toml): en un HIT el Worker no se
 *    ejecuta (sin CPU, sin D1/KV/subrequests), pero el request igual cuenta en la cuota diaria.
 * 2. Memoria del isolate (LRU) + Cache API (por data center): stale-while-revalidate,
 *    stale-if-error y una sola llamada upstream en vuelo por clave.
 * KV no se usa como caché: el plan Free permite 1.000 escrituras/día.
 */

const DEFAULT_GCBA_BASE_URL = 'https://apitransporte.buenosaires.gob.ar';
const DEFAULT_TRENES_BASE_URL = 'https://ariedro.dev/api-trenes';
const DEFAULT_BICISENDA_URL = 'https://cdn.buenosaires.gob.ar/datosabiertos/datasets/transporte-y-obras-publicas/ciclovias/ciclovias.geojson';

const CACHE_SCHEMA = 'v1';
const MEMORY_LIMIT_BYTES = 48 * 1024 * 1024;
const FOLLOWER_WAIT_MS = 40_000;
const MAX_URL_LENGTH = 2048;
const D1_MAX_PARAMS = 90;
const BUS_ROUTE_ORIGIN_STOP_LIMIT = 90;
const BUS_ROUTE_DESTINATION_STOP_LIMIT = 90;
const BUS_FINAL_WALK_MAX_METERS = 500;
const BUS_DIRECT_MAX_LINES = 4;
const BUS_DIRECT_MAX_ROUTES = 8;
const BUS_MAX_BRANCHES_PER_LINE = 12;

// Tiempos en segundos. ttl = fresco; swr = se sirve vencido mientras se refresca en segundo
// plano; sie = se sirve vencido si el upstream falla.
const POLICY = {
    // Sin SWR en colectivos: cada polling de 30 s recibe datos frescos de GCBA en vez de un snapshot repetido.
    bus: { ttl: 15, swr: 0, sie: 600, timeoutMs: 30_000 },
    realtime: { ttl: 20, swr: 20, sie: 300, timeoutMs: 10_000 },
    bikeStatus: { ttl: 30, swr: 30, sie: 600, timeoutMs: 10_000 },
    bikeInfo: { ttl: 3600, swr: 3600, sie: 86_400, timeoutMs: 10_000 },
    alerts: { ttl: 60, swr: 120, sie: 3600, timeoutMs: 10_000 },
    gcbaDefault: { ttl: 30, swr: 30, sie: 300, timeoutMs: 10_000 },
    trainArrivals: { ttl: 20, swr: 20, sie: 120, timeoutMs: 12_000 },
    trainLine: { ttl: 25, swr: 20, sie: 300 },
    trainStatic: { ttl: 86_400, swr: 86_400, sie: 604_800, timeoutMs: 12_000 },
    trainDefault: { ttl: 30, swr: 30, sie: 300, timeoutMs: 12_000 },
    staticKV: { ttl: 86_400, swr: 86_400, sie: 604_800 },
    bikeRoutes: { ttl: 86_400, swr: 604_800, sie: 2_592_000, timeoutMs: 15_000 },
    gtfs: { ttl: 86_400, swr: 604_800, sie: 604_800, negativeTtl: 3600 },
    // /planificar-colectivo solo lee GTFS estático (el tiempo real se cruza en el cliente);
    // invalidación vía GTFS_VERSION. 24 h + 7 d SWR evita recalcular en D1 cada 10 minutos.
    gtfsRoute: { ttl: 86_400, swr: 604_800, sie: 604_800, negativeTtl: 600 },
};

const GCBA_ROUTES = {
    '/colectivos/vehiclePositionsSimple': { policy: POLICY.bus, validate: startsWithArray },
    '/subtes/forecastGTFS': { policy: POLICY.realtime, validate: looksLikeJson },
    '/ecobici/gbfs/stationStatus': { policy: POLICY.bikeStatus, validate: looksLikeJson },
    '/ecobici/gbfs/stationInformation': { policy: POLICY.bikeInfo, validate: looksLikeJson },
    '/colectivos/serviceAlerts': { policy: POLICY.alerts },
    '/subtes/serviceAlerts': { policy: POLICY.alerts },
};
const GCBA_PREFIXES = ['/colectivos/', '/subtes/', '/ecobici/'];
const BUS_POSITIONS_PATH = '/colectivos/vehiclePositionsSimple';
const ALLOWED_KV_KEYS = new Set(['subte-lines', 'subte-stations', 'train-lines', 'train-stations']);
const SECRET_PARAMS = new Set(['client_id', 'client_secret']);
const ALERTS_JSON_ROUTES = {
    '/colectivos/serviceAlertsJson': '/colectivos/serviceAlerts',
    '/subtes/serviceAlertsJson': '/subtes/serviceAlerts',
};
const TRAIN_LINE_ARRIVALS_PATH = '/trenes/arribosLinea';
// Free plan: 50 subrequests por invocación (estaciones + reintentos 403 + lecturas KV).
const TRAIN_LINE_MAX_STATIONS = 30;
const TRAIN_LINE_CONCURRENCY = 4;
const SOFSE_403_RETRY_MS = 1500;
const SOFSE_403_BREAKER = 3;
const CLIENT_ERRORS_PATH = '/client-errors';
const CLIENT_ERROR_MAX_BYTES = 4096;
const CLIENT_ERROR_RATE = { windowMs: 60_000, max: 10, maxTrackedIps: 5000 };

const memory = new Map();
let memoryBytes = 0;
const inflight = new Map();
const d1Features = {
    shapeRanges: null,
    stopRanges: null,
    shapeGeoms: null,
    shapeSchedules: null,
    canonicalTripStops: null,
    canonicalStopTimes: null,
    routeCatalogTable: null,
};
const parsedKv = new Map();
const shapeMemo = new Map();
const scheduleMemo = new Map();
const tripStopsMemo = new Map();
const tripMetaMemo = new Map();
let parsedRouteCatalog = null;
let memoGtfsVersion = null;
const MAX_SHAPE_MEMO = 350;
const MAX_SCHEDULE_MEMO = 350;
const MAX_TRIP_STOPS_MEMO = 350;
const MAX_TRIP_META_MEMO = 2000;
const clientErrorHits = new Map();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function syncMemoVersion(version) {
    if (memoGtfsVersion === version) return;
    memoGtfsVersion = version;
    shapeMemo.clear();
    scheduleMemo.clear();
    tripStopsMemo.clear();
    tripMetaMemo.clear();
    parsedRouteCatalog = null;
}

function lruGet(map, key) {
    const value = map.get(key);
    if (value === undefined) return undefined;
    map.delete(key);
    map.set(key, value);
    return value;
}

function lruSet(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
    }
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const cors = resolveCors(request, env);

        if (request.method === 'OPTIONS') return preflightResponse(request, cors, url);
        if (!cors.allowed) return errorResponse(403, 'Origen no permitido', cors);
        if (url.pathname === CLIENT_ERRORS_PATH) return handleClientErrors(request, cors);
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return errorResponse(405, 'Método no permitido', cors, { Allow: 'GET, HEAD, OPTIONS' });
        }
        if (request.url.length > MAX_URL_LENGTH) return errorResponse(414, 'URL demasiado larga', cors);

        try {
            return await route(request, url, env, ctx, cors);
        } catch (error) {
            console.error('Error no controlado', url.pathname, sanitizeMessage(error, env));
            return errorResponse(500, 'Error interno', cors);
        }
    },
};

async function route(request, url, env, ctx, cors) {
    const { pathname } = url;

    if (pathname === '/') {
        const headers = new Headers(cors.headers);
        headers.set('Content-Type', 'application/json; charset=utf-8');
        headers.set('Cache-Control', 'no-store');
        const body = request.method === 'HEAD' ? null : JSON.stringify({ status: 'ok', service: 'transporte-be' });
        return new Response(body, { status: 200, headers });
    }
    if (pathname === '/buscar-linea') return handleBuscarLinea(request, url, env, ctx, cors);
    if (pathname === '/info-trayecto') return handleInfoTrayecto(request, url, env, ctx, cors);
    if (pathname === '/planificar-colectivo') return handlePlanificarColectivo(request, url, env, ctx, cors);
    if (pathname === '/paradas-cercanas') return handleParadasCercanas(request, url, env, ctx, cors);
    if (pathname === '/obtener-kv') return handleObtenerKV(request, url, env, ctx, cors);
    if (pathname === '/obtener-bicisenda') return handleBicisenda(request, env, ctx, cors);
    if (pathname === '/colectivos/vehiclePositionsKV') return handleBusSnapshots(request, url, env, ctx, cors);
    if (ALERTS_JSON_ROUTES[pathname]) return handleAlertsJson(request, ALERTS_JSON_ROUTES[pathname], env, ctx, cors);
    if (pathname === TRAIN_LINE_ARRIVALS_PATH) return handleTrainLineArrivals(request, url, env, ctx, cors);
    if (pathname.startsWith('/trenes/')) return handleTrenes(request, url, env, ctx, cors);

    if (GCBA_PREFIXES.some(prefix => pathname.startsWith(prefix))) {
        return handleGcba(request, url, pathname, env, ctx, cors);
    }

    return errorResponse(404, 'Ruta no encontrada', cors);
}

// ─── Proxies upstream ───────────────────────────────────────────────────────

async function handleGcba(request, url, gcbaPath, env, ctx, cors) {
    if (!isSafePath(gcbaPath)) return errorResponse(400, 'Ruta inválida', cors);
    if (!env.GCBA_CLIENT_ID || !env.GCBA_CLIENT_SECRET) {
        return errorResponse(500, 'Faltan los secrets GCBA_CLIENT_ID / GCBA_CLIENT_SECRET en el worker.', cors);
    }

    const config = GCBA_ROUTES[gcbaPath] || { policy: POLICY.gcbaDefault };
    const query = publicQuery(url.searchParams);
    const key = `gcba:${gcbaPath}?${query}`;
    const isBus = gcbaPath === BUS_POSITIONS_PATH;

    return serveCached(request, ctx, cors, {
        key,
        policy: config.policy,
        load: async () => {
            const previous = isBus ? (memoryGet(key) || await readEntry(request, key)) : null;
            const entry = await fetchUpstream(buildGcbaUrl(gcbaPath, query, env), {
                accept: 'application/json',
                timeoutMs: config.policy.timeoutMs,
                validate: config.validate,
                env,
            });
            if (previous && previous.storedAt !== entry.storedAt) rememberBusPrevious(request, ctx, key, previous);
            return entry;
        },
    });
}

async function handleTrenes(request, url, env, ctx, cors) {
    const targetPath = url.pathname.slice('/trenes'.length);
    if (!isSafePath(targetPath)) return errorResponse(400, 'Ruta inválida', cors);

    let policy = POLICY.trainDefault;
    if (targetPath.startsWith('/arribos/estacion/')) {
        if (!/^\/arribos\/estacion\/\d{1,8}$/.test(targetPath)) return errorResponse(400, 'stationId inválido', cors);
        policy = POLICY.trainArrivals;
    } else if (targetPath.startsWith('/infraestructura/')) {
        policy = POLICY.trainStatic;
    }

    const query = publicQuery(url.searchParams);
    const base = (env.TRENES_BASE_URL || DEFAULT_TRENES_BASE_URL).replace(/\/+$/, '');
    const upstreamUrl = `${base}${targetPath}${query ? `?${query}` : ''}`;

    return serveCached(request, ctx, cors, {
        key: `trenes:${targetPath}?${query}`,
        policy,
        load: () => fetchUpstream(upstreamUrl, {
            accept: 'application/json',
            timeoutMs: policy.timeoutMs,
            validate: looksLikeJson,
            env,
        }),
    });
}

async function handleBicisenda(request, env, ctx, cors) {
    const policy = POLICY.bikeRoutes;
    return serveCached(request, ctx, cors, {
        key: 'bicisenda',
        policy,
        load: async () => {
            const entry = await fetchUpstream(env.BICISENDA_URL || DEFAULT_BICISENDA_URL, {
                accept: 'application/geo+json, application/json',
                timeoutMs: policy.timeoutMs,
                validate: looksLikeJson,
                env,
            });
            return { ...entry, contentType: 'application/json' };
        },
    });
}

async function handleObtenerKV(request, url, env, ctx, cors) {
    if (!env?.MY_REDIS || typeof env.MY_REDIS.get !== 'function') {
        return errorResponse(500, 'Falta el binding MY_REDIS en el worker.', cors);
    }

    const key = url.searchParams.get('clave') || url.searchParams.get('key');
    if (!key) return errorResponse(400, "Falta el parámetro 'clave'", cors);
    if (!ALLOWED_KV_KEYS.has(key)) return errorResponse(404, 'Clave no encontrada en la base de datos', cors);

    return serveCached(request, ctx, cors, staticKvSpec(env, key));
}

function staticKvSpec(env, key) {
    return {
        key: `kv:${key}`,
        policy: POLICY.staticKV,
        load: async () => {
            const text = await env.MY_REDIS.get(key, 'text');
            if (text === null) return jsonEntry({ error: 'Clave no encontrada en la base de datos' }, 404);
            JSON.parse(text);
            return { body: textEncoder.encode(text), status: 200, contentType: 'application/json', storedAt: Date.now() };
        },
    };
}

// Mismo caché que /obtener-kv; el JSON parseado se reutiliza mientras no cambie la entrada.
async function readStaticKvJson(request, ctx, env, key) {
    const { entry } = await getEntry(request, ctx, staticKvSpec(env, key));
    if (entry.status !== 200) return null;
    const memo = parsedKv.get(key);
    if (memo && memo.storedAt === entry.storedAt && memo.bytes === entry.body.byteLength) return memo.value;
    const value = JSON.parse(textDecoder.decode(entry.body));
    parsedKv.set(key, { storedAt: entry.storedAt, bytes: entry.body.byteLength, value });
    return value;
}

// Compatibilidad con la ruta WIP basada en KV ({ current, prev }), ahora sin escrituras a KV:
// el snapshot previo vive en memoria y en la Cache API.
async function handleBusSnapshots(request, url, env, ctx, cors) {
    const busResponse = await handleGcba(request, new URL(BUS_POSITIONS_PATH, url), BUS_POSITIONS_PATH, env, ctx, cors);
    if (!busResponse.ok || request.method === 'HEAD') return busResponse;

    const key = `gcba:${BUS_POSITIONS_PATH}?`;
    const current = memoryGet(key) || await readEntry(request, key);
    if (!current) return busResponse;
    const previous = memoryGet(`${key}#prev`) || await readEntry(request, `${key}#prev`);

    const parts = [`{"current":{"ts":${current.storedAt},"data":`, current.body, '},"prev":'];
    if (previous) parts.push(`{"ts":${previous.storedAt},"data":`, previous.body, '}');
    else parts.push('null');
    parts.push('}');

    const headers = new Headers(busResponse.headers);
    headers.delete('ETag');
    headers.set('Content-Type', 'application/json');
    return new Response(concatBytes(parts), { status: 200, headers });
}

function rememberBusPrevious(request, ctx, key, previous) {
    const prevKey = `${key}#prev`;
    memorySet(prevKey, previous);
    ctx.waitUntil(writeEntry(request, prevKey, previous, POLICY.bus.ttl + POLICY.bus.sie).catch(() => {}));
}

// ─── Trenes: arribos de toda una línea ──────────────────────────────────────
// Un request del frontend por línea activa y refresh. Cada estación reutiliza la misma entrada
// de caché que /trenes/arribos/estacion/<id> (ttl 20 s, stale-if-error 120 s).

async function handleTrainLineArrivals(request, url, env, ctx, cors) {
    if (!env?.MY_REDIS || typeof env.MY_REDIS.get !== 'function') {
        return errorResponse(500, 'Falta el binding MY_REDIS en el worker.', cors);
    }
    const lineId = (url.searchParams.get('linea') || '').trim();
    if (!lineId) return errorResponse(400, "Falta el parámetro 'linea'", cors);
    if (!/^[\p{L}\p{N} ._-]{1,40}$/u.test(lineId)) return errorResponse(400, 'Línea inválida', cors);

    return serveCached(request, ctx, cors, {
        key: `trenes:linea:${lineId}`,
        policy: POLICY.trainLine,
        load: () => loadTrainLineArrivals(request, env, ctx, lineId),
    });
}

async function loadTrainLineArrivals(request, env, ctx, lineId) {
    const [linesData, stationsData] = await Promise.all([
        readStaticKvJson(request, ctx, env, 'train-lines'),
        readStaticKvJson(request, ctx, env, 'train-stations'),
    ]);
    const line = linesData?.lines?.[lineId];
    if (!line) return jsonEntry({ error: 'Línea no encontrada' }, 404);

    const stations = stationsData?.stations || {};
    const refs = (Array.isArray(line.stationIds) ? line.stationIds : [])
        .map(id => String(id))
        .map(id => ({ id, sofseStationId: Number(stations[id]?.sofseStationId), ramalId: Number(stations[id]?.sofseRamalId) || null }))
        .filter(ref => Number.isInteger(ref.sofseStationId) && ref.sofseStationId > 0)
        .slice(0, TRAIN_LINE_MAX_STATIONS);

    const breaker = { forbidden: 0 };
    const results = await mapWithConcurrency(refs, TRAIN_LINE_CONCURRENCY, async ref => {
        const base = { sofseStationId: ref.sofseStationId, ramalId: ref.ramalId };
        if (breaker.forbidden >= SOFSE_403_BREAKER) return [ref.id, { ...base, ok: false, status: 403, skipped: true }];
        try {
            const entry = await loadStationArrivals(request, ctx, env, ref, breaker);
            if (entry.status !== 200) return [ref.id, { ...base, ok: false, status: entry.status }];
            return [ref.id, { ...base, ok: true, data: slimSofseArrivals(JSON.parse(textDecoder.decode(entry.body))) }];
        } catch (error) {
            return [ref.id, { ...base, ok: false, status: Number(error?.status) || 502 }];
        }
    });

    const okCount = results.filter(([, result]) => result.ok).length;
    if (refs.length > 0 && okCount === 0) {
        // Sin ninguna estación: error para que serveCached sirva la copia anterior (stale-if-error).
        throw new UpstreamError(breaker.forbidden > 0 ? 403 : 502, 'SOFSE no respondió para ninguna estación de la línea');
    }
    return jsonEntry({
        linea: lineId,
        timestamp: Math.floor(Date.now() / 1000),
        partial: okCount < refs.length,
        stations: Object.fromEntries(results),
    });
}

// SOFSE corta con 403 intermitentes: un reintento con espera por estación y, tras varios 403
// en la misma carga, no se piden las estaciones restantes.
async function loadStationArrivals(request, ctx, env, ref, breaker) {
    const params = new URLSearchParams({ cantidad: '6', paraApp: 'true' });
    if (ref.ramalId) params.set('ramal', String(ref.ramalId));
    const query = publicQuery(params);
    const targetPath = `/arribos/estacion/${ref.sofseStationId}`;
    const base = (env.TRENES_BASE_URL || DEFAULT_TRENES_BASE_URL).replace(/\/+$/, '');
    const spec = {
        key: `trenes:${targetPath}?${query}`,
        policy: POLICY.trainArrivals,
        load: () => fetchUpstream(`${base}${targetPath}?${query}`, {
            accept: 'application/json',
            timeoutMs: POLICY.trainArrivals.timeoutMs,
            validate: looksLikeJson,
            env,
        }),
    };

    for (let attempt = 0; ; attempt += 1) {
        try {
            return (await getEntry(request, ctx, spec)).entry;
        } catch (error) {
            if (error?.status !== 403) throw error;
            breaker.forbidden += 1;
            if (attempt >= 1 || breaker.forbidden >= SOFSE_403_BREAKER) throw error;
            await sleep(SOFSE_403_RETRY_MS);
        }
    }
}

// Solo los campos que usa el frontend (normalizeSofseArribosPayload), con la misma estructura.
const SOFSE_ARRIVAL_PATHS = [
    'arribo.segundos', 'arribo.llegada.programada', 'arribo.salida.programada', 'arribo.salida.enAnden',
    'arribo.anden.nombre', 'servicio.numero', 'servicio.desde.estacion.llegada.programada',
    'servicio.desde.estacion.salida.programada', 'servicio.desde.estacion.anden.nombre',
    'servicio.desde.estado.nombre', 'servicio.hasta.estacion.nombre', 'servicio.ramal.nombre',
    'servicio.ramal.cabeceraFinal.nombre', 'servicio.gerencia.nombre',
].map(path => path.split('.'));

function slimSofseArrivals(payload) {
    let results = [];
    if (Array.isArray(payload)) results = payload;
    else if (Array.isArray(payload?.results)) results = payload.results;
    else if (Array.isArray(payload?.data)) results = payload.data;
    return {
        timestamp: Number(payload?.timestamp) || Math.floor(Date.now() / 1000),
        results: results.slice(0, 10).map(item => pickPaths(item, SOFSE_ARRIVAL_PATHS)),
    };
}

function pickPaths(source, paths) {
    const output = {};
    for (const keys of paths) {
        let value = source;
        for (const key of keys) value = value?.[key];
        if (value === undefined || value === null || typeof value === 'object') continue;
        let target = output;
        for (const key of keys.slice(0, -1)) target = target[key] ??= {};
        target[keys.at(-1)] = value;
    }
    return output;
}

async function mapWithConcurrency(items, limit, mapper) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await mapper(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Service Alerts GTFS-RT -> JSON ──────────────────────────────────────────
// El feed crudo comparte la entrada de caché del proxy (/colectivos|subtes/serviceAlerts).

async function handleAlertsJson(request, sourcePath, env, ctx, cors) {
    if (!env.GCBA_CLIENT_ID || !env.GCBA_CLIENT_SECRET) {
        return errorResponse(500, 'Faltan los secrets GCBA_CLIENT_ID / GCBA_CLIENT_SECRET en el worker.', cors);
    }
    const policy = POLICY.alerts;
    return serveCached(request, ctx, cors, {
        key: `alerts-json:${sourcePath}`,
        policy,
        load: async () => {
            const { entry } = await getEntry(request, ctx, {
                key: `gcba:${sourcePath}?`,
                policy,
                load: () => fetchUpstream(buildGcbaUrl(sourcePath, '', env), {
                    accept: 'application/x-protobuf, application/octet-stream',
                    timeoutMs: policy.timeoutMs,
                    env,
                }),
            });
            let feed;
            try {
                feed = decodeServiceAlerts(entry.body);
            } catch {
                throw new UpstreamError(502, 'Feed de alertas inválido');
            }
            return jsonEntry({
                source: sourcePath.split('/')[1],
                fetched_at: Math.floor(entry.storedAt / 1000),
                ...feed,
            });
        },
    });
}

const GTFS_RT_CAUSES = [null, 'UNKNOWN_CAUSE', 'OTHER_CAUSE', 'TECHNICAL_PROBLEM', 'STRIKE', 'DEMONSTRATION',
    'ACCIDENT', 'HOLIDAY', 'WEATHER', 'MAINTENANCE', 'CONSTRUCTION', 'POLICE_ACTIVITY', 'MEDICAL_EMERGENCY'];
const GTFS_RT_EFFECTS = [null, 'NO_SERVICE', 'REDUCED_SERVICE', 'SIGNIFICANT_DELAYS', 'DETOUR', 'ADDITIONAL_SERVICE',
    'MODIFIED_SERVICE', 'OTHER_EFFECT', 'UNKNOWN_EFFECT', 'STOP_MOVED', 'NO_EFFECT', 'ACCESSIBILITY_ISSUE'];

// Subconjunto de gtfs-realtime.proto necesario para alertas. [nombre, wire type, tipo, repeated]
const PB_SCHEMA = {
    FeedMessage: { 1: ['header', 2, 'FeedHeader'], 2: ['entity', 2, 'FeedEntity', true] },
    FeedHeader: { 1: ['gtfs_realtime_version', 2, 'string'], 2: ['incrementality', 0, 'varint'], 3: ['timestamp', 0, 'varint'] },
    FeedEntity: { 1: ['id', 2, 'string'], 2: ['is_deleted', 0, 'varint'], 3: ['trip_update', 2, 'skip'], 4: ['vehicle', 2, 'skip'], 5: ['alert', 2, 'Alert'] },
    Alert: {
        1: ['active_period', 2, 'TimeRange', true], 5: ['informed_entity', 2, 'EntitySelector', true],
        6: ['cause', 0, 'varint'], 7: ['effect', 0, 'varint'], 8: ['url', 2, 'TranslatedString'],
        10: ['header_text', 2, 'TranslatedString'], 11: ['description_text', 2, 'TranslatedString'],
        12: ['tts_header_text', 2, 'TranslatedString'], 13: ['tts_description_text', 2, 'TranslatedString'],
        14: ['severity_level', 0, 'varint'],
    },
    TimeRange: { 1: ['start', 0, 'varint'], 2: ['end', 0, 'varint'] },
    EntitySelector: {
        1: ['agency_id', 2, 'string'], 2: ['route_id', 2, 'string'], 3: ['route_type', 0, 'varint'],
        4: ['trip', 2, 'TripDescriptor'], 5: ['stop_id', 2, 'string'], 6: ['direction_id', 0, 'varint'],
    },
    TripDescriptor: {
        1: ['trip_id', 2, 'string'], 2: ['start_time', 2, 'string'], 3: ['start_date', 2, 'string'],
        4: ['schedule_relationship', 0, 'varint'], 5: ['route_id', 2, 'string'], 6: ['direction_id', 0, 'varint'],
    },
    TranslatedString: { 1: ['translation', 2, 'Translation', true] },
    Translation: { 1: ['text', 2, 'string'], 2: ['language', 2, 'string'] },
};

// El upstream del GCBA sirve el protobuf como texto ("octet-stream; charset=UTF-8"): cada byte
// que no forma UTF-8 válido llega reemplazado por U+FFFD (EF BF BD). Los textos y los varints
// chicos (tags, enums, largos < 128) quedan intactos; largos >= 128 y timestamps no. El decoder
// trata EF BF BD dentro de un varint como un byte desconocido y, si un largo quedó corrupto,
// parsea el mensaje hasta el primer tag que no le corresponde (o, para strings, prueba los largos
// posibles hasta encontrar un límite plausible). Con un protobuf sano es un decoder normal.
function decodeServiceAlerts(bytes) {
    const state = { bytes, corrupted: false };
    let feed = pbParseMessage(state, 'FeedMessage', 0, bytes.length, true, []);
    if (feed) {
        feed = feed.msg;
    } else {
        state.corrupted = true;
        feed = { entity: [] };
        let pos = 0;
        while (pos < bytes.length) {
            const partial = pbParseMessage(state, 'FeedMessage', pos, bytes.length, false, []);
            if (partial && partial.next > pos) {
                feed.header ??= partial.msg.header;
                feed.entity.push(...(partial.msg.entity || []));
                pos = partial.next;
                continue;
            }
            const nextEntity = bytes.indexOf(0x12, pos + 1);
            if (nextEntity < 0) break;
            pos = nextEntity;
        }
    }
    if (!feed.header && !(feed.entity || []).length) throw new Error('protobuf vacío o ilegible');

    const alerts = (feed.entity || [])
        .filter(entity => entity.alert && !entity.is_deleted)
        .map(entity => normalizeAlert(entity))
        .filter(alert => alert.header_text || alert.description_text);
    return {
        header: {
            gtfs_realtime_version: feed.header?.gtfs_realtime_version ?? null,
            timestamp: feed.header?.timestamp ?? null,
        },
        corrupted_input: state.corrupted,
        alerts,
    };
}

function normalizeAlert(entity) {
    const alert = entity.alert;
    const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));
    return {
        id: entity.id ?? null,
        cause: GTFS_RT_CAUSES[alert.cause] || (alert.cause ? String(alert.cause) : 'UNKNOWN_CAUSE'),
        effect: GTFS_RT_EFFECTS[alert.effect] || (alert.effect ? String(alert.effect) : 'UNKNOWN_EFFECT'),
        header_text: pickTranslation(alert.header_text),
        description_text: pickTranslation(alert.description_text),
        url: pickTranslation(alert.url),
        informed_entity: (alert.informed_entity || []).map(item => compact({
            agency_id: item.agency_id,
            route_id: item.route_id ?? item.trip?.route_id,
            route_type: item.route_type,
            stop_id: item.stop_id,
            direction_id: item.direction_id,
            trip_id: item.trip?.trip_id,
        })),
        // Un timestamp corrupto (ver decodeServiceAlerts) no se puede recuperar: queda null.
        active_period: (alert.active_period || []).map(period => compact({
            start: period.start ?? null,
            end: period.end ?? null,
            incomplete: period.__corrupted ? true : undefined,
        })),
    };
}

function pickTranslation(translatedString) {
    const translations = (translatedString?.translation || []).filter(item => typeof item.text === 'string' && item.text.trim());
    if (translations.length === 0) return null;
    const spanish = translations.find(item => /^es\b/i.test(item.language || ''));
    const neutral = translations.find(item => !item.language);
    return (spanish || neutral || translations[0]).text.trim();
}

function pbIsReplacementAt(bytes, index) {
    return bytes[index] === 0xef && bytes[index + 1] === 0xbf && bytes[index + 2] === 0xbd;
}

// { lo, hi, value (null si hay bytes desconocidos), corrupted, next } o null si no termina.
function pbReadVarint(bytes, pos, limit) {
    let lo = 0;
    let hi = 0;
    let factor = 1;
    let corrupted = false;
    let index = pos;
    while (index < limit) {
        if (index + 2 < limit && pbIsReplacementAt(bytes, index)) {
            corrupted = true;
            hi += 127 * factor;
            factor *= 128;
            index += 3;
        } else {
            const byte = bytes[index++];
            lo += (byte & 0x7f) * factor;
            hi += (byte & 0x7f) * factor;
            if (byte < 0x80) return { lo, hi, value: corrupted ? null : lo, corrupted, next: index };
            factor *= 128;
        }
        if (factor > 2 ** 70) return null;
    }
    return null;
}

function pbSkipField(bytes, pos, limit, wire) {
    if (wire === 0) return pbReadVarint(bytes, pos, limit)?.next ?? null;
    if (wire === 1) return pos + 8 <= limit ? pos + 8 : null;
    if (wire === 5) return pos + 4 <= limit ? pos + 4 : null;
    if (wire !== 2) return null;
    const length = pbReadVarint(bytes, pos, limit);
    if (!length || length.corrupted || length.next + length.value > limit) return null;
    return length.next + length.value;
}

function pbSetField(msg, spec, value) {
    const [name, , , repeated] = spec;
    if (repeated) (msg[name] ??= []).push(value);
    else msg[name] = value;
}

// strict: el mensaje ocupa exactamente [start, limit) (largo declarado sano).
// No strict: termina en el primer tag que no pertenece al tipo o en un campo singular repetido.
function pbParseMessage(state, type, start, limit, strict, ancestors) {
    const { bytes } = state;
    const schema = PB_SCHEMA[type];
    const msg = {};
    let pos = start;

    while (pos < limit) {
        const tag = pbReadVarint(bytes, pos, limit);
        if (!tag || tag.corrupted) {
            if (strict) return null;
            break;
        }
        const field = Math.floor(tag.value / 8);
        const wire = tag.value % 8;
        const spec = schema[field];

        if (!spec || spec[1] !== wire) {
            if (!strict) break;
            const skipped = pbSkipField(bytes, tag.next, limit, wire);
            if (skipped === null) return null;
            pos = skipped;
            continue;
        }
        if (!strict && !spec[3] && msg[spec[0]] !== undefined) break;

        const fieldResult = pbParseField(state, type, spec, tag.next, limit, msg, ancestors);
        if (!fieldResult) {
            if (strict) return null;
            break;
        }
        pbSetField(msg, spec, fieldResult.value);
        pos = fieldResult.next;
    }

    if (strict && pos !== limit) return null;
    return { msg, next: pos };
}

function pbParseField(state, type, spec, pos, limit, msg, ancestors) {
    const { bytes } = state;
    const [, wire, fieldType] = spec;

    if (wire === 0) {
        const varint = pbReadVarint(bytes, pos, limit);
        if (!varint) return null;
        if (varint.corrupted) {
            state.corrupted = true;
            msg.__corrupted = true;
        }
        return { value: varint.value, next: varint.next };
    }

    const length = pbReadVarint(bytes, pos, limit);
    if (!length) return null;
    const contentStart = length.next;
    if (length.corrupted) state.corrupted = true;

    if (fieldType === 'string' || fieldType === 'skip') {
        let end = null;
        if (!length.corrupted) {
            end = contentStart + length.value <= limit ? contentStart + length.value : null;
        } else if (fieldType === 'string') {
            end = pbResolveStringEnd(bytes, contentStart, limit, length, [type, ...ancestors], msg, spec);
        }
        if (end === null) return null;
        const value = fieldType === 'string' ? textDecoder.decode(bytes.subarray(contentStart, end)) : null;
        return { value, next: end };
    }

    if (!length.corrupted && contentStart + length.value <= limit) {
        const exact = pbParseMessage(state, fieldType, contentStart, contentStart + length.value, true, [type, ...ancestors]);
        if (exact) return { value: exact.msg, next: exact.next };
        state.corrupted = true;
    }
    const open = pbParseMessage(state, fieldType, contentStart, limit, false, [type, ...ancestors]);
    return open && open.next > contentStart ? { value: open.msg, next: open.next } : null;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function pbIsValidUtf8(bytes, start, end) {
    try {
        strictUtf8.decode(bytes.subarray(start, end));
        return true;
    } catch {
        return false;
    }
}

// Largo corrupto de un string: entre los largos posibles se elige el primero que deja un UTF-8
// válido seguido de un tag plausible (primero del mismo mensaje, después de los ancestros).
function pbResolveStringEnd(bytes, start, limit, length, types, msg, spec) {
    const maxLength = Math.min(length.hi, limit - start);
    for (const scope of [types.slice(0, 1), types]) {
        for (let size = length.lo; size <= maxLength; size += 1) {
            const end = start + size;
            if (!pbIsValidUtf8(bytes, start, end)) continue;
            if (end === limit || pbIsPlausibleTag(bytes, end, limit, scope, msg, spec)) return end;
        }
    }
    return null;
}

function pbIsPlausibleTag(bytes, pos, limit, types, msg, currentSpec) {
    const tag = pbReadVarint(bytes, pos, limit);
    if (!tag || tag.corrupted) return false;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    return types.some((type, depth) => {
        const spec = PB_SCHEMA[type][field];
        if (!spec || spec[1] !== wire) return false;
        if (depth === 0 && !spec[3] && (spec === currentSpec || msg[spec[0]] !== undefined)) return false;
        const value = pbReadVarint(bytes, tag.next, limit);
        if (!value) return false;
        return wire !== 2 || value.corrupted || value.next + value.value <= limit;
    });
}

// ─── Errores del frontend ────────────────────────────────────────────────────
// Sin KV/D1: se loguean como JSON (Workers Logs / `wrangler tail`). Rate limit en memoria del
// isolate (aproximado: cada isolate cuenta por separado), suficiente contra loops de errores.

async function handleClientErrors(request, cors) {
    if (request.method !== 'POST') {
        return errorResponse(405, 'Método no permitido', cors, { Allow: 'POST, OPTIONS' });
    }
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    if (!clientErrorAllowed(ip, Date.now())) return errorResponse(429, 'Demasiados reportes', cors, { 'Retry-After': '60' });

    const text = await readLimitedText(request, CLIENT_ERROR_MAX_BYTES);
    if (text === null) return errorResponse(413, 'Reporte demasiado grande', cors);
    let payload;
    try {
        payload = JSON.parse(text);
    } catch {
        return errorResponse(400, 'JSON inválido', cors);
    }
    const report = sanitizeClientError(payload);
    if (!report) return errorResponse(400, 'Reporte inválido', cors);

    console.log(JSON.stringify({ event: 'client-error', ...report, country: request.cf?.country || null }));
    const headers = new Headers(cors.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 204, headers });
}

function clientErrorAllowed(ip, now) {
    let hits = clientErrorHits.get(ip);
    if (!hits || now - hits.start >= CLIENT_ERROR_RATE.windowMs) {
        if (clientErrorHits.size >= CLIENT_ERROR_RATE.maxTrackedIps) clientErrorHits.clear();
        hits = { start: now, count: 0 };
        clientErrorHits.set(ip, hits);
    }
    hits.count += 1;
    return hits.count <= CLIENT_ERROR_RATE.max;
}

async function readLimitedText(request, maxBytes) {
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > maxBytes) return null;
    if (!request.body) return '';
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            reader.cancel().catch(() => {});
            return null;
        }
        chunks.push(value);
    }
    return textDecoder.decode(concatBytes(chunks));
}

function sanitizeClientError(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const text = (value, max) => (typeof value === 'string' ? value.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max) : null);
    const integer = value => (Number.isInteger(value) && value >= 0 && value < 1e7 ? value : null);
    const stripQuery = value => (value ? value.replaceAll(/[?#][^\s)'"]*/g, '') : value);
    const message = text(payload.message, 500);
    if (!message) return null;
    return {
        message,
        kind: text(payload.kind, 30),
        source: stripQuery(text(payload.source, 300)),
        line: integer(payload.line),
        col: integer(payload.col),
        stack: stripQuery(text(payload.stack, 1500)),
        url: stripQuery(text(payload.url, 300)),
        ua: text(payload.ua, 300),
        appVersion: text(payload.appVersion, 40),
        ts: Number.isFinite(payload.ts) ? Math.trunc(payload.ts) : null,
    };
}

// ─── GTFS (D1) ───────────────────────────────────────────────────────────────

function indexRouteCatalog(rows) {
    const list = (rows || []).map(row => ({
        route_id: row.route_id,
        route_short_name: String(row.route_short_name || ''),
        normToken: normalizeLineToken(row.route_short_name),
        trip_id: String(row.trip_id),
        shape_id: row.shape_id !== null && row.shape_id !== undefined ? String(row.shape_id) : '',
        trip_headsign: row.trip_headsign ?? '',
        direction_id: row.direction_id ?? null,
    }));
    const byShortName = new Map();
    const byShapeId = new Map();
    const byTripId = new Map();
    for (const item of list) {
        if (!byShortName.has(item.route_short_name)) byShortName.set(item.route_short_name, []);
        byShortName.get(item.route_short_name).push(item);
        if (item.shape_id && !byShapeId.has(item.shape_id)) byShapeId.set(item.shape_id, item);
        if (item.trip_id && !byTripId.has(item.trip_id)) {
            byTripId.set(item.trip_id, item);
            lruSet(tripMetaMemo, item.trip_id, item, MAX_TRIP_META_MEMO);
        }
    }
    return { rows: list, byShortName, byShapeId, byTripId };
}

// Catálogo compacto de ramales (1 fila por shape_id, ~2.095 filas) cacheado 24 h en Cache API + RAM.
// Usa la tabla compacta route_catalog (13.7x menos lecturas) si existe, con fallback a routes JOIN trips.
async function getRouteCatalog(request, ctx, db, version, stats) {
    syncMemoVersion(version);
    const { entry } = await getEntry(request, ctx, {
        key: `gtfs:${version}:route-catalog-v2`,
        policy: POLICY.gtfs,
        load: async () => {
            const loadStats = { rowsRead: 0 };
            const { results } = await withFeatureTable(
                'routeCatalogTable',
                () => runD1(loadStats, db.prepare(`
                    SELECT route_id, route_short_name, trip_id, shape_id, trip_headsign, direction_id
                    FROM route_catalog
                `).bind()),
                () => runD1(loadStats, db.prepare(`
                    SELECT r.route_id, r.route_short_name,
                           MIN(t.trip_id) AS trip_id, t.shape_id, t.trip_headsign, t.direction_id
                    FROM routes r
                    JOIN trips t ON t.route_id = r.route_id
                    GROUP BY t.shape_id
                `).bind())
            );
            return jsonEntry(results || [], 200, loadStats);
        },
    });
    if (stats && entry.rowsRead && (!parsedRouteCatalog || parsedRouteCatalog.storedAt !== entry.storedAt)) {
        stats.rowsRead += entry.rowsRead;
    }
    if (parsedRouteCatalog && parsedRouteCatalog.storedAt === entry.storedAt && parsedRouteCatalog.bytes === entry.body.byteLength) {
        return parsedRouteCatalog.value;
    }
    const raw = JSON.parse(textDecoder.decode(entry.body));
    const value = indexRouteCatalog(raw);
    parsedRouteCatalog = { storedAt: entry.storedAt, bytes: entry.body.byteLength, value };
    return value;
}

function resolveCanonicalTripId(shapeId, fallbackTripId) {
    const sid = shapeId !== null && shapeId !== undefined ? String(shapeId) : '';
    if (sid) {
        const hit = parsedRouteCatalog?.value?.byShapeId?.get(sid)?.trip_id;
        if (hit) return String(hit);
    }
    return String(fallbackTripId);
}

async function handleBuscarLinea(request, url, env, ctx, cors) {
    const db = getDb(env);
    if (!db) return errorResponse(500, 'Falta el binding MY_FEED en el worker.', cors);

    const linea = (url.searchParams.get('numero') || url.searchParams.get('linea') || '').trim();
    if (!linea) return textResponse(400, 'Falta linea', cors);
    if (!isValidLineName(linea)) return errorResponse(400, 'Línea inválida', cors);

    const version = gtfsVersion(env);
    syncMemoVersion(version);

    return serveCached(request, ctx, cors, {
        key: `gtfs:${version}:linea:${linea.toLowerCase()}`,
        policy: POLICY.gtfs,
        load: () => loadBuscarLinea(request, ctx, db, version, linea),
    });
}

async function loadBuscarLinea(request, ctx, db, version, linea) {
    const stats = { rowsRead: 0 };
    const catalog = await getRouteCatalog(request, ctx, db, version, stats);
    const filterCatalog = (token) => {
        const queryToken = normalizeLineToken(token);
        return catalog.rows
            .filter(row => matchesLineToken(row.normToken, queryToken))
            .map(({ route_id, route_short_name, trip_id, shape_id, trip_headsign }) => ({
                route_id, route_short_name, trip_id, shape_id, trip_headsign,
            }));
    };

    let ramales = [];
    if (catalog.rows.length > 0) {
        ramales = filterCatalog(linea);
        if (ramales.length === 0) {
            const baseDigits = normalizeLineToken(linea).match(/^\d+/)?.[0] || '';
            if (baseDigits && baseDigits !== normalizeLineToken(linea)) {
                ramales = filterCatalog(baseDigits);
            }
        }
    } else {
        const runLookup = async (token) => {
            const pattern = `${escapeLike(token)}%`;
            const { results } = await runD1(stats, db.prepare(`
                SELECT r.route_id, r.route_short_name, t.trip_id, t.shape_id, t.trip_headsign
                FROM routes r
                JOIN trips t ON t.route_id = r.route_id
                WHERE r.route_short_name LIKE ?1 ESCAPE '\\'
                GROUP BY t.shape_id
            `).bind(pattern));
            const queryToken = normalizeLineToken(token);
            return (results || []).filter(row => matchesLineToken(normalizeLineToken(row.route_short_name), queryToken));
        };
        ramales = await runLookup(linea);
        if (ramales.length === 0) {
            const baseDigits = normalizeLineToken(linea).match(/^\d+/)?.[0] || '';
            if (baseDigits && baseDigits !== normalizeLineToken(linea)) {
                ramales = await runLookup(baseDigits);
            }
        }
    }
    const shapes = await loadShapes(db, stats, ramales.map(row => row.shape_id));

    const recorridos = ramales.map(row => ({
        ...row,
        trip_headsign: fixMojibake(row.trip_headsign),
        shape: shapes.get(String(row.shape_id)) || [],
    }));
    return jsonEntry({ recorridos }, 200, stats);
}

async function handleInfoTrayecto(request, url, env, ctx, cors) {
    const db = getDb(env);
    if (!db) return errorResponse(500, 'Falta el binding MY_FEED en el worker.', cors);

    const rawTripId = (url.searchParams.get('trip_id') || url.searchParams.get('tip_id') || '').trim();
    const linea = (url.searchParams.get('linea') || '').trim();
    const directionRaw = url.searchParams.get('direction');
    const direction = directionRaw === null || directionRaw === '' ? null : Number(directionRaw);

    if (!rawTripId && !linea) return textResponse(400, 'Faltan datos', cors);
    if (rawTripId && !/^[\w\-.:]{1,64}$/.test(rawTripId)) return errorResponse(400, 'trip_id inválido', cors);
    if (linea && !isValidLineName(linea)) return errorResponse(400, 'Línea inválida', cors);
    if (direction !== null && !Number.isInteger(direction)) return errorResponse(400, 'direction inválida', cors);

    const version = gtfsVersion(env);
    syncMemoVersion(version);
    const key = `gtfs:${version}:trayecto:${rawTripId}|${linea}|${direction ?? ''}`;

    return serveCached(request, ctx, cors, {
        key,
        policy: POLICY.gtfs,
        load: async () => {
            const stats = { rowsRead: 0 };
            const routeData = await resolveTrayectoRoute(request, ctx, db, version, stats, { rawTripId, linea, direction });
            if (!routeData) return jsonEntry({ error: 'No encontrado' }, 404, stats);

            // Distintos servicios/días del mismo shape comparten exactamente shape y paradas:
            // cachear por shape_id y usar el trip canónico evita lecturas duplicadas en D1.
            const canonicalTripId = parsedRouteCatalog?.value?.byShapeId?.get(String(routeData.shape_id))?.trip_id || routeData.trip_id;
            const detailKey = routeData.shape_id
                ? `gtfs:${version}:shape-detail:${routeData.shape_id}`
                : `gtfs:${version}:trip:${routeData.trip_id}`;
            const tripEntry = await getEntry(request, ctx, {
                key: detailKey,
                policy: POLICY.gtfs,
                load: () => loadTripDetail(db, routeData, canonicalTripId),
            });
            return { ...tripEntry.entry, storedAt: Date.now(), rowsRead: stats.rowsRead + (tripEntry.entry.rowsRead || 0) };
        },
    });
}

async function handleParadasCercanas(request, url, env, ctx, cors) {
    const db = getDb(env);
    if (!db) return errorResponse(500, 'Falta el binding MY_FEED en el worker.', cors);

    const rawLat = url.searchParams.get('lat');
    const rawLon = url.searchParams.get('lon');
    const lat = rawLat !== null && rawLat.trim() !== '' ? Number(rawLat) : Number.NaN;
    const lon = rawLon !== null && rawLon.trim() !== '' ? Number(rawLon) : Number.NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return errorResponse(400, 'Faltan coordenadas válidas (lat, lon).', cors);
    }

    const rawRadius = Number(url.searchParams.get('radius'));
    const radiusMeters = Number.isFinite(rawRadius)
        ? Math.min(1500, Math.max(200, Math.round(rawRadius / 100) * 100))
        : 500;
    const keyLat = (Math.round(lat * 1000) / 1000).toFixed(3);
    const keyLon = (Math.round(lon * 1000) / 1000).toFixed(3);
    const version = gtfsVersion(env);
    syncMemoVersion(version);

    return serveCached(request, ctx, cors, {
        key: `gtfs:${version}:nearby-stops-v2:${keyLat},${keyLon}:${radiusMeters}`,
        policy: POLICY.gtfs,
        load: () => loadNearbyBusStops(request, ctx, db, version, { lat, lon }, radiusMeters),
    });
}

const NEARBY_STOPS_MAX_FETCH = 600;
const NEARBY_STOPS_MAX_ENRICH = 150;
const NEARBY_BEARING_FALLBACK_MAX_TRIPS = 12;

function cleanBusHeadsign(rawHeadsign) {
    let text = fixMojibake(String(rawHeadsign || '')).replaceAll(/\s+/g, ' ').trim();
    if (!text) return '';
    // Quita prefijos de ramal típicos del GTFS del GCBA ("C - Estación Vicente López", "A - a Constitución").
    text = text.replace(/^(?:ramal\s+)?[a-z0-9]{1,3}\s*[-–:]\s+/i, '').trim();
    text = text.replace(/^(?:hacia|hasta|a)\s+/i, '').trim();
    if (!text) return '';
    if (text === text.toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(text)) {
        const lowerWords = new Set(['a', 'al', 'de', 'del', 'el', 'en', 'la', 'las', 'los', 'por', 'y']);
        text = text.toLowerCase().split(' ').map((word, index) => {
            if (!word) return word;
            if (index > 0 && lowerWords.has(word)) return word;
            return word[0].toUpperCase() + word.slice(1);
        }).join(' ');
    }
    return text;
}

function isCrypticHeadsign(label) {
    // Ej. "Alto A", "Bajo C", "R1" son códigos internos de ramal; se priorizan destinos reales si existen.
    return /^(?:alto|bajo)\s+[a-z0-9]{1,2}$/i.test(label) || label.length <= 2;
}

function normalizeDestinationKey(label) {
    return String(label || '')
        .normalize('NFD')
        .replaceAll(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, ' ')
        .trim();
}

function bearingDegrees(from, to) {
    const rad = value => value * Math.PI / 180;
    const lat1 = rad(from.lat);
    const lat2 = rad(to.lat);
    const dLon = rad(to.lon - from.lon);
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    if (x === 0 && y === 0) return null;
    return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

function addBearingSample(vectorsByStopId, stopId, from, to, weight = 1) {
    if (!from || !to) return false;
    const dist = distanceMeters(from, to);
    if (!Number.isFinite(dist) || dist < 15 || dist > 1800) return false;
    const deg = bearingDegrees(from, to);
    if (deg === null) return false;
    const rad = deg * Math.PI / 180;
    let acc = vectorsByStopId.get(stopId);
    if (!acc) {
        acc = { sin: 0, cos: 0, weight: 0 };
        vectorsByStopId.set(stopId, acc);
    }
    acc.sin += Math.sin(rad) * weight;
    acc.cos += Math.cos(rad) * weight;
    acc.weight += weight;
    return true;
}

function finalizeStopBearing(acc) {
    if (!acc || acc.weight <= 0) return null;
    const coherence = Math.hypot(acc.sin, acc.cos) / acc.weight;
    if (coherence < 0.45) return null;
    return Math.round(((Math.atan2(acc.sin, acc.cos) * 180 / Math.PI) + 360) % 360) % 360;
}

function serializeStopDestinations(byBaseLine) {
    if (!byBaseLine || byBaseLine.size === 0) return {};
    const result = {};
    for (const [baseLine, entries] of byBaseLine) {
        const ranked = [...entries.values()].sort((a, b) => {
            if (a.cryptic !== b.cryptic) return a.cryptic ? 1 : -1;
            if (b.count !== a.count) return b.count - a.count;
            return a.label.localeCompare(b.label, 'es');
        });
        const nonCryptic = ranked.filter(item => !item.cryptic);
        const picked = (nonCryptic.length > 0 ? nonCryptic : ranked)
            .slice(0, 2)
            .map(item => item.label);
        if (picked.length > 0) result[baseLine] = picked;
    }
    return result;
}

async function loadNearbyBusStops(request, ctx, db, version, center, radiusMeters) {
    const stats = { rowsRead: 0 };
    const latDelta = radiusMeters / 111_320;
    const lonDelta = radiusMeters / (111_320 * Math.max(Math.cos(center.lat * Math.PI / 180), 0.2));

    const stopsRes = await runD1(stats, db.prepare(`
        SELECT stop_id, stop_name, stop_lat AS lat, stop_lon AS lon
        FROM stops
        WHERE stop_lat BETWEEN ?1 AND ?2 AND stop_lon BETWEEN ?3 AND ?4
        LIMIT ${NEARBY_STOPS_MAX_FETCH}
    `).bind(
        center.lat - latDelta,
        center.lat + latDelta,
        center.lon - lonDelta,
        center.lon + lonDelta
    ));

    const inRadius = (stopsRes.results || [])
        .map(stop => ({
            id: String(stop.stop_id),
            name: fixMojibake(stop.stop_name || 'Parada'),
            lat: Number(stop.lat),
            lon: Number(stop.lon),
            distance: Math.round(distanceMeters(center, stop)),
        }))
        .filter(stop => Number.isFinite(stop.lat) && Number.isFinite(stop.lon) && stop.distance <= radiusMeters)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, NEARBY_STOPS_MAX_ENRICH);

    if (inRadius.length === 0) {
        return jsonEntry({ stops: [] }, 200, stats);
    }

    const stopById = new Map(inRadius.map(stop => [stop.id, stop]));
    const stopIds = inRadius.map(stop => stop.id);
    const linesByStopId = new Map();
    const destinationsByStopId = new Map();
    const tripVisits = new Map();
    const sampleTripByStopId = new Map();

    // Si existe canonical_stop_times (1 trip canónico por shape) y tenemos catálogo,
    // evitamos JOIN trips JOIN routes y leemos ~15x menos filas.
    let catalogByTripId = parsedRouteCatalog?.value?.byTripId || null;
    for (let i = 0; i < stopIds.length; i += D1_MAX_PARAMS) {
        const chunk = stopIds.slice(i, i + D1_MAX_PARAMS);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        let rows;
        if (d1Features.canonicalStopTimes !== false) {
            try {
                const rawRes = await runD1(stats, db.prepare(`
                    SELECT stop_id, trip_id, stop_sequence
                    FROM canonical_stop_times
                    WHERE stop_id IN (${placeholders})
                `).bind(...chunk));
                const rawRows = rawRes.results || [];
                if (rawRows.length > 0 || d1Features.canonicalStopTimes === true) {
                    if (!catalogByTripId) {
                        const catalog = await getRouteCatalog(request, ctx, db, version, stats);
                        catalogByTripId = catalog.byTripId;
                    }
                    if (catalogByTripId && catalogByTripId.size > 0) {
                        d1Features.canonicalStopTimes = true;
                        rows = rawRows.map(row => {
                            const meta = catalogByTripId.get(String(row.trip_id));
                            return meta ? { ...row, route_short_name: meta.route_short_name, trip_headsign: meta.trip_headsign } : null;
                        }).filter(Boolean);
                    }
                }
            } catch (error) {
                if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
                d1Features.canonicalStopTimes = false;
            }
        }
        if (rows === undefined) {
            const linesRes = await runD1(stats, db.prepare(`
                SELECT st.stop_id, st.trip_id, st.stop_sequence,
                       r.route_short_name, t.trip_headsign
                FROM stop_times st
                JOIN trips t ON t.trip_id = st.trip_id
                JOIN routes r ON r.route_id = t.route_id
                WHERE st.stop_id IN (${placeholders})
            `).bind(...chunk));
            rows = linesRes.results || [];
        }

        for (const row of rows) {
            const stopId = String(row.stop_id);
            const shortName = fixMojibake(String(row.route_short_name || '').trim());
            if (!shortName) continue;

            if (!linesByStopId.has(stopId)) linesByStopId.set(stopId, new Set());
            linesByStopId.get(stopId).add(shortName);

            const headsign = cleanBusHeadsign(row.trip_headsign);
            if (headsign) {
                const baseLine = baseBusLineKey(shortName);
                const destKey = normalizeDestinationKey(headsign);
                if (baseLine && destKey) {
                    let byBaseLine = destinationsByStopId.get(stopId);
                    if (!byBaseLine) {
                        byBaseLine = new Map();
                        destinationsByStopId.set(stopId, byBaseLine);
                    }
                    let entries = byBaseLine.get(baseLine);
                    if (!entries) {
                        entries = new Map();
                        byBaseLine.set(baseLine, entries);
                    }
                    const existing = entries.get(destKey);
                    if (existing) {
                        existing.count += 1;
                    } else {
                        entries.set(destKey, {
                            label: headsign,
                            count: 1,
                            cryptic: isCrypticHeadsign(headsign),
                        });
                    }
                }
            }

            const tripId = row.trip_id !== null && row.trip_id !== undefined ? String(row.trip_id) : '';
            const seq = Number(row.stop_sequence);
            if (tripId && Number.isFinite(seq)) {
                if (!sampleTripByStopId.has(stopId)) sampleTripByStopId.set(stopId, tripId);
                let visits = tripVisits.get(tripId);
                if (!visits) {
                    visits = [];
                    tripVisits.set(tripId, visits);
                }
                visits.push({ stopId, seq });
            }
        }
    }

    // Estima el rumbo de cada parada con las paradas contiguas del mismo trip ya presentes en el radio.
    const bearingVectors = new Map();
    for (const visits of tripVisits.values()) {
        if (visits.length < 2) continue;
        visits.sort((a, b) => a.seq - b.seq);
        for (let i = 0; i < visits.length; i += 1) {
            const current = stopById.get(visits[i].stopId);
            if (!current) continue;
            let oriented = false;
            for (let j = i + 1; j < visits.length; j += 1) {
                const seqGap = visits[j].seq - visits[i].seq;
                if (seqGap <= 0) continue;
                const next = stopById.get(visits[j].stopId);
                if (addBearingSample(bearingVectors, visits[i].stopId, current, next, seqGap === 1 ? 2 : 1)) {
                    oriented = true;
                    break;
                }
            }
            if (!oriented) {
                for (let j = i - 1; j >= 0; j -= 1) {
                    const seqGap = visits[i].seq - visits[j].seq;
                    if (seqGap <= 0) continue;
                    const prev = stopById.get(visits[j].stopId);
                    if (addBearingSample(bearingVectors, visits[i].stopId, prev, current, seqGap === 1 ? 2 : 1)) {
                        break;
                    }
                }
            }
        }
    }

    // Para paradas en el borde del radio sin vecina en el mismo trip, consulta 1 trip representativo.
    const unorientedStops = inRadius.filter(stop =>
        linesByStopId.has(stop.id) && !bearingVectors.has(stop.id) && sampleTripByStopId.has(stop.id)
    );
    if (unorientedStops.length > 0) {
        const fallbackTripIds = [...new Set(unorientedStops.map(stop => sampleTripByStopId.get(stop.id)))]
            .slice(0, NEARBY_BEARING_FALLBACK_MAX_TRIPS);
        if (fallbackTripIds.length > 0) {
            const tripStops = await loadStopsForTrips(db, stats, fallbackTripIds);
            const stopsByTrip = new Map();
            for (const row of tripStops) {
                if (!stopsByTrip.has(row.trip_id)) stopsByTrip.set(row.trip_id, []);
                stopsByTrip.get(row.trip_id).push(row);
            }
            for (const stop of unorientedStops) {
                const list = stopsByTrip.get(sampleTripByStopId.get(stop.id));
                if (!list || list.length < 2) continue;
                const idx = list.findIndex(item => String(item.stop_id) === stop.id);
                if (idx < 0) continue;
                let oriented = false;
                for (let j = idx + 1; j < list.length; j += 1) {
                    if (addBearingSample(bearingVectors, stop.id, list[idx], list[j], 2)) {
                        oriented = true;
                        break;
                    }
                }
                if (!oriented) {
                    for (let j = idx - 1; j >= 0; j -= 1) {
                        if (addBearingSample(bearingVectors, stop.id, list[j], list[idx], 2)) break;
                    }
                }
            }
        }
    }

    const stops = inRadius
        .map(stop => ({
            ...stop,
            bearing: finalizeStopBearing(bearingVectors.get(stop.id)),
            lines: [...(linesByStopId.get(stop.id) || [])],
            destinations: serializeStopDestinations(destinationsByStopId.get(stop.id)),
        }))
        .filter(stop => stop.lines.length > 0);

    return jsonEntry({ stops }, 200, stats);
}

async function handlePlanificarColectivo(request, url, env, ctx, cors) {
    const db = getDb(env);
    if (!db) return errorResponse(500, 'Falta el binding MY_FEED en el worker.', cors);

    const origin = readCoordinates(url.searchParams, 'origin');
    const destination = readCoordinates(url.searchParams, 'destination');
    if (!origin || !destination) {
        return errorResponse(400, 'Faltan coordenadas válidas de origen o destino.', cors);
    }

    const maxWalkMeters = readMaxWalkMeters(url.searchParams);
    // Grilla de ~55 m (0.0005°): colapsa el drift GPS y multiplica los cache HITs sin perder paradas.
    const rounded = point => ({
        lat: Math.round(point.lat * 2000) / 2000,
        lon: Math.round(point.lon * 2000) / 2000,
    });
    const originKey = rounded(origin);
    const destinationKey = rounded(destination);
    const version = gtfsVersion(env);
    syncMemoVersion(version);

    return serveCached(request, ctx, cors, {
        key: `gtfs:${version}:bus-route-v20:${originKey.lat},${originKey.lon}:${destinationKey.lat},${destinationKey.lon}:w${maxWalkMeters}`,
        policy: POLICY.gtfsRoute,
        load: () => loadBusRouteOptions(request, ctx, db, version, origin, destination, maxWalkMeters),
    });
}

function readMaxWalkMeters(searchParams) {
    const raw = searchParams.get('max_walk');
    if (raw === null || raw.trim() === '') return 1000;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 1000;
    // Acotado a múltiplos de 500 m entre 5 y 30 cuadras para maximizar cache hits.
    const clamped = Math.min(3000, Math.max(500, Math.round(parsed / 500) * 500));
    return clamped;
}

function readCoordinates(searchParams, prefix) {
    const rawLat = searchParams.get(`${prefix}_lat`);
    const rawLon = searchParams.get(`${prefix}_lon`);
    if (rawLat === null || rawLon === null || rawLat.trim() === '' || rawLon.trim() === '') return null;
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat, lon };
}

const BUS_SERVICE_TYPE_RULES = [
    { re: /\bsemir+[aá]pid[oa]\b/i, label: 'Semirrápido' },
    { re: /\br[aá]pid[oa]\b/i, label: 'Rápido' },
    { re: /\bexpres[oa]\b|\bexpress\b/i, label: 'Expreso' },
    { re: /\bdiferencial\b/i, label: 'Diferencial' },
];

function normalizePlaceLabel(raw) {
    let text = fixMojibake(String(raw || '')).replace(/\s+/g, ' ').trim();
    if (!text) return '';
    text = text
        .replace(/\bTerm\.\s*[OÓ]mnibus\s+(?:de\s+)?/gi, '')
        .replace(/\bZarate\b/gi, 'Zárate')
        .replace(/\bLujan\b/gi, 'Luján')
        .replace(/\bRincon de Milberg\b/gi, 'Rincón de Milberg')
        .replace(/\bVicente Lopez\b/gi, 'Vicente López')
        .replace(/\bEst\.\s*Bulogne\b/gi, 'Est. Boulogne')
        .replace(/\bGarin\b/gi, 'Garín')
        .replace(/\bAv\.\s*Sir\s+A\.\s*Fleming\b/gi, 'Av. Fleming')
        .replace(/\bBoul\.\s*Sur\s*Mer\b/gi, 'Boulogne Sur Mer')
        .replace(/\s+/g, ' ')
        .trim();
    text = text.replace(/^[-–:,\s]+|[-–:,\s]+$/g, '').trim();
    if (text && text === text.toLowerCase()) {
        text = text.replace(/\b\p{L}/gu, ch => ch.toUpperCase());
    }
    return text;
}

function canonicalDestKey(label) {
    return String(label || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/^(?:est\.|estacion)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function detectBusServiceType(headsign, routeDesc) {
    const combined = `${fixMojibake(headsign || '')} ${fixMojibake(routeDesc || '')}`;
    for (const rule of BUS_SERVICE_TYPE_RULES) {
        if (rule.re.test(combined)) return rule.label;
    }
    return '';
}

function normalizeViaClause(rawVia) {
    let text = normalizePlaceLabel(rawVia);
    if (!text) return '';
    text = text
        .replace(/^x\s+/i, '')
        .replace(/\bAutop\.\s*y\s*Acc\.\s*Norte\b/gi, 'Panamericana')
        .replace(/\bAcc\.\s*Norte\b/gi, 'Panamericana')
        .replace(/\bAutop\.(?=\s|$)/gi, 'Autopista')
        .replace(/\bAu\.\s*Palazzo\b/gi, 'Au. Palazzo')
        .replace(/\bPto\.\s*Moreno\b/gi, 'Perito Moreno')
        .replace(/\bAv\.\s*Int\.\s*Cantilo\b/gi, 'Cantilo')
        .replace(/\bCno\.\s*del\s*Buen\s*Ayre\b/gi, 'Buen Ayre')
        .replace(/\bEst\.\s*Garín\b/gi, 'Garín')
        .replace(/\s+y\s+Bajo\s+Tigre\b/gi, '')
        .replace(/\s+y\s+Alto\s+Tigre\b/gi, '')
        .replace(/\s+y\s+B\.\s*Sur\b/gi, '')
        .replace(/\s+y\s+Boulogne\s+Sur\s+Mer\b/gi, '')
        .replace(/\s+y\s+Panamericana\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text || text.length < 2) return '';
    if (text.length > 32) {
        text = text.split(/\s+y\s+/i)[0].trim();
    }
    return text ? `x ${text}` : '';
}

function parseBusBranchDescription({ routeShortName = '', headsign = '', routeDesc = '', directionId = null } = {}) {
    const cleanHead = fixMojibake(String(headsign || '')).replace(/\s+/g, ' ').trim();
    const cleanDesc = fixMojibake(String(routeDesc || '')).replace(/\s+/g, ' ').trim();
    const serviceType = detectBusServiceType(cleanHead, cleanDesc);

    // 1. Extraer destino desde route_desc ("J - Barracas x Autop. - Rincón de Milberg")
    let descDest = '';
    let descVia = '';
    if (cleanDesc) {
        let d = cleanDesc
            .replace(/^(?:Ramal\s+)?[A-ZÑ0-9]{1,4}\s*[-–:]\s*/i, '')
            .replace(/^(?:Expreso|Semir+[aá]pid[oa]|R[aá]pid[oa]|Diferencial)(?:\s+x\s+[^-]+)?\s*[-–:]\s*/i, '')
            .trim();
        // Separar por " - " (el formato oficial GTFS AMBA: Origen [x via] - [intermedios -] Destino [x via])
        const segments = d.split(/\s+-\s+/).map(s => s.trim()).filter(Boolean);
        for (const seg of segments) {
            const mVia = seg.match(/\bx\s+(.+)$/i);
            if (mVia && !descVia) descVia = normalizeViaClause(mVia[1]);
        }
        if (segments.length >= 2) {
            const rawTarget = directionId === 1 ? segments[0] : segments[segments.length - 1];
            descDest = normalizePlaceLabel(rawTarget.replace(/\s+x\s+.+$/i, ''));
        } else if (segments.length === 1) {
            // Formato alternativo "Est. BsAs x La Lucila A Int. Cnel. Ávalos"
            const partsA = segments[0].split(/\s+[aA]\s+/);
            if (partsA.length >= 2) {
                const rawTarget = directionId === 1 ? partsA[0] : partsA[partsA.length - 1];
                descDest = normalizePlaceLabel(rawTarget.replace(/\s+x\s+.+$/i, ''));
            }
        }
    }

    // 2. Extraer destino y vía desde trip_headsign
    let headDest = '';
    let headVia = '';
    let isShortTurn = false;
    if (cleanHead) {
        let h = cleanHead
            .replace(/^(?:Ramal\s+)?[A-ZÑ0-9]{1,3}\s*[-–:]\s*/i, '')
            .replace(/^R\d+\s+/i, '')
            .replace(/^\d+\s+(?=(?:a|hacia|x)\b)/i, '')
            .replace(/\b(?:Expreso|Semir+[aá]pid[oa]|R[aá]pid[oa]|Diferencial)\b/gi, '')
            .replace(/[-–]?\s*\b(?:IDA|VUELTA)\b/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (/^hasta\s+/i.test(h)) {
            isShortTurn = true;
            h = h.replace(/^hasta\s+/i, '').trim();
        }
        // "x La Lucila a Int. Cnel. Ávalos"
        const viaBeforeA = h.match(/^x\s+(.+?)\s+(?:a|hacia)\s+(.+)$/i);
        if (viaBeforeA) {
            headVia = normalizeViaClause(viaBeforeA[1]);
            headDest = normalizePlaceLabel(viaBeforeA[2]);
        } else {
            h = h.replace(/^(?:a|hacia)\s+/i, '').trim();
            // "x Autop. Mercedes Palermo" -> detectar prefijo "x <token>"
            const leadingVia = h.match(/^x\s+(Autop\.|Ruta\s+\d+|Roca|colectora|Av\.\s*\S+)\s+(.+)$/i);
            if (leadingVia) {
                headVia = normalizeViaClause(leadingVia[1]);
                headDest = normalizePlaceLabel(leadingVia[2]);
            } else {
                const trailingVia = h.match(/^(.+?)\s+x\s+(.+)$/i);
                if (trailingVia) {
                    headDest = normalizePlaceLabel(trailingVia[1]);
                    headVia = normalizeViaClause(trailingVia[2]);
                } else {
                    headDest = normalizePlaceLabel(h);
                }
            }
        }
    }

    // 3. Elegir el destino más claro para el pasajero
    const isCrypticHead = !headDest
        || /^(?:panamericana(?:\s+[a-zñ])?|alto(?:\s+[a-zñ])?|bajo(?:\s+[a-zñ])?|com[uú]n)$/i.test(headDest);
    const normLow = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const descCore = canonicalDestKey(descDest);
    const headCore = normLow(headDest);
    const headHasOriginAndDest = Boolean(
        descDest && headDest && descCore
        && headCore.length > descCore.length + 2
        && headCore.includes(descCore)
    );

    let destination = '';
    if (isShortTurn && headDest) {
        destination = headDest;
    } else if (descDest && (isCrypticHead || headHasOriginAndDest)) {
        destination = descDest;
    } else {
        destination = headDest || descDest || formatBusShortName(routeShortName);
    }

    // Si headsign decía "Panamericana" pero usamos descDest ("Rincón de Milberg"), conservar la pista de Panamericana
    let via = headVia || descVia;
    if (!via && /\bpanamericana\b/i.test(cleanHead) && !/\bpanamericana\b/i.test(destination)) {
        via = 'x Panamericana';
    }
    if (via && normLow(destination).includes(normLow(via.replace(/^x\s+/i, '')))) {
        via = '';
    }

    return {
        destination,
        serviceType,
        via,
    };
}

function summarizeBusBranches(branchList) {
    if (!Array.isArray(branchList) || branchList.length === 0) {
        return { destinations: [], serviceTypes: [], hasCommon: true, destinationSummary: '' };
    }
    const destSeen = new Map();
    const serviceTypesSet = new Set();
    let hasCommon = false;
    for (const b of branchList) {
        const dest = String(b.destination || '').trim();
        if (dest) {
            const key = canonicalDestKey(dest);
            const prev = destSeen.get(key);
            // Preferir la variante más concisa si ambas representan el mismo destino (ej. "Escobar" sobre "Est. Escobar")
            if (!prev || (prev.length > dest.length && /^est\./i.test(prev))) {
                destSeen.set(key, dest);
            }
        }
        if (b.serviceType) {
            serviceTypesSet.add(b.serviceType);
        } else {
            hasCommon = true;
        }
    }
    const destinations = [...destSeen.values()];
    const serviceTypes = [...serviceTypesSet];
    const destinationSummary = destinations.length <= 3
        ? destinations.join(' · ')
        : `${destinations.slice(0, 3).join(' · ')} +${destinations.length - 3}`;
    return { destinations, serviceTypes, hasCommon, destinationSummary };
}

function formatBusShortName(shortName) {
    const clean = fixMojibake(String(shortName || '')).trim();
    return clean.replace(/^(\d{1,4})\s*ENIE\b/i, '$1Ñ');
}

function extractBusBranchCode(shortName) {
    const clean = formatBusShortName(shortName).toUpperCase();
    const match = clean.match(/^\d{1,4}\s*([A-ZÑ][A-ZÑ0-9]{0,5})$/);
    return match ? match[1] : '';
}

function baseBusLineKey(shortName) {
    const clean = formatBusShortName(shortName).toUpperCase();
    const digits = clean.replace(/[^0-9]/g, '');
    return digits || clean;
}

function makeGeoBounds(point, radiusMeters) {
    const latDelta = radiusMeters / 111_320;
    const lonDelta = radiusMeters / (111_320 * Math.max(Math.cos(point.lat * Math.PI / 180), 0.2));
    return {
        minLat: point.lat - latDelta,
        maxLat: point.lat + latDelta,
        minLon: point.lon - lonDelta,
        maxLon: point.lon + lonDelta,
    };
}

async function loadTripMetadata(db, stats, tripIds) {
    const byId = new Map();
    const missing = [];
    const catalogByTripId = parsedRouteCatalog?.value?.byTripId;
    for (const rawId of tripIds || []) {
        const id = String(rawId);
        if (byId.has(id)) continue;
        const cached = lruGet(tripMetaMemo, id);
        const fromCat = !cached ? catalogByTripId?.get(id) : null;
        if (cached) {
            byId.set(id, cached);
        } else if (fromCat && fromCat.route_desc !== undefined) {
            byId.set(id, fromCat);
        } else {
            missing.push(id);
        }
    }
    for (let i = 0; i < missing.length; i += D1_MAX_PARAMS) {
        const chunk = missing.slice(i, i + D1_MAX_PARAMS);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        const rows = await runD1(stats, db.prepare(`
            SELECT t.trip_id, t.shape_id, t.trip_headsign, t.direction_id, r.route_short_name, r.route_desc
            FROM trips t
            JOIN routes r ON r.route_id = t.route_id
            WHERE t.trip_id IN (${placeholders})
        `).bind(...chunk));
        for (const row of rows.results || []) {
            const id = String(row.trip_id);
            byId.set(id, row);
            lruSet(tripMetaMemo, id, row, MAX_TRIP_META_MEMO);
        }
    }
    return byId;
}

// Busca colectivos directos en anillos concéntricos (500 m -> 1 km -> maxWalk) sin re-leer
// paradas del anillo anterior y conservando los datos para reutilizarlos si hace falta transbordo.
async function findDirectBusRoutes(db, stats, origin, destination, maxWalkMeters = 1000) {
    const rings = [];
    const addRing = radius => {
        const clamped = Math.min(maxWalkMeters, radius);
        if (clamped >= 500 && !rings.includes(clamped)) rings.push(clamped);
    };
    addRing(500);
    if (maxWalkMeters > 500) addRing(1000);
    if (maxWalkMeters > 1000) addRing(Math.min(maxWalkMeters, 2000));
    if (maxWalkMeters > 2000) addRing(maxWalkMeters);

    let bestByBaseLine = new Map();
    let scannedRadius = 0;
    let prevOriginBounds = null;
    let prevDestBounds = null;
    const originByTrip = new Map();
    const destByTrip = new Map();
    const seenOriginTripStop = new Set();
    const seenDestTripStop = new Set();
    const originStopsMap = new Map();
    const destStopsMap = new Map();
    const originStopTrips = new Map();
    const destStopTrips = new Map();

    const queryRing = (tableName, originBounds, destBounds) => {
        if (!prevOriginBounds) {
            return runD1(stats, db.prepare(`
                SELECT st.trip_id, st.stop_id, st.stop_sequence,
                       s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon, 'o' AS side
                FROM stops s
                JOIN ${tableName} st ON st.stop_id = s.stop_id
                WHERE s.stop_lat BETWEEN ?1 AND ?2 AND s.stop_lon BETWEEN ?3 AND ?4
                UNION ALL
                SELECT st.trip_id, st.stop_id, st.stop_sequence,
                       s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon, 'd' AS side
                FROM stops s
                JOIN ${tableName} st ON st.stop_id = s.stop_id
                WHERE s.stop_lat BETWEEN ?5 AND ?6 AND s.stop_lon BETWEEN ?7 AND ?8
            `).bind(
                originBounds.minLat, originBounds.maxLat, originBounds.minLon, originBounds.maxLon,
                destBounds.minLat, destBounds.maxLat, destBounds.minLon, destBounds.maxLon
            ));
        }
        return runD1(stats, db.prepare(`
            SELECT st.trip_id, st.stop_id, st.stop_sequence,
                   s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon, 'o' AS side
            FROM stops s
            JOIN ${tableName} st ON st.stop_id = s.stop_id
            WHERE s.stop_lat BETWEEN ?1 AND ?2 AND s.stop_lon BETWEEN ?3 AND ?4
              AND NOT (s.stop_lat BETWEEN ?9 AND ?10 AND s.stop_lon BETWEEN ?11 AND ?12)
            UNION ALL
            SELECT st.trip_id, st.stop_id, st.stop_sequence,
                   s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon, 'd' AS side
            FROM stops s
            JOIN ${tableName} st ON st.stop_id = s.stop_id
            WHERE s.stop_lat BETWEEN ?5 AND ?6 AND s.stop_lon BETWEEN ?7 AND ?8
              AND NOT (s.stop_lat BETWEEN ?13 AND ?14 AND s.stop_lon BETWEEN ?15 AND ?16)
        `).bind(
            originBounds.minLat, originBounds.maxLat, originBounds.minLon, originBounds.maxLon,
            destBounds.minLat, destBounds.maxLat, destBounds.minLon, destBounds.maxLon,
            prevOriginBounds.minLat, prevOriginBounds.maxLat, prevOriginBounds.minLon, prevOriginBounds.maxLon,
            prevDestBounds.minLat, prevDestBounds.maxLat, prevDestBounds.minLon, prevDestBounds.maxLon
        ));
    };

    for (const ringRadius of rings) {
        const originBounds = makeGeoBounds(origin, ringRadius);
        const destBounds = makeGeoBounds(destination, ringRadius);
        const rows = await withFeatureTable(
            'canonicalStopTimes',
            () => queryRing('canonical_stop_times', originBounds, destBounds),
            () => queryRing('stop_times', originBounds, destBounds)
        );
        scannedRadius = ringRadius;
        prevOriginBounds = originBounds;
        prevDestBounds = destBounds;

        for (const row of rows.results || []) {
            const isOrigin = row.side === 'o';
            const point = isOrigin ? origin : destination;
            const distance = distanceMeters(point, row);
            if (!Number.isFinite(distance) || distance > ringRadius) continue;
            const stopId = String(row.stop_id);
            const tripId = String(row.trip_id);
            const stopSeq = Number(row.stop_sequence);
            const dedupeSet = isOrigin ? seenOriginTripStop : seenDestTripStop;
            const tsKey = `${tripId}|${stopId}|${stopSeq}`;
            if (dedupeSet.has(tsKey)) continue;
            dedupeSet.add(tsKey);

            const cleanName = fixMojibake(row.stop_name);
            const lat = Number(row.lat);
            const lon = Number(row.lon);
            const entry = {
                stop_id: stopId,
                stop_sequence: stopSeq,
                name: cleanName,
                lat,
                lon,
                distance,
            };
            const map = isOrigin ? originByTrip : destByTrip;
            if (!map.has(tripId)) map.set(tripId, []);
            map.get(tripId).push(entry);

            const stopsMap = isOrigin ? originStopsMap : destStopsMap;
            if (!stopsMap.has(stopId)) {
                stopsMap.set(stopId, { stop_id: stopId, stop_name: row.stop_name, name: cleanName, lat, lon, distance });
            }
            const stopTrips = isOrigin ? originStopTrips : destStopTrips;
            if (!stopTrips.has(stopId)) stopTrips.set(stopId, []);
            stopTrips.get(stopId).push({ trip_id: tripId, stop_id: stopId, stop_sequence: stopSeq });
        }

        const matchedTrips = [];
        const softMatchedTrips = [];
        const softMaxAirWalk = Math.round(maxWalkMeters * 1.3);
        for (const [tripId, oList] of originByTrip) {
            const dList = destByTrip.get(tripId);
            if (!dList) continue;
            let bestPair = null;
            let bestSoftPair = null;
            for (const boardStop of oList) {
                if (boardStop.distance > maxWalkMeters) continue;
                for (const alightStop of dList) {
                    if (alightStop.distance > maxWalkMeters) continue;
                    if (alightStop.stop_sequence <= boardStop.stop_sequence) continue;
                    const totalAirWalk = boardStop.distance + alightStop.distance;
                    if (totalAirWalk > softMaxAirWalk) continue;
                    const isSoft = totalAirWalk > maxWalkMeters;
                    const estimatedBusDistance = Math.max(distanceMeters(boardStop, alightStop) * 1.3, 300);
                    const walkToStopMeters = Math.round(boardStop.distance * 1.25);
                    const walkFromStopMeters = Math.round(alightStop.distance * 1.25);
                    const walkToStopMinutes = Math.ceil(walkToStopMeters / 80);
                    const walkFromStopMinutes = Math.ceil(walkFromStopMeters / 80);
                    const busMinutes = estimateBusRideByStopsAndDistance(estimatedBusDistance, null);
                    const estimatedDuration = walkToStopMinutes + 5 + busMinutes + walkFromStopMinutes;
                    const softPenalty = isSoft ? ((totalAirWalk - maxWalkMeters) / 100) * 2.5 : 0;
                    const rankingScore = estimatedDuration + ((walkToStopMeters + walkFromStopMeters) / 100) * 1.2 + softPenalty;
                    const pair = {
                        tripId,
                        boardStop,
                        alightStop,
                        totalAirWalk,
                        walkToStopMeters,
                        walkFromStopMeters,
                        walkToStopMinutes,
                        walkFromStopMinutes,
                        busMinutes,
                        estimatedDuration,
                        rankingScore,
                        softWalk: isSoft,
                    };
                    if (!isSoft) {
                        if (!bestPair || rankingScore < bestPair.rankingScore
                            || (rankingScore === bestPair.rankingScore && totalAirWalk < bestPair.totalAirWalk)) {
                            bestPair = pair;
                        }
                    } else if (!bestSoftPair || rankingScore < bestSoftPair.rankingScore
                        || (rankingScore === bestSoftPair.rankingScore && totalAirWalk < bestSoftPair.totalAirWalk)) {
                        bestSoftPair = pair;
                    }
                }
            }
            if (bestPair) matchedTrips.push(bestPair);
            else if (bestSoftPair) softMatchedTrips.push(bestSoftPair);
        }

        const hasStrictMatches = matchedTrips.length > 0;
        const effectiveMatchedTrips = hasStrictMatches
            ? matchedTrips.concat(softMatchedTrips)
            : softMatchedTrips;

        if (effectiveMatchedTrips.length > 0) {
            effectiveMatchedTrips.sort((a, b) => Number(!!a.softWalk) - Number(!!b.softWalk) || a.rankingScore - b.rankingScore || a.totalAirWalk - b.totalAirWalk);
            // Con canonical_stop_times cada tripId ya corresponde a un shape_id único; no agrupar por
            // (board, alight, seq) para no perder ramales distintos que comparten las mismas paradas (ej. 60J/60K/60Q).
            const uniqueMatchedTrips = [];
            const seenTripIds = new Set();
            const seenStopPairs = new Set();
            const dedupeByStopPair = d1Features.canonicalStopTimes === false && effectiveMatchedTrips.length > 120;
            for (const item of effectiveMatchedTrips) {
                const tid = String(item.tripId);
                if (seenTripIds.has(tid)) continue;
                seenTripIds.add(tid);
                if (dedupeByStopPair) {
                    const pairSig = `${item.boardStop.stop_id}|${item.alightStop.stop_id}|${item.boardStop.stop_sequence}|${item.alightStop.stop_sequence}`;
                    if (seenStopPairs.has(pairSig)) continue;
                    seenStopPairs.add(pairSig);
                }
                uniqueMatchedTrips.push(item);
                if (uniqueMatchedTrips.length >= 160) break;
            }
            const metaByTrip = await loadTripMetadata(db, stats, uniqueMatchedTrips.map(item => item.tripId));
            const nextByBaseLine = new Map();
            const branchesByBaseLine = new Map();
            for (const item of uniqueMatchedTrips) {
                const meta = metaByTrip.get(item.tripId);
                if (!meta || !meta.route_short_name) continue;
                const formattedShortName = formatBusShortName(meta.route_short_name);
                const baseKey = baseBusLineKey(formattedShortName);
                const branchCode = extractBusBranchCode(formattedShortName);
                const candidate = {
                    ...item,
                    baseKey,
                    boarding: {
                        trip_id: item.tripId,
                        stop_id: item.boardStop.stop_id,
                        stop_sequence: item.boardStop.stop_sequence,
                        shape_id: meta.shape_id,
                        trip_headsign: meta.trip_headsign,
                        route_desc: meta.route_desc || '',
                        direction_id: meta.direction_id,
                        route_short_name: formattedShortName,
                    },
                };
                if (!branchesByBaseLine.has(baseKey)) branchesByBaseLine.set(baseKey, new Map());
                const branchMap = branchesByBaseLine.get(baseKey);
                const branchKey = formattedShortName.toUpperCase();
                const prevBranch = branchMap.get(branchKey);
                if (!prevBranch || candidate.rankingScore < prevBranch.rankingScore
                    || (candidate.rankingScore === prevBranch.rankingScore && candidate.totalAirWalk < prevBranch.totalAirWalk)) {
                    const dirId = parseDirectionId(meta.direction_id);
                    const parsedDesc = parseBusBranchDescription({
                        routeShortName: formattedShortName,
                        headsign: meta.trip_headsign || '',
                        routeDesc: meta.route_desc || '',
                        directionId: dirId,
                    });
                    branchMap.set(branchKey, {
                        line: formattedShortName,
                        branch: branchCode,
                        headsign: fixMojibake(meta.trip_headsign || ''),
                        destination: parsedDesc.destination,
                        serviceType: parsedDesc.serviceType,
                        via: parsedDesc.via,
                        boardStopId: String(item.boardStop.stop_id),
                        boardStop: item.boardStop.name || item.boardStop.stop_name || '',
                        alightStop: item.alightStop.name || item.alightStop.stop_name || '',
                        walkToStopMeters: item.walkToStopMeters,
                        walkFromStopMeters: item.walkFromStopMeters,
                        rankingScore: item.rankingScore,
                        totalAirWalk: item.totalAirWalk,
                        directionId: dirId,
                        candidate,
                    });
                }
                if (!item.softWalk || !hasStrictMatches) {
                    const existing = nextByBaseLine.get(baseKey);
                    if (!existing || candidate.rankingScore < existing.rankingScore
                        || (candidate.rankingScore === existing.rankingScore && candidate.totalAirWalk < existing.totalAirWalk)) {
                        nextByBaseLine.set(baseKey, candidate);
                    }
                }
            }
            for (const [baseKey, winner] of nextByBaseLine) {
                const winnerDir = parseDirectionId(winner.boarding.direction_id);
                const winnerStopId = String(winner.boardStop.stop_id);
                const rawBranches = [...(branchesByBaseLine.get(baseKey)?.values() || [])]
                    .filter(b => winnerDir === null || b.directionId === null || b.directionId === winnerDir);
                rawBranches.sort((a, b) => {
                    const aFast = a.serviceType ? 0 : 1;
                    const bFast = b.serviceType ? 0 : 1;
                    if (aFast !== bFast) return aFast - bFast;
                    const aSame = a.boardStopId === winnerStopId ? 0 : 1;
                    const bSame = b.boardStopId === winnerStopId ? 0 : 1;
                    if (aSame !== bSame) return aSame - bSame;
                    if (aSame === 1 && a.walkToStopMeters !== b.walkToStopMeters) {
                        return a.walkToStopMeters - b.walkToStopMeters;
                    }
                    const destCmp = (a.destination || '').localeCompare(b.destination || '', 'es');
                    if (destCmp !== 0) return destCmp;
                    return (a.serviceType || '').localeCompare(b.serviceType || '', 'es');
                });
                winner._branchEntries = rawBranches.slice(0, BUS_MAX_BRANCHES_PER_LINE);
                winner.validBranches = winner._branchEntries.map(b => ({
                    line: b.line,
                    branch: b.branch,
                    destination: b.destination,
                    ...(b.serviceType ? { serviceType: b.serviceType } : {}),
                    ...(b.via ? { via: b.via } : {}),
                    ...(b.headsign ? { headsign: b.headsign } : {}),
                    boardStop: b.boardStop,
                    alightStop: b.alightStop,
                    sameStop: b.boardStopId === winnerStopId,
                }));
            }
            if (nextByBaseLine.size > 0) {
                bestByBaseLine = nextByBaseLine;
                // Escanear siempre hasta al menos min(maxWalkMeters, 1000 m) para no cortar en 500 m
                // y perder ramales que pasan a 1-2 cuadras (ej. otros ramales del 60 hacia Unicenter).
                const minScanForBranches = Math.min(maxWalkMeters, 1000);
                if (ringRadius >= minScanForBranches && (bestByBaseLine.size >= 2 || ringRadius >= maxWalkMeters)) {
                    break;
                }
            }
        }
    }

    const scanContext = { scannedRadius, originStopsMap, destStopsMap, originStopTrips, destStopTrips };
    if (!bestByBaseLine.size) return { routes: [], ...scanContext };

    const shortlisted = [...bestByBaseLine.values()]
        .sort((a, b) => a.rankingScore - b.rankingScore || a.totalAirWalk - b.totalAirWalk)
        .slice(0, BUS_DIRECT_MAX_LINES);
    const tripIdsToLoad = new Set();
    const shapeIdsToLoad = new Set();
    for (const item of shortlisted) {
        const entries = Array.isArray(item._branchEntries) && item._branchEntries.length > 0
            ? item._branchEntries
            : [{ candidate: item }];
        for (const entry of entries) {
            const c = entry.candidate || item;
            tripIdsToLoad.add(resolveCanonicalTripId(c.boarding.shape_id, c.tripId));
            if (c.boarding.shape_id !== null && c.boarding.shape_id !== undefined) {
                shapeIdsToLoad.add(c.boarding.shape_id);
            }
        }
    }
    const [tripStops, shapes, schedules] = await Promise.all([
        loadStopsForTrips(db, stats, [...tripIdsToLoad]),
        loadShapes(db, stats, [...shapeIdsToLoad]),
        loadShapeSchedules(db, stats, [...shapeIdsToLoad]),
    ]);
    const stopsByTripId = new Map();
    for (const stop of tripStops) {
        const tripId = String(stop.trip_id);
        if (!stopsByTripId.has(tripId)) stopsByTripId.set(tripId, []);
        stopsByTripId.get(tripId).push(stop);
    }

    const routes = [];
    for (const item of shortlisted) {
        const entries = Array.isArray(item._branchEntries) && item._branchEntries.length > 0
            ? item._branchEntries
            : [{
                line: formatBusShortName(item.boarding.route_short_name),
                branch: extractBusBranchCode(item.boarding.route_short_name),
                headsign: fixMojibake(item.boarding.trip_headsign || ''),
                destination: '',
                serviceType: '',
                via: '',
                boardStopId: String(item.boardStop.stop_id),
                boardStop: item.boardStop.name || item.boardStop.stop_name || '',
                alightStop: item.alightStop.name || item.alightStop.stop_name || '',
                walkToStopMeters: item.walkToStopMeters,
                walkFromStopMeters: item.walkFromStopMeters,
                directionId: parseDirectionId(item.boarding.direction_id),
                candidate: item,
            }];

        const evaluated = entries.map(entry => {
            const c = entry.candidate || item;
            const lookupId = resolveCanonicalTripId(c.boarding.shape_id, c.tripId);
            const cTripStops = stopsByTripId.get(lookupId) || stopsByTripId.get(c.tripId) || [];
            const cShape = shapes.get(String(c.boarding.shape_id)) || [];
            const cSchedule = schedules?.get(String(c.boarding.shape_id)) || null;
            const metrics = evaluateBusBranchMetrics(c, cTripStops, cShape, cSchedule);
            return { entry, candidate: c, tripStops: cTripStops, metrics };
        });

        evaluated.sort((a, b) =>
            a.metrics.totalDuration - b.metrics.totalDuration
            || (a.candidate.walkToStopMeters + a.candidate.walkFromStopMeters) - (b.candidate.walkToStopMeters + b.candidate.walkFromStopMeters)
            || (a.entry.destination || '').localeCompare(b.entry.destination || '', 'es')
        );

        const fastGroup = evaluated.filter(e => Boolean(e.entry.serviceType));
        const commonGroup = evaluated.filter(e => !e.entry.serviceType);
        const tierGroups = (fastGroup.length > 0 && commonGroup.length > 0)
            ? [
                { tier: 'fast', items: fastGroup },
                { tier: 'common', items: commonGroup },
            ]
            : [{ tier: fastGroup.length > 0 ? 'fast' : 'common', items: evaluated }];

        for (const { tier, items: groupItems } of tierGroups) {
            const primary = groupItems[0];
            const primaryBoardId = String(primary.candidate.boardStop.stop_id);
            const primaryAlightId = String(primary.candidate.alightStop.stop_id);
            const primaryDist = primary.metrics.busDistance;
            const primaryStopsCount = primary.metrics.stopsCount;
            const richBranches = groupItems.map(({ entry, candidate: c, metrics }) => {
                const sameBoard = String(c.boardStop.stop_id) === primaryBoardId;
                const sameAlight = String(c.alightStop.stop_id) === primaryAlightId;
                const diffGeometry = !sameBoard || !sameAlight
                    || Math.abs(metrics.busDistance - primaryDist) > 250
                    || Math.abs(metrics.stopsCount - primaryStopsCount) >= 3;
                return {
                    line: entry.line,
                    branch: entry.branch,
                    destination: entry.destination,
                    ...(entry.serviceType ? { serviceType: entry.serviceType } : {}),
                    ...(entry.via ? { via: entry.via } : {}),
                    ...(entry.headsign ? { headsign: entry.headsign } : {}),
                    boardStop: entry.boardStop,
                    boardLat: Number(c.boardStop.lat),
                    boardLon: Number(c.boardStop.lon),
                    alightStop: entry.alightStop,
                    alightLat: Number(c.alightStop.lat),
                    alightLon: Number(c.alightStop.lon),
                    walkToStopMeters: c.walkToStopMeters,
                    walkToStopMinutes: c.walkToStopMinutes,
                    walkFromStopMeters: c.walkFromStopMeters,
                    walkFromStopMinutes: c.walkFromStopMinutes,
                    busMinutes: metrics.busMinutes,
                    durationMin: metrics.totalDuration,
                    stopsCount: metrics.stopsCount,
                    distanceMeters: Math.round(metrics.busDistance),
                    timeSource: metrics.timeSource,
                    ...(metrics.rideMinByService ? { rideMinByService: metrics.rideMinByService } : {}),
                    ...(metrics.schedule ? { schedule: metrics.schedule } : {}),
                    ...(entry.directionId !== null ? { directionId: entry.directionId } : {}),
                    sameStop: sameBoard,
                    ...(diffGeometry ? {
                        coords: downsampleCoords(metrics.busCoords, 80),
                        approachCoords: downsampleCoords(metrics.approachCoords, 60),
                        stops: metrics.stops,
                    } : {}),
                };
            });

            const built = buildBusRouteOption({
                ...primary.candidate,
                tripStops: primary.tripStops,
                validBranches: richBranches,
                serviceTier: tier,
                precomputedMetrics: primary.metrics,
            }, shapes, origin, destination, schedules);
            if (built) routes.push(built);
        }
    }
    return { routes: dedupeBusRoutes(routes).slice(0, BUS_DIRECT_MAX_ROUTES), ...scanContext };
}

// Elige hasta `limit` pares (trip, parada más cercana) diversificando por línea base y sentido
// para que líneas locales con muchas paradas cercanas no dejen afuera a líneas troncales (ej. 130 en Boulogne).
function selectDiverseTripStopEntries(rows, stopById, limit = 60, maxPerLineDir = 2) {
    const bestByShape = new Map();
    for (const row of rows || []) {
        const stop = stopById.get(String(row.stop_id));
        if (!stop) continue;
        const shapeKey = row.shape_id !== null && row.shape_id !== undefined && String(row.shape_id) !== ''
            ? String(row.shape_id)
            : String(row.trip_id);
        const existing = bestByShape.get(shapeKey);
        const sameDist = existing && stop.distance === existing.stop.distance;
        const sameSeq = sameDist && Number(row.stop_sequence) === Number(existing.row.stop_sequence);
        if (!existing || stop.distance < existing.stop.distance
            || (sameDist && Number(row.stop_sequence) < Number(existing.row.stop_sequence))
            || (sameSeq && String(row.trip_id) < String(existing.row.trip_id))) {
            bestByShape.set(shapeKey, { row, stop });
        }
    }

    const sorted = [...bestByShape.values()].sort((a, b) =>
        a.stop.distance - b.stop.distance
        || Number(a.row.stop_sequence) - Number(b.row.stop_sequence));

    const selected = [];
    const overflow = [];
    const countByLineDir = new Map();
    for (const entry of sorted) {
        const base = baseBusLineKey(entry.row.route_short_name);
        const dir = entry.row.direction_id ?? '';
        const groupKey = `${base}|${dir}`;
        const count = countByLineDir.get(groupKey) || 0;
        if (count < maxPerLineDir) {
            selected.push(entry);
            countByLineDir.set(groupKey, count + 1);
            if (selected.length >= limit) break;
        } else {
            overflow.push(entry);
        }
    }
    for (const entry of overflow) {
        if (selected.length >= limit) break;
        selected.push(entry);
    }
    return selected;
}

async function enrichScanStopTrips(db, stats, stops, stopTripsMap) {
    const rawEntries = [];
    const uniqueTripIds = new Set();
    for (const stop of stops) {
        const list = stopTripsMap.get(String(stop.stop_id)) || [];
        for (const item of list) {
            rawEntries.push(item);
            uniqueTripIds.add(String(item.trip_id));
        }
    }
    if (!rawEntries.length) return [];
    const metaByTrip = await loadTripMetadata(db, stats, [...uniqueTripIds]);
    const rows = [];
    for (const item of rawEntries) {
        const meta = metaByTrip.get(String(item.trip_id));
        if (!meta || !meta.route_short_name) continue;
        rows.push({
            trip_id: resolveCanonicalTripId(meta.shape_id, item.trip_id),
            stop_id: item.stop_id,
            stop_sequence: item.stop_sequence,
            shape_id: meta.shape_id,
            trip_headsign: meta.trip_headsign,
            direction_id: meta.direction_id,
            route_short_name: meta.route_short_name,
        });
    }
    return rows;
}

async function queryStopTripsForTransfer(db, stats, stopIds) {
    const ids = stopIds.slice(0, D1_MAX_PARAMS);
    if (!ids.length) return [];
    const placeholders = ids.map((_, index) => `?${index + 1}`).join(', ');
    const queryOn = tableName => runD1(stats, db.prepare(`
        SELECT MIN(st.trip_id) AS trip_id, st.stop_id, st.stop_sequence,
               t.shape_id, t.trip_headsign, t.direction_id, r.route_short_name
        FROM ${tableName} st
        JOIN trips t ON t.trip_id = st.trip_id
        JOIN routes r ON r.route_id = t.route_id
        WHERE st.stop_id IN (${placeholders})
        GROUP BY t.shape_id, t.trip_headsign, t.direction_id, r.route_short_name, st.stop_id, st.stop_sequence
        LIMIT 2000
    `).bind(...ids));
    const res = await withFeatureTable(
        'canonicalStopTimes',
        () => queryOn('canonical_stop_times'),
        () => queryOn('stop_times')
    );
    return res.results || [];
}

async function loadBusRouteOptions(request, ctx, db, version, origin, destination, maxWalkMeters = 1000) {
    const stats = { rowsRead: 0 };
    const direct = await findDirectBusRoutes(db, stats, origin, destination, maxWalkMeters);
    const directRoutes = direct.routes;
    if (directRoutes.length >= 2 || (directRoutes.length === 1 && directRoutes[0].durationMin < 65)) {
        return jsonEntry({ routes: directRoutes.slice(0, BUS_DIRECT_MAX_ROUTES), estimated: true }, 200, stats);
    }

    // Solo al calcular transbordos (hasta 120 trips) conviene precargar route_catalog (~2.095 filas, 1x por isolate)
    // para mapear cada shape_id a su trip_id canónico y lograr 100 % HIT en canonical_trip_stops.
    if (!parsedRouteCatalog && d1Features.routeCatalogTable !== false) {
        try {
            const check = await runD1(stats, db.prepare('SELECT route_id, route_short_name, trip_id, shape_id, trip_headsign, direction_id FROM route_catalog').bind());
            if ((check.results || []).length > 0) {
                d1Features.routeCatalogTable = true;
                const entry = jsonEntry(check.results, 200);
                parsedRouteCatalog = { storedAt: entry.storedAt, bytes: entry.body.byteLength, value: indexRouteCatalog(check.results) };
                memorySet(`gtfs:${version}:route-catalog-v2`, entry);
                ctx.waitUntil(writeEntry(request, `gtfs:${version}:route-catalog-v2`, entry, POLICY.gtfs.ttl + POLICY.gtfs.sie).catch(() => {}));
            }
        } catch (error) {
            if (/no such table|no such column/i.test(String(error?.message || error))) {
                d1Features.routeCatalogTable = false;
            }
        }
    }

    const canReuseScan = direct.scannedRadius >= maxWalkMeters
        && direct.originStopsMap.size > 0
        && direct.destStopsMap.size > 0;
    let originStops;
    let destinationStops;
    let boardRowList;
    let preloadedDestRows = null;

    if (canReuseScan) {
        originStops = [...direct.originStopsMap.values()]
            .sort((a, b) => a.distance - b.distance)
            .slice(0, BUS_ROUTE_ORIGIN_STOP_LIMIT);
        destinationStops = [...direct.destStopsMap.values()]
            .sort((a, b) => a.distance - b.distance)
            .slice(0, BUS_ROUTE_DESTINATION_STOP_LIMIT);
        [boardRowList, preloadedDestRows] = await Promise.all([
            enrichScanStopTrips(db, stats, originStops, direct.originStopTrips),
            enrichScanStopTrips(db, stats, destinationStops, direct.destStopTrips),
        ]);
    } else {
        [originStops, destinationStops] = await findNearbyBusStopsForRoute(db, stats, origin, destination, maxWalkMeters);
        if (!originStops.length || !destinationStops.length) {
            return jsonEntry({ routes: directRoutes.slice(0, BUS_DIRECT_MAX_ROUTES), estimated: true }, 200, stats);
        }
        boardRowList = await queryStopTripsForTransfer(db, stats, originStops.map(stop => String(stop.stop_id)));
    }

    if (!originStops.length || !destinationStops.length) {
        return jsonEntry({ routes: directRoutes.slice(0, BUS_DIRECT_MAX_ROUTES), estimated: true }, 200, stats);
    }

    const originStopById = new Map(originStops.map(stop => [String(stop.stop_id), stop]));
    const primaryBoardings = selectDiverseTripStopEntries(boardRowList, originStopById, 60, 2)
        .map(({ row, stop }) => ({ boarding: row, boardStop: stop }));
    const tripIds = [...new Set(primaryBoardings.map(item => String(item.boarding.trip_id)).filter(Boolean))];
    if (!tripIds.length) {
        return jsonEntry({ routes: directRoutes.slice(0, BUS_DIRECT_MAX_ROUTES), estimated: true }, 200, stats);
    }

    const tripStops = await loadStopsForTrips(db, stats, tripIds);
    const tripStopsById = new Map();
    for (const stop of tripStops) {
        const tripId = String(stop.trip_id);
        if (!tripStopsById.has(tripId)) tripStopsById.set(tripId, []);
        tripStopsById.get(tripId).push(stop);
    }

    const transferRoutes = await loadBusTransferOptions(
        db, stats, origin, destination, originStops, destinationStops, primaryBoardings, tripStopsById, maxWalkMeters, preloadedDestRows
    );
    const directBaseLines = new Set(
        directRoutes.flatMap(r => r.legs.filter(l => l.mode === 'bus').map(l => baseBusLineKey(l.lineName)))
    );
    const fastestDirectMin = directRoutes.length
        ? Math.min(...directRoutes.map(r => r.durationMin))
        : Infinity;
    const usefulTransfers = directRoutes.length === 0
        ? transferRoutes
        : transferRoutes.filter(r => {
            if (r.durationMin >= fastestDirectMin) return false;
            const bases = r.legs.filter(l => l.mode === 'bus').map(l => baseBusLineKey(l.lineName));
            return !bases.some(b => directBaseLines.has(b));
        });
    return jsonEntry({
        routes: dedupeBusRoutes([...directRoutes, ...usefulTransfers]).slice(0, BUS_DIRECT_MAX_ROUTES),
        estimated: true,
    }, 200, stats);
}

function dedupeBusRoutes(routes) {
    const uniqueRoutes = [];
    const seenRoutes = new Set();
    const busLegCount = route => route.legs.filter(leg => leg.mode === 'bus').length;
    const walkMeters = route => route.legs
        .filter(leg => leg.mode === 'walk')
        .reduce((sum, leg) => sum + (Number(leg.distanceMeters) || 0), 0);
    const rankingScore = route => (Number(route.durationMin) || 0) + (walkMeters(route) / 100) * 1.2;
    for (const route of [...routes].sort((a, b) =>
        busLegCount(a) - busLegCount(b)
        || rankingScore(a) - rankingScore(b)
        || walkMeters(a) - walkMeters(b)
        || a.durationMin - b.durationMin)) {
        const lineNames = route.legs.filter(leg => leg.mode === 'bus').map(leg => leg.lineName);
        const routeKey = `${lineNames.join('|')}|${route.serviceTier || ''}|${route.legs.map(leg => leg.toName).join('|')}`;
        if (seenRoutes.has(routeKey)) continue;
        seenRoutes.add(routeKey);
        uniqueRoutes.push(route);
    }
    return uniqueRoutes;
}

function getFinalBusWalkDistance(route) {
    const legs = Array.isArray(route?.legs) ? route.legs : [];
    const lastBusIndex = legs.findLastIndex(leg => leg.mode === 'bus');
    if (lastBusIndex < 0) return Infinity;
    const finalWalk = legs.slice(lastBusIndex + 1).find(leg => leg.mode === 'walk');
    return Math.max(0, Number(finalWalk?.distanceMeters) || 0);
}

const BUS_TRANSFER_MAX_WALK_METERS = 250;
const BUS_TRANSFER_GRID_LAT = 0.0023; // ~255 m
const BUS_TRANSFER_GRID_LON = 0.0028; // ~255 m en lat -34.6

async function loadBusTransferOptions(db, stats, origin, destination, originStops, destinationStops, primaryBoardings, tripStopsById, maxWalkMeters = 1000, preloadedDestRows = null) {
    const destStopById = new Map(destinationStops.map(stop => [String(stop.stop_id), stop]));
    if (!primaryBoardings.length) return [];

    // 2. Meet-in-the-middle: reutiliza el barrido de anillos cuando existe (0 queries D1 extra).
    const destRowList = Array.isArray(preloadedDestRows)
        ? preloadedDestRows
        : await queryStopTripsForTransfer(db, stats, destinationStops.map(stop => String(stop.stop_id)));

    const destEntries = selectDiverseTripStopEntries(destRowList, destStopById, 60, 2)
        .map(({ row, stop }) => ({ arrival: row, alightStop: stop }));
    if (!destEntries.length) return [];

    const secondTripIds = destEntries.map(entry => String(entry.arrival.trip_id));
    const secondTripStops = await loadStopsForTrips(db, stats, secondTripIds);
    const secondStopsByTripId = new Map();
    for (const stop of secondTripStops) {
        const tripId = String(stop.trip_id);
        if (!secondStopsByTripId.has(tripId)) secondStopsByTripId.set(tripId, []);
        secondStopsByTripId.get(tripId).push(stop);
    }

    // 3. Indexar espacialmente (celdas ~250 m) todas las paradas previas al destino del 2º colectivo
    const grid = new Map();
    const cellKey = (cx, cy) => `${cx}:${cy}`;
    for (const { arrival, alightStop } of destEntries) {
        const secondStops = secondStopsByTripId.get(String(arrival.trip_id)) || [];
        const secondLine = fixMojibake(String(arrival.route_short_name || '').trim());
        const secondBase = baseBusLineKey(secondLine);
        if (!secondLine) continue;
        for (const stop of secondStops) {
            if (stop.stop_sequence >= arrival.stop_sequence) continue;
            if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
            const cx = Math.floor(stop.lat / BUS_TRANSFER_GRID_LAT);
            const cy = Math.floor(stop.lon / BUS_TRANSFER_GRID_LON);
            const key = cellKey(cx, cy);
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push({
                arrival,
                alightStop,
                board2Stop: stop,
                secondLine,
                secondBase,
                secondStops,
            });
        }
    }

    // 4. Cruzar paradas posteriores al origen del 1º colectivo contra las 3×3 celdas vecinas (<= 250 m)
    const bestByLinePair = new Map();
    for (const { boarding, boardStop } of primaryBoardings) {
        const firstLine = fixMojibake(String(boarding.route_short_name || '').trim());
        const firstBase = baseBusLineKey(firstLine);
        if (!firstLine) continue;
        const firstStops = tripStopsById.get(String(boarding.trip_id)) || [];
        const accessDistance = boardStop.distance;

        for (const transferStop of firstStops) {
            if (transferStop.stop_sequence <= boarding.stop_sequence) continue;
            if (!Number.isFinite(transferStop.lat) || !Number.isFinite(transferStop.lon)) continue;
            const cx = Math.floor(transferStop.lat / BUS_TRANSFER_GRID_LAT);
            const cy = Math.floor(transferStop.lon / BUS_TRANSFER_GRID_LON);

            for (let dx = -1; dx <= 1; dx += 1) {
                for (let dy = -1; dy <= 1; dy += 1) {
                    const bucket = grid.get(cellKey(cx + dx, cy + dy));
                    if (!bucket) continue;
                    for (const second of bucket) {
                        if (second.secondBase === firstBase) continue;
                        const transferWalk = String(transferStop.stop_id) === String(second.board2Stop.stop_id)
                            ? 0
                            : distanceMeters(transferStop, second.board2Stop);
                        if (!Number.isFinite(transferWalk) || transferWalk > BUS_TRANSFER_MAX_WALK_METERS) continue;

                        const egressDistance = second.alightStop.distance;
                        if (accessDistance + transferWalk + egressDistance > maxWalkMeters) continue;

                        const leg1Dist = distanceMeters(boardStop, transferStop);
                        const leg2Dist = distanceMeters(second.board2Stop, second.alightStop);
                        if (leg1Dist < 250 || leg2Dist < 250) continue;

                        const estimatedDuration = Math.ceil(accessDistance * 1.25 / 80)
                            + Math.ceil(leg1Dist * 1.3 / 220)
                            + 10
                            + (transferWalk >= 30 ? Math.ceil(transferWalk * 1.25 / 80) : 0)
                            + Math.ceil(leg2Dist * 1.3 / 220)
                            + Math.ceil(egressDistance * 1.25 / 80);

                        const pairKey = `${firstBase}+${second.secondBase}`;
                        const existing = bestByLinePair.get(pairKey);
                        if (!existing || estimatedDuration < existing.estimatedDuration
                            || (estimatedDuration === existing.estimatedDuration && transferWalk < existing.transferWalk)) {
                            bestByLinePair.set(pairKey, {
                                boarding,
                                boardStop,
                                transferStop,
                                transferBoardStop: second.board2Stop,
                                transferWalk,
                                firstTripStops: firstStops,
                                secondBoarding: {
                                    ...second.arrival,
                                    stop_id: second.board2Stop.stop_id,
                                    stop_sequence: second.board2Stop.stop_sequence,
                                },
                                secondStops: second.secondStops,
                                alightStop: {
                                    ...second.alightStop,
                                    stop_sequence: second.arrival.stop_sequence,
                                },
                                estimatedDuration,
                            });
                        }
                    }
                }
            }
        }
    }

    const candidates = [...bestByLinePair.values()].sort((a, b) => a.estimatedDuration - b.estimatedDuration);
    // loadBusRouteOptions devuelve como máximo 6 rutas: pedir shapes solo para las 8 mejores combinaciones
    // ahorra ~60 % de lecturas de shapes en D1 sin recortar resultados.
    const shortlisted = candidates.slice(0, 8);
    if (!shortlisted.length) return [];
    const transferShapeIds = shortlisted.flatMap(option => [
        option.boarding.shape_id, option.secondBoarding.shape_id,
    ]);
    const [shapes, schedules] = await Promise.all([
        loadShapes(db, stats, transferShapeIds),
        loadShapeSchedules(db, stats, transferShapeIds),
    ]);
    return shortlisted
        .map(option => buildBusTransferRouteOption(option, shapes, origin, destination, schedules))
        .filter(Boolean);
}

function buildBusTransferRouteOption(option, shapes, origin, destination, schedules = null) {
    const firstLine = fixMojibake(String(option.boarding.route_short_name || '').trim());
    const secondLine = fixMojibake(String(option.secondBoarding.route_short_name || '').trim());
    const transferAlight = option.transferStop;
    const transferBoard = option.transferBoardStop || option.transferStop;
    const transferName = transferAlight.name || transferAlight.stop_name || 'parada de combinación';
    const transferBoardName = transferBoard.name || transferBoard.stop_name || transferName;
    const firstShape = shapes.get(String(option.boarding.shape_id)) || [];
    const secondShape = shapes.get(String(option.secondBoarding.shape_id)) || [];
    const firstStart = nearestShapePointIndex(firstShape, option.boardStop);
    const firstEnd = nearestShapePointIndex(firstShape, transferAlight);
    const secondStart = nearestShapePointIndex(secondShape, transferBoard);
    const secondEnd = nearestShapePointIndex(secondShape, option.alightStop);
    if (firstStart < 0 || firstEnd <= firstStart || secondStart < 0 || secondEnd <= secondStart) return null;

    const firstCoords = [
        [option.boardStop.lat, option.boardStop.lon],
        ...firstShape.slice(firstStart, firstEnd + 1).map(point => [point.lat, point.lon]),
        [transferAlight.lat, transferAlight.lon],
    ];
    const secondCoords = [
        [transferBoard.lat, transferBoard.lon],
        ...secondShape.slice(secondStart, secondEnd + 1).map(point => [point.lat, point.lon]),
        [option.alightStop.lat, option.alightStop.lon],
    ];
    const firstDistance = Math.round(pathLengthMeters(firstCoords));
    const secondDistance = Math.round(pathLengthMeters(secondCoords));
    const walkToMeters = Math.round(distanceMeters(origin, option.boardStop) * 1.25);
    const walkTransferMeters = Math.round((Number.isFinite(option.transferWalk)
        ? option.transferWalk
        : distanceMeters(transferAlight, transferBoard)) * 1.25);
    const walkFromMeters = Math.round(distanceMeters(option.alightStop, destination) * 1.25);
    const walkToMinutes = Math.ceil(walkToMeters / 80);
    const walkTransferMinutes = walkTransferMeters >= 30 ? Math.max(1, Math.ceil(walkTransferMeters / 80)) : 0;
    const walkFromMinutes = Math.ceil(walkFromMeters / 80);
    const firstStops = option.firstTripStops
        .filter(stop => stop.stop_sequence >= option.boarding.stop_sequence
            && stop.stop_sequence <= transferAlight.stop_sequence)
        .map(stop => ({
            name: stop.name, lat: stop.lat, lon: stop.lon,
            role: String(stop.stop_id) === String(option.boarding.stop_id) ? 'board'
                : String(stop.stop_id) === String(transferAlight.stop_id) ? 'alight' : undefined,
        }));
    const secondStops = option.secondStops
        .filter(stop => stop.stop_sequence >= option.secondBoarding.stop_sequence
            && stop.stop_sequence <= option.alightStop.stop_sequence)
        .map(stop => ({
            name: stop.name, lat: stop.lat, lon: stop.lon,
            role: String(stop.stop_id) === String(option.secondBoarding.stop_id) ? 'board'
                : String(stop.stop_id) === String(option.alightStop.stop_id) ? 'alight' : undefined,
        }));
    const firstTiming = computeBusRideTiming(
        schedules?.get(String(option.boarding.shape_id)),
        option.firstTripStops,
        option.boarding,
        transferAlight,
        firstDistance,
        Math.max(1, firstStops.length - 1)
    );
    const secondTiming = computeBusRideTiming(
        schedules?.get(String(option.secondBoarding.shape_id)),
        option.secondStops,
        option.secondBoarding,
        option.alightStop,
        secondDistance,
        Math.max(1, secondStops.length - 1)
    );
    const firstMinutes = firstTiming.busMinutes;
    const secondMinutes = secondTiming.busMinutes;
    const linePair = `Línea ${firstLine} + Línea ${secondLine}`;
    const legs = [];
    const steps = [];
    const summaryPills = [];

    if (walkToMeters >= 30) {
        legs.push({
            mode: 'walk', distanceMeters: walkToMeters, durationMin: walkToMinutes,
            fromName: 'Origen', toName: option.boardStop.name,
            coords: [[origin.lat, origin.lon], [option.boardStop.lat, option.boardStop.lon]],
        });
        steps.push({ icon: '🚶', text: `Caminar ${formatDistance(walkToMeters)} hasta ${option.boardStop.name}` });
        summaryPills.push({ icon: '🚶', text: `${walkToMinutes} min`, color: '#64748b' });
    }

    const firstDirectionId = parseDirectionId(option.boarding.direction_id);
    const firstApproachCoords = buildBusApproachCoords(firstShape, firstStart, option.boardStop);
    const firstSchedule = buildLegSchedule(
        schedules?.get(String(option.boarding.shape_id)),
        option.firstTripStops,
        option.boarding.stop_id,
        option.boarding.stop_sequence
    );
    legs.push({
        mode: 'bus', lineName: `Línea ${firstLine}`, durationMin: firstMinutes,
        ...(firstTiming.rideMinByService ? { rideMinByService: firstTiming.rideMinByService } : {}),
        timeSource: firstTiming.timeSource,
        distanceMeters: firstDistance, headsign: fixMojibake(option.boarding.trip_headsign || ''),
        ...(firstDirectionId !== null ? { directionId: firstDirectionId } : {}),
        ...(firstApproachCoords.length >= 2 ? { approachCoords: firstApproachCoords } : {}),
        ...(firstSchedule ? { schedule: firstSchedule } : {}),
        fromName: option.boardStop.name, toName: transferName, coords: firstCoords,
        stops: firstStops,
    });
    steps.push({ icon: '🚌', text: `Tomar Línea ${firstLine} en ${option.boardStop.name} y bajar en ${transferName} (~${firstMinutes} min)` });
    summaryPills.push({ icon: '🚌', text: `Línea ${firstLine}`, color: '#f59e0b' });

    if (walkTransferMeters >= 30) {
        legs.push({
            mode: 'walk', distanceMeters: walkTransferMeters, durationMin: walkTransferMinutes,
            fromName: transferName, toName: transferBoardName,
            coords: [[transferAlight.lat, transferAlight.lon], [transferBoard.lat, transferBoard.lon]],
        });
        steps.push({ icon: '🚶', text: `Caminar ${formatDistance(walkTransferMeters)} hasta ${transferBoardName} (~${walkTransferMinutes} min)` });
    }

    const secondDirectionId = parseDirectionId(option.secondBoarding.direction_id);
    const secondApproachCoords = buildBusApproachCoords(secondShape, secondStart, transferBoard);
    const secondSchedule = buildLegSchedule(
        schedules?.get(String(option.secondBoarding.shape_id)),
        option.secondStops,
        option.secondBoarding.stop_id,
        option.secondBoarding.stop_sequence
    );
    legs.push({
        mode: 'bus', lineName: `Línea ${secondLine}`, durationMin: secondMinutes,
        ...(secondTiming.rideMinByService ? { rideMinByService: secondTiming.rideMinByService } : {}),
        timeSource: secondTiming.timeSource,
        distanceMeters: secondDistance, headsign: fixMojibake(option.secondBoarding.trip_headsign || ''),
        ...(secondDirectionId !== null ? { directionId: secondDirectionId } : {}),
        ...(secondApproachCoords.length >= 2 ? { approachCoords: secondApproachCoords } : {}),
        ...(secondSchedule ? { schedule: secondSchedule } : {}),
        fromName: transferBoardName, toName: option.alightStop.name, coords: secondCoords,
        stops: secondStops,
    });
    steps.push({ icon: '🔁', text: `En ${transferBoardName}, combinar con Línea ${secondLine} hacia ${option.alightStop.name}` });
    summaryPills.push({ icon: '🚌', text: `Línea ${secondLine}`, color: '#f59e0b' });

    if (walkFromMeters >= 30) {
        legs.push({
            mode: 'walk', distanceMeters: walkFromMeters, durationMin: walkFromMinutes,
            fromName: option.alightStop.name, toName: 'Destino',
            coords: [[option.alightStop.lat, option.alightStop.lon], [destination.lat, destination.lon]],
        });
        steps.push({ icon: '🚶', text: `Caminar ${formatDistance(walkFromMeters)} hasta destino` });
        summaryPills.push({ icon: '🚶', text: `${walkFromMinutes} min`, color: '#64748b' });
    }

    return {
        id: `bus-transfer-${option.boarding.trip_id}-${option.secondBoarding.trip_id}-${option.alightStop.stop_id}`,
        type: 'bus',
        title: linePair,
        durationMin: walkToMinutes + firstMinutes + walkTransferMinutes + secondMinutes + walkFromMinutes + 10,
        distanceMeters: walkToMeters + firstDistance + walkTransferMeters + secondDistance + walkFromMeters,
        summaryPills,
        legs,
        steps,
        estimated: true,
    };
}

async function findNearbyBusStopsForRoute(db, stats, origin, destination, maxWalkMeters = 1000) {
    const radiusMeters = Math.min(3000, Math.max(500, Number(maxWalkMeters) || 1000));
    const bounds = point => {
        const latDelta = radiusMeters / 111_320;
        const lonDelta = radiusMeters / (111_320 * Math.max(Math.cos(point.lat * Math.PI / 180), 0.2));
        return {
            minLat: point.lat - latDelta,
            maxLat: point.lat + latDelta,
            minLon: point.lon - lonDelta,
            maxLon: point.lon + lonDelta,
        };
    };
    const originBounds = bounds(origin);
    const destinationBounds = bounds(destination);
    const [originRes, destRes] = await Promise.all([
        runD1(stats, db.prepare(`
            SELECT stop_id, stop_name, stop_lat AS lat, stop_lon AS lon
            FROM stops
            WHERE stop_lat BETWEEN ?1 AND ?2 AND stop_lon BETWEEN ?3 AND ?4
        `).bind(originBounds.minLat, originBounds.maxLat, originBounds.minLon, originBounds.maxLon)),
        runD1(stats, db.prepare(`
            SELECT stop_id, stop_name, stop_lat AS lat, stop_lon AS lon
            FROM stops
            WHERE stop_lat BETWEEN ?1 AND ?2 AND stop_lon BETWEEN ?3 AND ?4
        `).bind(destinationBounds.minLat, destinationBounds.maxLat, destinationBounds.minLon, destinationBounds.maxLon)),
    ]);

    const dedupeStops = (rows) => {
        const seen = new Set();
        const out = [];
        for (const stop of rows || []) {
            const id = String(stop.stop_id);
            if (seen.has(id)) continue;
            seen.add(id);
            out.push({ ...stop, name: fixMojibake(stop.stop_name) });
        }
        return out;
    };
    const nearest = (rows, point, limit) => dedupeStops(rows)
        .map(stop => ({ ...stop, distance: distanceMeters(point, stop) }))
        .filter(stop => Number.isFinite(stop.distance) && stop.distance <= radiusMeters)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, limit);

    return [
        nearest(originRes.results, origin, BUS_ROUTE_ORIGIN_STOP_LIMIT),
        nearest(destRes.results, destination, BUS_ROUTE_DESTINATION_STOP_LIMIT),
    ];
}

async function loadStopsForTrips(db, stats, tripIds) {
    const uniqueIds = [...new Set((tripIds || []).filter(id => id !== null && id !== undefined).map(String))];
    const allStops = [];
    const missing = [];
    for (const id of uniqueIds) {
        const cached = lruGet(tripStopsMemo, id);
        if (cached) allStops.push(...cached);
        else missing.push(id);
    }

    for (let i = 0; i < missing.length; i += D1_MAX_PARAMS) {
        const chunk = missing.slice(i, i + D1_MAX_PARAMS);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        const fetchedByTrip = new Map(chunk.map(id => [id, []]));

        let loadedCompact = false;
        if (d1Features.canonicalTripStops !== false) {
            try {
                const compactRes = await runD1(stats, db.prepare(`
                    SELECT trip_id, stops_json
                    FROM canonical_trip_stops
                    WHERE trip_id IN (${placeholders})
                `).bind(...chunk));
                d1Features.canonicalTripStops = true;
                for (const row of compactRes.results || []) {
                    const tid = String(row.trip_id);
                    const parsed = JSON.parse(row.stops_json || '[]');
                    const mapped = parsed.map(item => {
                        const cleanName = fixMojibake(item[2]);
                        return {
                            trip_id: tid,
                            stop_id: String(item[0]),
                            stop_sequence: Number(item[1]),
                            stop_name: cleanName,
                            name: cleanName,
                            lat: Number(item[3]),
                            lon: Number(item[4]),
                        };
                    });
                    fetchedByTrip.set(tid, mapped);
                }
                loadedCompact = (compactRes.results || []).length > 0;
            } catch (error) {
                if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
                d1Features.canonicalTripStops = false;
            }
        }

        const stillMissing = loadedCompact
            ? chunk.filter(id => (fetchedByTrip.get(id)?.length || 0) === 0)
            : chunk;

        if (stillMissing.length > 0) {
            const missPlaceholders = stillMissing.map((_, index) => `?${index + 1}`).join(', ');
            const rows = await withRangeFallback('stopRanges', () => runD1(stats, db.prepare(`
                SELECT st.trip_id, st.stop_id, st.stop_sequence,
                       s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon
                FROM trip_stop_ranges g
                JOIN stop_times st ON st.rowid BETWEEN g.lo AND g.hi AND st.trip_id = g.trip_id
                JOIN stops s ON s.stop_id = st.stop_id
                WHERE g.trip_id IN (${missPlaceholders})
                ORDER BY st.trip_id, st.stop_sequence
            `).bind(...stillMissing)), () => runD1(stats, db.prepare(`
                SELECT st.trip_id, st.stop_id, st.stop_sequence,
                       s.stop_name, s.stop_lat AS lat, s.stop_lon AS lon
                FROM stop_times st
                JOIN stops s ON s.stop_id = st.stop_id
                WHERE st.trip_id IN (${missPlaceholders})
                ORDER BY st.trip_id, st.stop_sequence
            `).bind(...stillMissing)));
            for (const stop of rows.results || []) {
                const tid = String(stop.trip_id);
                const cleanName = fixMojibake(stop.stop_name);
                if (!fetchedByTrip.has(tid)) fetchedByTrip.set(tid, []);
                fetchedByTrip.get(tid).push({
                    ...stop,
                    trip_id: tid,
                    stop_name: cleanName,
                    name: cleanName,
                });
            }
        }

        for (const id of chunk) {
            const list = fetchedByTrip.get(id) || [];
            if (list.length > 0) lruSet(tripStopsMemo, id, list, MAX_TRIP_STOPS_MEMO);
            allStops.push(...list);
        }
    }
    return allStops;
}

function downsampleCoords(coords, maxPoints = 80) {
    if (!Array.isArray(coords) || coords.length <= maxPoints) return coords;
    const step = (coords.length - 1) / (maxPoints - 1);
    const out = [];
    for (let i = 0; i < maxPoints - 1; i += 1) {
        out.push(coords[Math.round(i * step)]);
    }
    out.push(coords[coords.length - 1]);
    return out;
}

function evaluateBusBranchMetrics(option, tripStops, shape, shapeSchedule) {
    const {
        boarding, boardStop, alightStop,
        estimatedBusDistance, walkToStopMinutes, walkFromStopMinutes,
    } = option;
    const startIndex = nearestShapePointIndex(shape, boardStop);
    const endIndex = nearestShapePointIndex(shape, alightStop);
    const shapeSegment = startIndex >= 0 && endIndex > startIndex
        ? shape.slice(startIndex, endIndex + 1)
        : [];
    const busCoords = [
        [boardStop.lat, boardStop.lon],
        ...shapeSegment.map(point => [point.lat, point.lon]),
        [alightStop.lat, alightStop.lon],
    ];
    const busDistance = shapeSegment.length > 1
        ? pathLengthMeters(busCoords)
        : Math.round(estimatedBusDistance || Math.max(distanceMeters(boardStop, alightStop) * 1.3, 300));
    const stops = (tripStops || [])
        .filter(stop => stop.stop_sequence >= boarding.stop_sequence && stop.stop_sequence <= alightStop.stop_sequence)
        .map(stop => ({
            name: stop.name,
            lat: stop.lat,
            lon: stop.lon,
            role: String(stop.stop_id) === String(boarding.stop_id) ? 'board'
                : String(stop.stop_id) === String(alightStop.stop_id) ? 'alight' : undefined,
        }));
    const stopsCount = Math.max(1, stops.length - 1);
    const rideTiming = computeBusRideTiming(shapeSchedule, tripStops, boarding, alightStop, busDistance, stopsCount);
    const busMinutes = rideTiming.busMinutes;
    const totalDuration = walkToStopMinutes + 5 + busMinutes + walkFromStopMinutes;
    const approachCoords = buildBusApproachCoords(shape, startIndex, boardStop);
    const schedule = buildLegSchedule(shapeSchedule, tripStops, boarding.stop_id, boarding.stop_sequence);
    return {
        startIndex,
        endIndex,
        busCoords,
        busDistance,
        stops,
        stopsCount,
        busMinutes,
        rideMinByService: rideTiming.rideMinByService,
        timeSource: rideTiming.timeSource,
        totalDuration,
        approachCoords,
        schedule,
    };
}

function buildBusRouteOption(option, shapes, origin, destination, schedules = null) {
    const {
        boarding, boardStop, alightStop, tripStops,
        walkToStopMeters, walkFromStopMeters,
        walkToStopMinutes, walkFromStopMinutes, validBranches,
        serviceTier = '',
        precomputedMetrics = null,
    } = option;
    const line = formatBusShortName(boarding.route_short_name);
    const baseLine = baseBusLineKey(line);
    const headsign = fixMojibake(boarding.trip_headsign || '');
    const shape = shapes.get(String(boarding.shape_id)) || [];
    const shapeSchedule = schedules?.get(String(boarding.shape_id)) || null;
    const metrics = precomputedMetrics || evaluateBusBranchMetrics(option, tripStops, shape, shapeSchedule);
    const {
        busCoords, busDistance, stops, stopsCount,
        busMinutes, rideMinByService, timeSource,
        totalDuration, approachCoords, schedule: busSchedule,
    } = metrics;
    const boardingName = boardStop.name || boardStop.stop_name || 'Parada de ascenso';
    const alightingName = alightStop.name || alightStop.stop_name || 'Parada de descenso';
    const lineName = `Línea ${line}`;
    const branchList = Array.isArray(validBranches) && validBranches.length > 0 ? validBranches : null;
    const hasMultipleBranches = Boolean(branchList && branchList.length > 1);
    const displayLineName = (!hasMultipleBranches && serviceTier === 'fast')
        ? lineName
        : (baseLine ? `Línea ${baseLine}` : lineName);
    const sameStopBranches = hasMultipleBranches ? branchList.filter(b => b.sameStop) : [];
    const otherStopBranches = hasMultipleBranches ? branchList.filter(b => !b.sameStop) : [];
    const directionId = parseDirectionId(boarding.direction_id);
    const primaryParsed = parseBusBranchDescription({
        routeShortName: line,
        headsign,
        routeDesc: boarding.route_desc || '',
        directionId,
    });
    const branchSummary = summarizeBusBranches(branchList || [{
        destination: primaryParsed.destination,
        serviceType: primaryParsed.serviceType,
        via: primaryParsed.via,
    }]);
    const color = '#f59e0b';
    const legs = [];
    const steps = [];
    const summaryPills = [];

    if (walkToStopMeters >= 30) {
        legs.push({
            mode: 'walk',
            distanceMeters: walkToStopMeters,
            durationMin: walkToStopMinutes,
            fromName: 'Origen',
            toName: boardingName,
            coords: [[origin.lat, origin.lon], [boardStop.lat, boardStop.lon]],
        });
        steps.push({ icon: '🚶', text: `Caminar ${formatDistance(walkToStopMeters)} (~${walkToStopMinutes} min) hasta ${boardingName}` });
        summaryPills.push({ icon: '🚶', text: `${walkToStopMinutes} min`, color: '#64748b' });
    }

    legs.push({
        mode: 'bus',
        lineName,
        displayLineName,
        color,
        durationMin: busMinutes,
        ...(rideMinByService ? { rideMinByService } : {}),
        timeSource,
        stopsCount,
        ...(serviceTier ? { serviceTier } : {}),
        distanceMeters: Math.round(busDistance),
        headsign,
        destination: primaryParsed.destination,
        ...(primaryParsed.serviceType ? { serviceType: primaryParsed.serviceType } : {}),
        ...(primaryParsed.via ? { via: primaryParsed.via } : {}),
        ...(directionId !== null ? { directionId } : {}),
        ...(approachCoords.length >= 2 ? { approachCoords } : {}),
        ...(busSchedule ? { schedule: busSchedule } : {}),
        ...(branchList ? { validBranches: branchList } : {}),
        ...(branchSummary.destinations.length > 0 ? {
            destinationSummary: branchSummary.destinationSummary,
            serviceTypes: branchSummary.serviceTypes,
            hasCommonService: branchSummary.hasCommon,
        } : {}),
        fromName: boardingName,
        toName: alightingName,
        coords: busCoords,
        stops,
    });
    const buildModesNote = (summary) => {
        if (summary.serviceTypes.length === 0) return '';
        const fastText = summary.serviceTypes.join(' / ');
        return summary.hasCommon ? `común o ${fastText}` : `solo ${fastText}`;
    };
    const formatUniqueBranchDescriptions = (list) => {
        const seen = new Set();
        const out = [];
        for (const b of list) {
            const parts = [b.destination || b.line];
            if (b.via) parts.push(`(${b.via})`);
            if (b.serviceType) parts.push(`[${b.serviceType}]`);
            const label = parts.join(' ');
            const key = label.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(label);
        }
        return out;
    };
    if (hasMultipleBranches) {
        const primaryList = sameStopBranches.length > 0 ? sameStopBranches : branchList;
        const primarySum = summarizeBusBranches(primaryList);
        const modesNote = buildModesNote(primarySum);
        const destText = primarySum.destinations.join(', ');
        let stepText = `Tomar ${displayLineName} hacia ${destText}${modesNote ? ` (${modesNote})` : ''} en ${boardingName} y bajar en ${alightingName} (${stops.length - 1} paradas; viaje estimado ~${busMinutes} min y espera estimada 5 min)`;
        if (otherStopBranches.length > 0) {
            const byStop = new Map();
            for (const b of otherStopBranches) {
                const stopKey = b.boardStop || 'otra parada cercana';
                if (!byStop.has(stopKey)) byStop.set(stopKey, []);
                byStop.get(stopKey).push(b);
            }
            const extraNotes = [...byStop.entries()].map(([sName, list]) => `${formatUniqueBranchDescriptions(list).join(', ')} desde ${sName}`);
            stepText += `. También te sirven: ${extraNotes.join(' · ')}`;
        }
        steps.push({ icon: '🚌', text: stepText });
    } else {
        const destPart = primaryParsed.destination ? ` hacia ${primaryParsed.destination}` : (headsign ? ` hacia ${headsign}` : '');
        const extras = [primaryParsed.serviceType, primaryParsed.via].filter(Boolean).join(' · ');
        steps.push({
            icon: '🚌',
            text: `Tomar ${displayLineName}${destPart}${extras ? ` (${extras})` : ''} en ${boardingName} y bajar en ${alightingName} (${stops.length - 1} paradas; viaje estimado ~${busMinutes} min y espera estimada 5 min)`,
        });
    }
    summaryPills.push({ icon: '🚌', text: displayLineName, color });

    if (walkFromStopMeters >= 30) {
        legs.push({
            mode: 'walk',
            distanceMeters: walkFromStopMeters,
            durationMin: walkFromStopMinutes,
            fromName: alightingName,
            toName: 'Destino',
            coords: [[alightStop.lat, alightStop.lon], [destination.lat, destination.lon]],
        });
        steps.push({ icon: '🚶', text: `Caminar ${formatDistance(walkFromStopMeters)} (~${walkFromStopMinutes} min) hasta destino` });
        summaryPills.push({ icon: '🚶', text: `${walkFromStopMinutes} min`, color: '#64748b' });
    }

    const route = {
        id: `bus-${boarding.trip_id}-${boarding.stop_id}-${alightStop.stop_id}${serviceTier ? `-${serviceTier}` : ''}`,
        type: 'bus',
        ...(serviceTier ? { serviceTier } : {}),
        ...(option.softWalk ? { softWalk: true } : {}),
        title: branchSummary.destinationSummary
            ? `${displayLineName} · ${branchSummary.destinationSummary}`
            : displayLineName,
        durationMin: totalDuration,
        distanceMeters: walkToStopMeters + Math.round(busDistance) + walkFromStopMeters,
        summaryPills,
        legs,
        steps,
        estimated: timeSource !== 'gtfs',
    };
    return route;
}

function parseDirectionId(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function getRealGtfsStopIndex(tripStops, stopId, stopSequence) {
    if (!Array.isArray(tripStops) || tripStops.length === 0) {
        return { realIdx: -1, realCount: 0, isVirtual: false };
    }
    const sid = String(stopId ?? '');
    if (sid.startsWith('vstop_')) {
        return { realIdx: -1, realCount: 0, isVirtual: true };
    }
    const realStops = tripStops.filter(s => !String(s.stop_id ?? '').startsWith('vstop_'));
    if (realStops.length === 0) {
        return { realIdx: -1, realCount: 0, isVirtual: false };
    }
    const seq = Number(stopSequence);
    let found = -1;
    if (sid && Number.isFinite(seq)) {
        found = realStops.findIndex(s => String(s.stop_id) === sid && Number(s.stop_sequence) === seq);
    }
    if (found < 0 && sid) {
        found = realStops.findIndex(s => String(s.stop_id) === sid);
    }
    if (found < 0 && Number.isFinite(seq)) {
        found = realStops.findIndex(s => Number(s.stop_sequence) === seq);
    }
    return { realIdx: found, realCount: realStops.length, isVirtual: false };
}

// Modelo físico de respaldo basado en distancia y cantidad real de paradas (sin bonos arbitrarios por nombre):
// ~27 km/h de velocidad en marcha entre paradas + ~26 s por parada (frenado, ascenso/descenso, semáforos).
function estimateBusRideByStopsAndDistance(distMeters, stopsCount = null) {
    const d = Math.max(0, Number(distMeters) || 0);
    if (Number.isFinite(Number(stopsCount)) && Number(stopsCount) >= 1) {
        const movingSec = d / 7.5;
        const dwellSec = Number(stopsCount) * 26;
        const rawSec = movingSec + dwellSec;
        const minSec = d > 0 ? (d / (42 * 1000 / 3600)) : 180;
        const maxSec = d > 0 ? (d / (10 * 1000 / 3600)) : 180;
        const clampedSec = Math.min(maxSec, Math.max(minSec, rawSec));
        return Math.max(3, Math.round(clampedSec / 60));
    }
    const kmh = d <= 2000 ? 13.5 : (d >= 10000 ? 20 : 13.5 + ((d - 2000) / 8000) * 6.5);
    return Math.max(3, Math.round(d / (kmh * 1000 / 60)));
}

function computeBusRideTiming(shapeSchedule, tripStops, boardStop, alightStop, busDistance, stopsCount) {
    const fallbackMin = estimateBusRideByStopsAndDistance(busDistance, stopsCount);
    const timepointsBySvc = shapeSchedule?.t && typeof shapeSchedule.t === 'object' ? shapeSchedule.t : null;
    if (!timepointsBySvc || !Array.isArray(tripStops) || tripStops.length < 2) {
        return { busMinutes: fallbackMin, rideMinByService: null, timeSource: 'stops-distance' };
    }
    const boardInfo = getRealGtfsStopIndex(tripStops, boardStop?.stop_id, boardStop?.stop_sequence);
    const alightInfo = getRealGtfsStopIndex(tripStops, alightStop?.stop_id, alightStop?.stop_sequence);

    // Si una punta es una parada virtual backfilleada (vstop_) fuera del rango de stop_times,
    // aprovechar igualmente el tiempo real de GTFS en el subtramo real y estimar solo la cola virtual.
    const realStops = tripStops.filter(s => !String(s.stop_id ?? '').startsWith('vstop_'));
    let effBoardIdx = boardInfo.realIdx;
    let effAlightIdx = alightInfo.realIdx;
    let extraVirtualSec = 0;

    if ((boardInfo.isVirtual || alightInfo.isVirtual) && realStops.length >= 2) {
        const boardSeq = Number(boardStop?.stop_sequence);
        const alightSeq = Number(alightStop?.stop_sequence);
        const firstRealSeq = Number(realStops[0]?.stop_sequence);
        const lastRealSeq = Number(realStops[realStops.length - 1]?.stop_sequence);
        if (boardInfo.isVirtual && Number.isFinite(boardSeq) && Number.isFinite(firstRealSeq) && boardSeq < firstRealSeq) {
            effBoardIdx = 0;
            const headDist = distanceMeters(boardStop, realStops[0]) * 1.15;
            const headStops = tripStops.filter(s => s.stop_sequence >= boardSeq && s.stop_sequence < firstRealSeq).length;
            extraVirtualSec += estimateBusRideByStopsAndDistance(headDist, Math.max(1, headStops)) * 60;
        }
        if (alightInfo.isVirtual && Number.isFinite(alightSeq) && Number.isFinite(lastRealSeq) && alightSeq > lastRealSeq) {
            effAlightIdx = realStops.length - 1;
            const tailDist = distanceMeters(realStops[realStops.length - 1], alightStop) * 1.15;
            const tailStops = tripStops.filter(s => s.stop_sequence > lastRealSeq && s.stop_sequence <= alightSeq).length;
            extraVirtualSec += estimateBusRideByStopsAndDistance(tailDist, Math.max(1, tailStops)) * 60;
        }
    }

    if (effBoardIdx < 0 || effAlightIdx <= effBoardIdx) {
        return { busMinutes: fallbackMin, rideMinByService: null, timeSource: 'stops-distance' };
    }

    const rideMinByService = {};
    for (const [svc, pts] of Object.entries(timepointsBySvc)) {
        if (!Array.isArray(pts) || pts.length < 2) continue;
        const minIdx = Number(pts[0]?.[0]);
        const maxIdx = Number(pts[pts.length - 1]?.[0]);
        if (!Number.isFinite(minIdx) || !Number.isFinite(maxIdx)) continue;
        if (effBoardIdx < minIdx || effAlightIdx > maxIdx) continue;
        const startSec = interpolateTimepointOffset(pts, effBoardIdx);
        const endSec = interpolateTimepointOffset(pts, effAlightIdx);
        const deltaSec = (endSec - startSec) + extraVirtualSec;
        if (deltaSec < 120) continue;
        if (busDistance > 300) {
            const kmh = (busDistance / 1000) / (deltaSec / 3600);
            if (kmh < 7 || kmh > 65) continue;
        }
        rideMinByService[svc] = Math.max(3, Math.round(deltaSec / 60));
    }

    const svcKeys = Object.keys(rideMinByService);
    if (svcKeys.length === 0) {
        return { busMinutes: fallbackMin, rideMinByService: null, timeSource: 'stops-distance' };
    }
    const primaryMin = rideMinByService.HI ?? rideMinByService[svcKeys[0]];
    return { busMinutes: primaryMin, rideMinByService, timeSource: 'gtfs' };
}

function interpolateTimepointOffset(points, stopIndex) {
    if (!Array.isArray(points) || points.length === 0) return 0;
    if (stopIndex <= points[0][0]) return Math.max(0, Math.round(Number(points[0][1]) || 0));
    const last = points[points.length - 1];
    if (stopIndex >= last[0]) return Math.max(0, Math.round(Number(last[1]) || 0));
    for (let i = 0; i < points.length - 1; i += 1) {
        const [aIdx, aSec] = points[i];
        const [bIdx, bSec] = points[i + 1];
        if (stopIndex >= aIdx && stopIndex <= bIdx) {
            const span = bIdx - aIdx;
            if (span <= 0) return Math.max(0, Math.round(Number(aSec) || 0));
            const frac = (stopIndex - aIdx) / span;
            return Math.max(0, Math.round(aSec + frac * (bSec - aSec)));
        }
    }
    return 0;
}

function buildLegSchedule(shapeSchedule, tripStops, boardingStopId, boardingStopSequence) {
    if (!shapeSchedule || !shapeSchedule.f || typeof shapeSchedule.f !== 'object') return null;
    const svcKeys = Object.keys(shapeSchedule.f).filter(k => Array.isArray(shapeSchedule.f[k]) && shapeSchedule.f[k].length > 0);
    if (svcKeys.length === 0) return null;

    const realInfo = getRealGtfsStopIndex(tripStops, boardingStopId, boardingStopSequence);
    let boardIdx = realInfo.realIdx >= 0 ? realInfo.realIdx : 0;
    if (realInfo.realIdx < 0 && Array.isArray(tripStops) && tripStops.length > 0) {
        const sid = String(boardingStopId ?? '');
        const seq = Number(boardingStopSequence);
        let found = -1;
        if (sid && Number.isFinite(seq)) {
            found = tripStops.findIndex(s => String(s.stop_id) === sid && Number(s.stop_sequence) === seq);
        }
        if (found < 0 && sid) {
            found = tripStops.findIndex(s => String(s.stop_id) === sid);
        }
        if (found < 0 && Number.isFinite(seq)) {
            found = tripStops.findIndex(s => Number(s.stop_sequence) === seq);
        }
        if (found >= 0) boardIdx = found;
    }

    const timepointsBySvc = shapeSchedule.t && typeof shapeSchedule.t === 'object' ? shapeSchedule.t : null;
    const fallbackPoints = timepointsBySvc
        ? (timepointsBySvc.HI || Object.values(timepointsBySvc)[0] || null)
        : null;
    const offsets = {};
    for (const svc of svcKeys) {
        const pts = timepointsBySvc?.[svc] || fallbackPoints;
        offsets[svc] = interpolateTimepointOffset(pts, boardIdx);
    }
    const offsetValues = Object.values(offsets);
    const defaultOffset = offsets.HI ?? offsetValues[0] ?? 0;
    const allEqual = offsetValues.every(val => val === defaultOffset);

    return {
        offsetSec: defaultOffset,
        ...(allEqual ? {} : { offsets }),
        windows: shapeSchedule.f,
    };
}

async function loadShapeSchedules(db, stats, shapeIds) {
    const ids = [...new Set((shapeIds || []).filter(id => id !== null && id !== undefined).map(String))];
    const byShape = new Map();
    if (ids.length === 0 || d1Features.shapeSchedules === false) return byShape;

    const missing = [];
    for (const id of ids) {
        const cached = lruGet(scheduleMemo, id);
        if (cached !== undefined) {
            if (cached) byShape.set(id, cached);
        } else {
            missing.push(id);
        }
    }
    if (missing.length === 0) return byShape;

    for (let i = 0; i < missing.length; i += D1_MAX_PARAMS) {
        const chunk = missing.slice(i, i + D1_MAX_PARAMS);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        try {
            const res = await runD1(stats, db.prepare(`
                SELECT shape_id, schedule_json
                FROM shape_schedules
                WHERE shape_id IN (${placeholders})
            `).bind(...chunk));
            d1Features.shapeSchedules = true;
            const foundInChunk = new Set();
            for (const row of res.results || []) {
                const sid = String(row.shape_id);
                try {
                    const parsed = JSON.parse(row.schedule_json || '{}');
                    if (parsed && parsed.f) {
                        byShape.set(sid, parsed);
                        lruSet(scheduleMemo, sid, parsed, MAX_SCHEDULE_MEMO);
                        foundInChunk.add(sid);
                    }
                } catch {
                    // ignorar JSON malformado
                }
            }
            for (const id of chunk) {
                if (!foundInChunk.has(id)) lruSet(scheduleMemo, id, null, MAX_SCHEDULE_MEMO);
            }
        } catch (error) {
            if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
            d1Features.shapeSchedules = false;
            return byShape;
        }
    }
    return byShape;
}

// Tramo previo del shape que lleva hasta la parada de ascenso (máx. 6 km y hasta ~120 puntos
// para conservar cada giro de calle en el trayecto punteado hacia la parada).
function buildBusApproachCoords(shape, startIndex, boardStop, maxMeters = 6000, maxPoints = 120) {
    if (!Array.isArray(shape) || startIndex <= 0 || !boardStop) return [];
    const collected = [];
    let accumulated = 0;
    let prev = { lat: Number(boardStop.lat), lon: Number(boardStop.lon) };
    if (!Number.isFinite(prev.lat) || !Number.isFinite(prev.lon)) return [];

    collected.push([prev.lat, prev.lon]);
    for (let i = startIndex; i >= 0; i -= 1) {
        const pt = shape[i];
        const lat = Number(pt?.lat);
        const lon = Number(pt?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const step = distanceMeters({ lat, lon }, prev);
        if (step < 1) continue;
        collected.push([lat, lon]);
        accumulated += step;
        prev = { lat, lon };
        if (accumulated >= maxMeters) break;
    }
    if (collected.length < 2) return [];
    collected.reverse();
    if (collected.length <= maxPoints) return collected;

    const sampled = [];
    const lastIdx = collected.length - 1;
    const step = lastIdx / (maxPoints - 1);
    for (let i = 0; i < maxPoints - 1; i += 1) {
        sampled.push(collected[Math.round(i * step)]);
    }
    sampled.push(collected[lastIdx]);
    return sampled;
}

function nearestShapePointIndex(shape, stop) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < shape.length; i += 1) {
        const currentDistance = distanceMeters(shape[i], stop);
        if (currentDistance < bestDistance) {
            bestDistance = currentDistance;
            bestIndex = i;
        }
    }
    return bestIndex;
}

function pathLengthMeters(points) {
    let length = 0;
    for (let i = 1; i < points.length; i += 1) {
        length += distanceMeters(
            { lat: points[i - 1][0], lon: points[i - 1][1] },
            { lat: points[i][0], lon: points[i][1] },
        );
    }
    return length;
}

function distanceMeters(a, b) {
    const radians = value => value * Math.PI / 180;
    const dLat = radians(b.lat - a.lat);
    const dLon = radians(b.lon - a.lon);
    const lat1 = radians(a.lat);
    const lat2 = radians(b.lat);
    const h = Math.min(1, Math.max(0,
        Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
    ));
    return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function formatDistance(meters) {
    return meters < 1000 ? `${meters} m` : `${(meters / 1000).toFixed(1)} km`;
}

async function resolveTrayectoRoute(request, ctx, db, version, stats, { rawTripId, linea, direction }) {
    const directionParam = Number.isInteger(direction) ? direction : null;
    const lineaParam = linea || null;

    if (rawTripId) {
        const cleanId = rawTripId.replaceAll('-', '');
        const memoHit = lruGet(tripMetaMemo, rawTripId) || lruGet(tripMetaMemo, cleanId)
            || parsedRouteCatalog?.value?.byTripId?.get(rawTripId)
            || parsedRouteCatalog?.value?.byTripId?.get(cleanId);
        if (memoHit) return memoHit;

        const route = await runD1First(stats, db.prepare(`
            SELECT t.trip_id, t.shape_id, r.route_short_name, t.trip_headsign, t.direction_id
            FROM trips t
            JOIN routes r ON r.route_id = t.route_id
            WHERE t.trip_id IN (?1, ?2)
            ORDER BY (r.route_short_name = ?3) DESC, (t.direction_id = ?4) DESC
            LIMIT 1
        `).bind(rawTripId, cleanId, lineaParam, directionParam));
        if (route) {
            lruSet(tripMetaMemo, String(route.trip_id), route, MAX_TRIP_META_MEMO);
            return route;
        }
    }

    if (!lineaParam) return null;
    // Evita full-scan de routes (~1.200 filas por llamada) usando el catálogo cacheado 24 h.
    const catalog = await getRouteCatalog(request, ctx, db, version, stats);
    if (catalog.rows.length > 0) {
        const matches = catalog.byShortName.get(lineaParam) || [];
        if (matches.length > 0) {
            const preferred = directionParam !== null
                ? (matches.find(item => Number(item.direction_id) === directionParam) || matches[0])
                : matches[0];
            return {
                trip_id: preferred.trip_id,
                shape_id: preferred.shape_id,
                route_short_name: preferred.route_short_name,
                trip_headsign: preferred.trip_headsign,
                direction_id: preferred.direction_id,
            };
        }
        return null;
    }
    return runD1First(stats, db.prepare(`
        SELECT t.trip_id, t.shape_id, r.route_short_name, t.trip_headsign, t.direction_id
        FROM routes r
        JOIN trips t ON t.route_id = r.route_id
        WHERE r.route_short_name = ?1
        ORDER BY (t.direction_id = ?2) DESC
        LIMIT 1
    `).bind(lineaParam, directionParam));
}

async function loadTripDetail(db, routeData, canonicalTripId = routeData.trip_id) {
    const stats = { rowsRead: 0 };
    const [shapes, stops] = await Promise.all([
        loadShapes(db, stats, [routeData.shape_id]),
        loadStops(db, stats, canonicalTripId || routeData.trip_id),
    ]);
    return jsonEntry({
        info: { ...routeData, trip_headsign: fixMojibake(routeData.trip_headsign) },
        shape: shapes.get(String(routeData.shape_id)) || [],
        stops,
    }, 200, stats);
}

// Orden de consulta de shapes: memoria del isolate -> shape_geoms (1 fila/shape) -> shape_ranges -> shapes.
async function loadShapes(db, stats, shapeIds) {
    const ids = [...new Set(shapeIds.filter(id => id !== null && id !== undefined).map(String))];
    const byShape = new Map();
    const missing = [];
    for (const id of ids) {
        const cached = lruGet(shapeMemo, id);
        if (cached) byShape.set(id, cached);
        else {
            byShape.set(id, []);
            missing.push(id);
        }
    }
    if (missing.length === 0) return byShape;

    for (let i = 0; i < missing.length; i += D1_MAX_PARAMS) {
        const chunk = missing.slice(i, i + D1_MAX_PARAMS);
        const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
        let loadedCompact = false;
        if (d1Features.shapeGeoms !== false) {
            try {
                const compactRes = await runD1(stats, db.prepare(`
                    SELECT shape_id, coords
                    FROM shape_geoms
                    WHERE shape_id IN (${placeholders})
                `).bind(...chunk));
                d1Features.shapeGeoms = true;
                for (const row of compactRes.results || []) {
                    const sid = String(row.shape_id);
                    const pts = JSON.parse(row.coords || '[]').map(pt => ({ lat: Number(pt[0]), lon: Number(pt[1]) }));
                    byShape.set(sid, pts);
                }
                loadedCompact = (compactRes.results || []).length > 0;
            } catch (error) {
                if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
                d1Features.shapeGeoms = false;
            }
        }

        const stillMissing = loadedCompact
            ? chunk.filter(id => (byShape.get(id)?.length || 0) === 0)
            : chunk;

        if (stillMissing.length > 0) {
            const missPlaceholders = stillMissing.map((_, index) => `?${index + 1}`).join(', ');
            const rows = await withRangeFallback('shapeRanges', () => runD1(stats, db.prepare(`
                SELECT s.shape_id, s.shape_pt_lat AS lat, s.shape_pt_lon AS lon
                FROM shape_ranges g
                JOIN shapes s ON s.rowid BETWEEN g.lo AND g.hi AND s.shape_id = g.shape_id
                WHERE g.shape_id IN (${missPlaceholders})
                ORDER BY s.shape_id, s.shape_pt_sequence
            `).bind(...stillMissing)), () => runD1(stats, db.prepare(`
                SELECT shape_id, shape_pt_lat AS lat, shape_pt_lon AS lon
                FROM shapes
                WHERE shape_id IN (${missPlaceholders})
                ORDER BY shape_id, shape_pt_sequence
            `).bind(...stillMissing)));

            for (const row of rows.results || []) {
                byShape.get(String(row.shape_id))?.push({ lat: row.lat, lon: row.lon });
            }
        }

        for (const id of chunk) {
            const pts = byShape.get(id);
            if (pts && pts.length > 0) lruSet(shapeMemo, id, pts, MAX_SHAPE_MEMO);
        }
    }
    return byShape;
}

async function loadStops(db, stats, tripId) {
    const list = await loadStopsForTrips(db, stats, [String(tripId)]);
    return list.map(row => ({
        stop_name: row.name,
        name: row.name,
        lat: row.lat,
        lon: row.lon,
        stop_sequence: row.stop_sequence,
    }));
}

async function withRangeFallback(feature, rangedQuery, plainQuery) {
    if (d1Features[feature] !== false) {
        try {
            const result = await rangedQuery();
            d1Features[feature] = true;
            return result;
        } catch (error) {
            if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
            d1Features[feature] = false;
        }
    }
    return plainQuery();
}

// Variante segura para tablas compactas opcionales: si la tabla no existe o está vacía en mocks,
// cae automáticamente a la consulta sobre tablas GTFS originales.
async function withFeatureTable(feature, compactQuery, plainQuery) {
    if (d1Features[feature] !== false) {
        try {
            const result = await compactQuery();
            if ((result?.results?.length || 0) > 0 || d1Features[feature] === true) {
                d1Features[feature] = true;
                return result;
            }
        } catch (error) {
            if (!/no such table|no such column/i.test(String(error?.message || error))) throw error;
            d1Features[feature] = false;
        }
    }
    return plainQuery();
}

async function runD1(stats, statement) {
    const result = await statement.all();
    stats.rowsRead += Number(result?.meta?.rows_read) || 0;
    return result;
}

async function runD1First(stats, statement) {
    const { results } = await runD1(stats, statement);
    return results?.[0] || null;
}

function getDb(env) {
    return env?.MY_FEED && typeof env.MY_FEED.prepare === 'function' ? env.MY_FEED : null;
}

function gtfsVersion(env) {
    return String(env?.GTFS_VERSION || '1');
}

// ─── Motor de caché ──────────────────────────────────────────────────────────

async function serveCached(request, ctx, cors, spec) {
    let result;
    try {
        result = await getEntry(request, ctx, spec);
    } catch (error) {
        return upstreamErrorResponse(error, cors);
    }
    return entryResponse(request, result, spec.policy, cors);
}

async function getEntry(request, ctx, spec) {
    const { key, policy } = spec;
    const now = Date.now();
    let entry = memoryGet(key);
    if (!entry) {
        entry = await readEntry(request, key);
        if (entry) memorySet(key, entry);
    }

    const ttl = entryTtl(entry, policy);
    const ageSec = entry ? Math.max(0, (now - entry.storedAt) / 1000) : Infinity;
    if (entry && ageSec < ttl) return { entry, cacheStatus: 'HIT', ageSec };

    if (entry && ageSec < ttl + policy.swr) {
        refresh(request, ctx, spec).catch(() => {});
        return { entry, cacheStatus: 'STALE', ageSec };
    }

    try {
        const fresh = await refresh(request, ctx, spec);
        return { entry: fresh, cacheStatus: 'MISS', ageSec: 0 };
    } catch (error) {
        if (entry && ageSec < ttl + policy.sie) return { entry, cacheStatus: 'STALE-ERROR', ageSec };
        throw error;
    }
}

// Una sola carga en vuelo por clave dentro del isolate. Los demás requests esperan con timeout
// propio: si el request que originó la carga se cancela, no quedan colgados.
function refresh(request, ctx, spec) {
    const { key, policy } = spec;
    let pending = inflight.get(key);
    if (!pending) {
        pending = (async () => {
            const entry = await spec.load();
            if (entry.status === 200 || entry.status === 404) {
                memorySet(key, entry);
                ctx.waitUntil(writeEntry(request, key, entry, entryTtl(entry, policy) + policy.sie).catch(() => {}));
            }
            return entry;
        })().finally(() => inflight.delete(key));
        inflight.set(key, pending);
        ctx.waitUntil(pending.catch(() => {}));
        return pending;
    }
    return withTimeout(pending, FOLLOWER_WAIT_MS);
}

function entryTtl(entry, policy) {
    if (entry && entry.status !== 200 && policy.negativeTtl) return policy.negativeTtl;
    return policy.ttl;
}

function memoryGet(key) {
    const entry = memory.get(key);
    if (!entry) return null;
    memory.delete(key);
    memory.set(key, entry);
    return entry;
}

function memorySet(key, entry) {
    const previous = memory.get(key);
    if (previous) {
        memoryBytes -= previous.body.byteLength;
        memory.delete(key);
    }
    memory.set(key, entry);
    memoryBytes += entry.body.byteLength;
    while (memoryBytes > MEMORY_LIMIT_BYTES && memory.size > 1) {
        const [oldestKey, oldest] = memory.entries().next().value;
        memory.delete(oldestKey);
        memoryBytes -= oldest.body.byteLength;
    }
}

function cacheKeyUrl(request, key) {
    const origin = new URL(request.url).origin;
    return `${origin}/__cache/${CACHE_SCHEMA}/${encodeURIComponent(key)}`;
}

function cacheApi() {
    return typeof caches !== 'undefined' && caches.default ? caches.default : null;
}

async function readEntry(request, key) {
    const cache = cacheApi();
    if (!cache) return null;
    try {
        const cached = await cache.match(cacheKeyUrl(request, key));
        if (!cached) return null;
        return {
            body: new Uint8Array(await cached.arrayBuffer()),
            status: Number(cached.headers.get('X-Entry-Status')) || 200,
            contentType: cached.headers.get('Content-Type') || 'application/json',
            storedAt: Number(cached.headers.get('X-Stored-At')) || 0,
        };
    } catch {
        return null;
    }
}

async function writeEntry(request, key, entry, keepSeconds) {
    const cache = cacheApi();
    if (!cache) return;
    await cache.put(cacheKeyUrl(request, key), new Response(entry.body, {
        headers: {
            'Content-Type': entry.contentType,
            'Cache-Control': `public, max-age=${Math.ceil(keepSeconds)}`,
            'X-Stored-At': String(entry.storedAt),
            'X-Entry-Status': String(entry.status),
        },
    }));
}

async function fetchUpstream(url, { accept, timeoutMs, validate, env }) {
    let response;
    try {
        response = await fetch(url, {
            headers: { Accept: accept, 'User-Agent': 'transporte-be (Cloudflare Worker)' },
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        throw new UpstreamError(timedOut ? 504 : 502, timedOut ? `Timeout del upstream (${timeoutMs} ms)` : `Error de red con el upstream: ${sanitizeMessage(error, env)}`);
    }

    const contentType = response.headers.get('Content-Type') || accept;
    const body = new Uint8Array(await response.arrayBuffer());
    if (!response.ok) {
        throw new UpstreamError(response.status, `Upstream respondió ${response.status}`, { body: body.slice(0, 4096), contentType });
    }
    if (validate && !validate(body)) throw new UpstreamError(502, 'Respuesta inválida del upstream');
    return { body, status: 200, contentType, storedAt: Date.now() };
}

class UpstreamError extends Error {
    constructor(status, message, passthrough = null) {
        super(message);
        this.status = status;
        this.passthrough = passthrough;
    }
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new UpstreamError(504, 'Timeout esperando la carga en curso')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ─── Respuestas ──────────────────────────────────────────────────────────────

function entryResponse(request, { entry, cacheStatus, ageSec }, policy, cors) {
    const headers = new Headers(cors.headers);
    headers.set('Content-Type', entry.contentType);
    headers.set('X-Worker-Cache', cacheStatus);

    const ttl = entryTtl(entry, policy);
    if (cacheStatus === 'HIT' || cacheStatus === 'MISS') {
        headers.set('Cache-Control', `public, max-age=${ttl}, stale-while-revalidate=${policy.swr}, stale-if-error=${policy.sie}`);
        headers.set('Age', String(Math.floor(ageSec)));
    } else {
        headers.set('Cache-Control', `public, max-age=5, stale-while-revalidate=${policy.swr}, stale-if-error=${policy.sie}`);
    }
    if (entry.rowsRead !== undefined && cacheStatus === 'MISS') headers.set('X-D1-Rows-Read', String(entry.rowsRead));

    const etag = `W/"${entry.storedAt.toString(36)}-${entry.body.byteLength.toString(36)}"`;
    headers.set('ETag', etag);
    if (entry.status === 200 && request.headers.get('If-None-Match') === etag) {
        return new Response(null, { status: 304, headers });
    }

    const body = request.method === 'HEAD' ? null : entry.body;
    return new Response(body, { status: entry.status, headers });
}

function upstreamErrorResponse(error, cors) {
    if (error instanceof UpstreamError) {
        if (error.passthrough) {
            const headers = new Headers(cors.headers);
            headers.set('Content-Type', error.passthrough.contentType);
            headers.set('Cache-Control', 'no-store');
            return new Response(error.passthrough.body, { status: error.status, headers });
        }
        return errorResponse(error.status, error.message, cors);
    }
    const message = String(error?.message || error);
    if (/D1_|exceeded|limit/i.test(message)) return errorResponse(503, 'Base GTFS no disponible temporalmente', cors);
    console.error('Error cargando datos', message.slice(0, 300));
    return errorResponse(500, 'Error interno', cors);
}

function jsonEntry(payload, status = 200, stats = null) {
    return {
        body: textEncoder.encode(JSON.stringify(payload)),
        status,
        contentType: 'application/json',
        storedAt: Date.now(),
        rowsRead: stats ? stats.rowsRead : undefined,
    };
}

function errorResponse(status, message, cors, extraHeaders = {}) {
    const headers = new Headers(cors?.headers || {});
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', 'no-store');
    Object.entries(extraHeaders).forEach(([name, value]) => headers.set(name, value));
    return new Response(JSON.stringify({ error: message }), { status, headers });
}

function textResponse(status, message, cors) {
    const headers = new Headers(cors.headers);
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(message, { status, headers });
}

// ─── CORS ────────────────────────────────────────────────────────────────────

function resolveCors(request, env) {
    const origin = request.headers.get('Origin');
    const allowList = String(env?.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
    const allowAll = allowList.length === 0 || allowList.includes('*');

    if (allowAll) {
        return { allowed: true, headers: { 'Access-Control-Allow-Origin': '*' } };
    }
    if (!origin) {
        return { allowed: true, headers: { Vary: 'Origin' } };
    }
    if (allowList.some(pattern => originMatches(origin, pattern))) {
        return { allowed: true, headers: { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } };
    }
    return { allowed: false, headers: { Vary: 'Origin' } };
}

function originMatches(origin, pattern) {
    if (pattern === origin) return true;
    if (!pattern.endsWith(':*')) return false;
    const base = pattern.slice(0, -2);
    return origin === base || (origin.startsWith(`${base}:`) && /^\d{1,5}$/.test(origin.slice(base.length + 1)));
}

function preflightResponse(request, cors, url) {
    const headers = new Headers(cors.headers);
    if (!cors.allowed) {
        headers.set('Cache-Control', 'no-store');
        return new Response(null, { status: 403, headers });
    }
    headers.set('Access-Control-Allow-Methods', url.pathname === CLIENT_ERRORS_PATH ? 'POST, OPTIONS' : 'GET, HEAD, OPTIONS');
    headers.set('Access-Control-Allow-Headers', request.headers.get('Access-Control-Request-Headers') || 'Accept, Content-Type');
    headers.set('Access-Control-Max-Age', '86400');
    return new Response(null, { status: 204, headers });
}

// ─── Utilidades ──────────────────────────────────────────────────────────────

function buildGcbaUrl(pathname, query, env) {
    const base = (env.GCBA_BASE_URL || DEFAULT_GCBA_BASE_URL).replace(/\/+$/, '');
    const params = new URLSearchParams(query);
    params.set('client_id', env.GCBA_CLIENT_ID);
    params.set('client_secret', env.GCBA_CLIENT_SECRET);
    return `${base}${pathname}?${params.toString()}`;
}

// Query sin credenciales y con orden estable (clave de caché determinística).
function publicQuery(searchParams) {
    const pairs = [];
    searchParams.forEach((value, name) => {
        if (!SECRET_PARAMS.has(name.toLowerCase())) pairs.push([name, value]);
    });
    pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return new URLSearchParams(pairs).toString();
}

function isSafePath(pathname) {
    return /^\/[\w\-./]{0,200}$/.test(pathname) && !pathname.includes('..') && !pathname.includes('//');
}

function isValidLineName(value) {
    return /^[\p{L}\p{N} ._-]{1,24}$/u.test(value);
}

function escapeLike(value) {
    return value.replaceAll(/[\\%_]/g, char => `\\${char}`);
}

function normalizeLineToken(value) {
    return String(value || '')
        .normalize('NFD')
        .replaceAll(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, '');
}

function matchesLineToken(lineToken, filterToken) {
    if (!filterToken) return true;
    if (!lineToken) return false;
    if (lineToken === filterToken) return true;
    if (!lineToken.startsWith(filterToken)) return false;
    const isDigit = char => char >= '0' && char <= '9';
    return isDigit(filterToken.at(-1)) !== isDigit(lineToken[filterToken.length]);
}

// Textos UTF-8 que se cargaron como Latin-1 ("EstaciÃ³n" → "Estación").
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

function firstNonSpaceByte(body) {
    for (const byte of body) {
        if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09 && byte !== 0xef && byte !== 0xbb && byte !== 0xbf) return byte;
    }
    return -1;
}

function startsWithArray(body) {
    return firstNonSpaceByte(body) === 0x5b;
}

function looksLikeJson(body) {
    const first = firstNonSpaceByte(body);
    return first === 0x5b || first === 0x7b;
}

function concatBytes(parts) {
    const chunks = parts.map(part => (typeof part === 'string' ? textEncoder.encode(part) : part));
    const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

function sanitizeMessage(error, env) {
    let message = String(error?.message || error || 'error desconocido');
    for (const secret of [env?.GCBA_CLIENT_ID, env?.GCBA_CLIENT_SECRET]) {
        if (secret) message = message.replaceAll(secret, '***');
    }
    return message.replaceAll(/client_(id|secret)=[^&\s]+/gi, 'client_$1=***').slice(0, 300);
}
