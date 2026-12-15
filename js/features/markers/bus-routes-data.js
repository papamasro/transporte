// Carga, caché y decodificación de recorridos de colectivos (GTFS estático en data/routes/ y fallback a D1).
import { parseLatLon } from '../../shared/geo.js';
import { normalizeText, normalizeLineToken, matchesLineToken } from '../../shared/utils.js';

if (!globalThis.markerState) {
    globalThis.markerState = {
        busRouteCache: new Map(),
        busRouteNoResultCache: new Map(),
        busLineSearchCache: new Map(),
        currentBusRouteKey: '',
        currentLineOverlayQuery: '',
        selectedBusVehicleKey: '',
        openBusPopupKey: '',
        busRouteRequestToken: 0,
        busLineRequestToken: 0
    };
}

function getConfiguredPath(pathKey, fallback) {
    return (globalThis.APP_CONFIG?.PATHS?.[pathKey] || fallback || '').toString();
}

function getBusRouteConfig() {
    const cfg = globalThis.NETWORK_CONFIG || {};
    return {
        maxTripCandidates: Math.max(1, Number(cfg.busRouteMaxTripCandidates ?? 3)),
        maxFallbackVehicles: Math.max(1, Number(cfg.busRouteMaxFallbackVehicles ?? 3)),
        maxCallsPerSelection: Math.max(1, Number(cfg.busRouteMaxCallsPerSelection ?? 3)),
        noResultTtlMs: Math.max(0, Number(cfg.busRouteNoResultTtlMs ?? 30000)),
        cacheTtlMs: Math.max(0, Number(cfg.busRouteCacheTtlMs ?? 600000)),
        negativeCacheTtlMs: Math.max(0, Number(cfg.busRouteNegativeCacheTtlMs ?? 120000)),
        maxShapeDistanceMeters: Math.max(100, Number(cfg.busRouteMaxShapeDistanceMeters ?? 1500)),
        minShapePoints: Math.max(2, Number(cfg.busRouteMinShapePoints ?? 20)),
        retryMax: Math.max(1, Number(cfg.retryMax ?? 3)),
        retryDelayMs: Math.max(0, Number(cfg.retryDelayMs ?? 1000))
    };
}

// Distancia al segmento más cercano (no solo a los vértices: los shapes simplificados tienen
// tramos rectos largos). Proyección equirectangular local, suficiente a escala de ciudad.
function getMinDistanceToShapeMeters(shape, anchorCoordinates) {
    if (!Array.isArray(shape) || !anchorCoordinates) return Number.POSITIVE_INFINITY;
    const kx = 111320 * Math.cos(anchorCoordinates.lat * Math.PI / 180);
    const ky = 110540;
    let minDistance = Number.POSITIVE_INFINITY;
    let previous = null;

    shape.forEach(point => {
        const parsedPoint = parseLatLon(point);
        if (!parsedPoint) return;
        const x = (parsedPoint.lon - anchorCoordinates.lon) * kx;
        const y = (parsedPoint.lat - anchorCoordinates.lat) * ky;
        let distance = Math.hypot(x, y);
        if (previous) {
            const dx = x - previous[0];
            const dy = y - previous[1];
            const lengthSquared = dx * dx + dy * dy;
            if (lengthSquared > 0) {
                const t = Math.max(0, Math.min(1, -(previous[0] * dx + previous[1] * dy) / lengthSquared));
                distance = Math.hypot(previous[0] + t * dx, previous[1] + t * dy);
            }
        }
        if (distance < minDistance) minDistance = distance;
        previous = [x, y];
    });

    return minDistance;
}

// Los shapes estáticos vienen simplificados (Douglas-Peucker): pocos puntos no indican datos rotos.
function getMinShapePointsFor(routeData, cfg) {
    const source = routeData?.info?.source || routeData?.source;
    return source === 'static' || routeData?.info?.fromStatic ? 2 : cfg.minShapePoints;
}

function isBusRouteRecentlyMissed(routeKey) {
    const missCache = globalThis.markerState.busRouteNoResultCache;
    const ts = Number(missCache.get(routeKey) || 0);
    if (!ts) return false;

    const { noResultTtlMs } = getBusRouteConfig();
    if ((Date.now() - ts) <= noResultTtlMs) return true;

    missCache.delete(routeKey);
    return false;
}

function markBusRouteMiss(routeKey) {
    globalThis.markerState.busRouteNoResultCache.set(routeKey, Date.now());
}

function clearBusRouteMiss(routeKey) {
    globalThis.markerState.busRouteNoResultCache.delete(routeKey);
}

// Entradas { value, expiresAt }; value === null es un resultado negativo (vacío o fallido).
function readTimedCache(cache, key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        cache.delete(key);
        return null;
    }
    return entry;
}

function writeTimedCache(cache, key, value, ttlMs, extra = {}) {
    if (cache.size >= 500) {
        const now = Date.now();
        cache.forEach((entry, entryKey) => {
            if (entry.expiresAt <= now) cache.delete(entryKey);
        });
    }
    cache.set(key, { ...extra, value, expiresAt: Date.now() + ttlMs });
}

// ─── Recorridos estáticos (data/routes/, generados con scripts/build-static-routes.py) ───
// Reemplazan a /buscar-linea e /info-trayecto (D1). Si los archivos no están publicados se usa el worker.
const staticRoutesState = {
    files: new Map(),
    inflight: new Map(),
    available: null,
    availablePromise: null
};

function isStaticBusRoutesEnabled() {
    return globalThis.APP_CONFIG?.FEATURES?.busStaticRoutes !== false;
}

function getStaticRoutesBaseUrl() {
    const configured = (globalThis.APP_CONFIG?.PATHS?.busStaticRoutes || './data/routes/').toString();
    return new URL(configured.endsWith('/') ? configured : `${configured}/`, document.baseURI);
}

// Mismo criterio que line_file_base del script: dígitos iniciales del token ("60A" -> "60").
function getStaticRouteFileBase(lineShortName) {
    const token = normalizeLineToken(lineShortName);
    const digits = token.match(/^\d+/);
    return digits ? digits[0] : token;
}

async function fetchStaticRouteResource(fileName, method = 'GET') {
    const timeoutMs = Math.max(1000, Number(globalThis.NETWORK_CONFIG?.requestTimeoutMs ?? 10000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(new URL(fileName, getStaticRoutesBaseUrl()), {
            method,
            headers: { 'Accept': 'application/json' },
            signal: controller.signal
        });
        if (!response.ok) return { ok: false, status: response.status };
        return { ok: true, status: response.status, data: method === 'HEAD' ? null : await response.json() };
    } catch {
        return { ok: false, status: 0 };
    } finally {
        clearTimeout(timer);
    }
}

// Un HEAD a index.json por sesión: sin datos publicados no se pide un 404 por cada línea.
async function areStaticRoutesAvailable() {
    if (!isStaticBusRoutesEnabled()) return false;
    if (staticRoutesState.available !== null) return staticRoutesState.available;
    if (!staticRoutesState.availablePromise) {
        staticRoutesState.availablePromise = fetchStaticRouteResource('index.json', 'HEAD')
            .then(result => {
                // Error de red: se reintenta en la próxima selección.
                if (result.ok || result.status === 404) staticRoutesState.available = result.ok;
                return result.ok;
            })
            .finally(() => { staticRoutesState.availablePromise = null; });
    }
    return staticRoutesState.availablePromise;
}

function isStaticRouteFile(data) {
    return !!data && typeof data === 'object' && data.variants && typeof data.variants === 'object';
}

// null = archivo inexistente, inválido o caído (cache negativo corto).
async function loadStaticRouteFile(base) {
    if (!base || !(await areStaticRoutesAvailable())) return null;
    const cache = staticRoutesState.files;
    const cached = readTimedCache(cache, base);
    if (cached) return cached.value;
    if (staticRoutesState.inflight.has(base)) return staticRoutesState.inflight.get(base);

    const cfg = getBusRouteConfig();
    const request = fetchStaticRouteResource(`${encodeURIComponent(base)}.json`)
        .then(result => {
            const data = result.ok && isStaticRouteFile(result.data) ? result.data : null;
            writeTimedCache(cache, base, data, data ? cfg.cacheTtlMs : cfg.negativeCacheTtlMs);
            return data;
        })
        .finally(() => staticRoutesState.inflight.delete(base));
    staticRoutesState.inflight.set(base, request);
    return request;
}

function decodeStaticPolyline(encoded) {
    const points = [];
    const text = (encoded || '').toString();
    let index = 0;
    let lat = 0;
    let lon = 0;
    while (index < text.length) {
        const deltas = [0, 0];
        for (let axis = 0; axis < 2; axis += 1) {
            let result = 0;
            let shift = 0;
            let byte;
            do {
                byte = text.charCodeAt(index++) - 63;
                result |= (byte & 0x1f) << shift;
                shift += 5;
            } while (byte >= 0x20 && index < text.length);
            deltas[axis] = (result & 1) ? ~(result >> 1) : (result >> 1);
        }
        lat += deltas[0];
        lon += deltas[1];
        points.push({ lat: lat / 1e5, lon: lon / 1e5 });
    }
    return points;
}

// Adapta una variante estática a lo que devolvía el worker: 'trayecto' = /info-trayecto
// ({ info, shape, stops }); 'recorrido' = un elemento de /buscar-linea ({ ..., shape }).
function adaptStaticRouteVariant(file, variantId, mode) {
    const variant = file?.variants?.[variantId];
    if (!variant) return null;
    if (!variant._decodedShape) variant._decodedShape = decodeStaticPolyline(variant.shape);

    const base = {
        route_id: variant.route_id,
        route_short_name: variant.short || '',
        shape_id: variantId,
        trip_id: variant.trip_id || '',
        trip_headsign: variant.headsign || '',
        direction_id: variant.direction
    };
    if (mode === 'recorrido') return { ...base, source: 'static', shape: variant._decodedShape };

    const stops = (Array.isArray(variant.stops) ? variant.stops : [])
        .map((stopId, index) => {
            const stop = file.stops?.[stopId];
            if (!Array.isArray(stop)) return null;
            return { stop_id: stopId, stop_name: stop[0], name: stop[0], lat: stop[1], lon: stop[2], stop_sequence: index };
        })
        .filter(Boolean);

    return {
        info: { ...base, agency_name: file.agencies?.[variant.agency_id] || '', source: 'static' },
        shape: variant._decodedShape,
        stops
    };
}

// Join con el tiempo real: route_id de vehiclePositionsSimple = route_id del GTFS (un route_id
// por ramal y sentido). Si la línea del archivo no coincide (feed de otra versión) se descarta
// y se elige por línea + sentido + cercanía. La distancia al ancla se valida siempre.
function pickStaticVariantForVehicle(file, routeId, lineShortName, direction, anchorCoordinates) {
    const lineToken = normalizeLineToken(lineShortName);
    const directionKey = direction === undefined || direction === null || direction === '' ? '' : String(direction);
    const entry = routeId ? file.routes?.[String(routeId)] : null;

    if (entry && (!lineToken || normalizeLineToken(entry.short) === lineToken)) {
        const dirs = entry.dirs || {};
        const dirValues = Object.values(dirs);
        const variantId = (directionKey && dirs[directionKey]) || (dirValues.length === 1 ? dirValues[0] : null);
        const routeInfo = variantId ? adaptStaticRouteVariant(file, variantId, 'trayecto') : null;
        if (routeInfo && hasValidRouteShape(routeInfo, anchorCoordinates)) {
            return { routeInfo, strong: true, match: 'route_id' };
        }
    }

    if (!lineToken) return { routeInfo: null, rejectedOnlyByDistance: false };
    let best = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let sawCandidate = false;
    Object.entries(file.variants || {}).forEach(([variantId, variant]) => {
        if (normalizeLineToken(variant.short) !== lineToken) return;
        if (directionKey && String(variant.direction) !== directionKey) return;
        const routeInfo = adaptStaticRouteVariant(file, variantId, 'trayecto');
        if (!routeInfo || routeInfo.shape.length < 2) return;
        sawCandidate = true;
        const distance = anchorCoordinates ? getMinDistanceToShapeMeters(routeInfo.shape, anchorCoordinates) : 0;
        if (distance < bestDistance) {
            best = routeInfo;
            bestDistance = distance;
        }
    });

    if (best && hasValidRouteShape(best, anchorCoordinates)) return { routeInfo: best, strong: false, match: 'line' };
    return { routeInfo: null, rejectedOnlyByDistance: sawCandidate };
}

// { handled: false } = no hay datos estáticos para esta línea (se usa el worker).
async function fetchStaticRouteInfo(routeId, lineShortName, direction, anchorCoordinates) {
    const file = await loadStaticRouteFile(getStaticRouteFileBase(lineShortName || ''));
    if (!file) return { handled: false };
    return { handled: true, ...pickStaticVariantForVehicle(file, routeId, lineShortName, direction, anchorCoordinates) };
}

async function fetchStaticLineSearchInfo(numero, compactNumero) {
    const file = await loadStaticRouteFile(getStaticRouteFileBase(numero));
    if (!file) return { handled: false };
    const recorridos = Object.keys(file.variants)
        .map(variantId => adaptStaticRouteVariant(file, variantId, 'recorrido'))
        .filter(Boolean);
    const selected = selectRecorridosForLine(recorridos, compactNumero);
    return { handled: true, data: selected.length > 0 ? { recorridos: selected, source: 'static' } : null };
}

async function fetchRouteInfo(routeId, lineShortName, tripCandidates, direction, requestBudget, anchorCoordinates) {
    if (!globalThis.isFeatureEnabled('busRouteOverlay')) return null;

    const tripKey = Array.isArray(tripCandidates) ? tripCandidates.join('|') : '';
    const routeKey = `${routeId || ''}::${lineShortName || ''}::${tripKey}::${direction ?? ''}`;
    const routeCache = globalThis.markerState.busRouteCache;
    const cached = readTimedCache(routeCache, routeKey);
    if (cached) {
        if (!cached.value) return null;
        // Sin trip_id el recorrido se aceptó por cercanía a otro vehículo: se revalida con este ancla.
        if (cached.strong || hasValidRouteShape(cached.value, anchorCoordinates)) return cached.value;
        return null;
    }

    const cfg = getBusRouteConfig();
    const staticResult = await fetchStaticRouteInfo(routeId, lineShortName, direction, anchorCoordinates);
    if (staticResult.handled) {
        if (staticResult.routeInfo) {
            writeTimedCache(routeCache, routeKey, staticResult.routeInfo, cfg.cacheTtlMs, { strong: staticResult.strong });
            return staticResult.routeInfo;
        }
        if (!staticResult.rejectedOnlyByDistance) writeTimedCache(routeCache, routeKey, null, cfg.negativeCacheTtlMs);
        return null;
    }

    const queryCandidates = buildRouteQueryCandidates(routeId, lineShortName, tripCandidates);
    if (queryCandidates.length === 0) return null;

    let triedAllCandidates = true;
    let rejectedOnlyByDistance = false;

    for (const candidate of queryCandidates) {
        if (requestBudget && requestBudget.remaining <= 0) {
            triedAllCandidates = false;
            break;
        }
        const params = buildInfoTrayectoParams(candidate, direction);
        if (requestBudget) requestBudget.remaining -= 1;

        const infoTrayectoPath = getConfiguredPath('busInfoTrayecto', '/info-trayecto');
        const response = await globalThis.fetchAPI(`${infoTrayectoPath}?${params.toString()}`, {
            retryMax: cfg.retryMax,
            retryDelayMs: cfg.retryDelayMs
        });
        if (shouldAcceptRouteCandidate(response, candidate, anchorCoordinates)) {
            const strong = Boolean(candidate?.trip_id || candidate?.tip_id);
            writeTimedCache(routeCache, routeKey, response.data, cfg.cacheTtlMs, { strong });
            return response.data;
        }

        if (response?.success && hasRenderableRouteShape(response.data) && hasValidRouteShape(response.data, null)) {
            rejectedOnlyByDistance = true;
        }
    }

    // Vacío/fallido para todos los candidatos: negativo corto. Si se descartó solo por distancia
    // al ancla, otro vehículo de la misma línea puede servirlo, así que no se cachea.
    if (triedAllCandidates && !rejectedOnlyByDistance) {
        writeTimedCache(routeCache, routeKey, null, cfg.negativeCacheTtlMs);
    }
    return null;
}

function shouldAcceptRouteCandidate(response, candidate, anchorCoordinates) {
    if (!response?.success || !response?.data) return false;
    if (!hasRenderableRouteShape(response.data)) return false;

    const hasStrongTripHint = Boolean(candidate?.trip_id || candidate?.tip_id);
    if (hasStrongTripHint) return true;

    return hasValidRouteShape(response.data, anchorCoordinates);
}

function buildRouteQueryCandidates(routeId, lineShortName, tripCandidates) {
    const cfg = getBusRouteConfig();
    const candidates = [];
    const normalizedTripCandidates = Array.from(new Set((tripCandidates || [])
        .map(value => (value || '').toString().trim())
        .filter(Boolean))).slice(0, cfg.maxTripCandidates);

    normalizedTripCandidates.forEach(candidateTrip => {
        candidates.push({ trip_id: candidateTrip, tip_id: candidateTrip, linea: lineShortName || '' });
        if (candidateTrip.includes('-')) {
            candidates.push({ trip_id: candidateTrip.replaceAll('-', ''), linea: lineShortName || '' });
        }
    });

    if (candidates.length === 0) {
        if (lineShortName) candidates.push({ linea: lineShortName });
        else if (routeId) candidates.push({ linea: routeId });
    }

    return candidates;
}

function buildInfoTrayectoParams(candidate, direction) {
    const params = new URLSearchParams();
    if (candidate.trip_id) params.set('trip_id', candidate.trip_id);
    if (candidate.tip_id) params.set('tip_id', candidate.tip_id);
    if (candidate.linea) params.set('linea', candidate.linea);
    if (direction !== undefined && direction !== null) params.set('direction', direction);
    return params;
}

async function fetchLineSearchInfo(numero) {
    if (!globalThis.isFeatureEnabled('busLineSearchOverlay')) return null;

    const normalizedNumero = normalizeText(numero);
    if (!normalizedNumero) return null;
    const compactNumero = normalizeLineToken(numero);
    const cacheKey = compactNumero || normalizedNumero;
    const cache = globalThis.markerState.busLineSearchCache;
    const cached = readTimedCache(cache, cacheKey);
    if (cached) return cached.value;

    const cfg = getBusRouteConfig();
    const staticResult = await fetchStaticLineSearchInfo(numero, compactNumero);
    if (staticResult.handled) {
        writeTimedCache(cache, cacheKey, staticResult.data, staticResult.data ? cfg.cacheTtlMs : cfg.negativeCacheTtlMs);
        return staticResult.data;
    }

    const searchLinePath = getConfiguredPath('busSearchLine', '/buscar-linea');
    const baseDigits = getStaticRouteFileBase(numero);
    const seenCandidates = new Set();
    const queryCandidates = [
        (numero || '').toString().trim(),
        compactNumero,
        baseDigits
    ].filter(candidate => {
        if (!candidate) return false;
        const key = candidate.toLowerCase();
        if (seenCandidates.has(key)) return false;
        seenCandidates.add(key);
        return true;
    });

    for (const candidate of queryCandidates) {
        const response = await globalThis.fetchAPI(`${searchLinePath}?numero=${encodeURIComponent(candidate)}`);
        if (!response.success || !response.data) continue;

        let normalizedData = null;
        if (Array.isArray(response.data)) {
            normalizedData = { recorridos: response.data };
        } else if (Array.isArray(response.data?.recorridos)) {
            normalizedData = response.data;
        }

        if (!normalizedData) continue;

        let recorridos = selectRecorridosForLine(normalizedData.recorridos, compactNumero);
        if (recorridos.length === 0 && baseDigits && baseDigits !== compactNumero) {
            recorridos = selectRecorridosForLine(normalizedData.recorridos, baseDigits);
        }
        if (recorridos.length === 0) continue;

        const lineData = { ...normalizedData, recorridos };
        writeTimedCache(cache, cacheKey, lineData, cfg.cacheTtlMs);
        return lineData;
    }

    writeTimedCache(cache, cacheKey, null, cfg.negativeCacheTtlMs);
    return null;
}

function getRecorridoShortName(recorrido) {
    return (recorrido?.route_short_name || recorrido?.routeShortName || recorrido?.short_name || '').toString();
}

// /buscar-linea usa LIKE 'N%' (60 -> 60, 60A, 600...): exacta primero; si no, prefijo con límite.
function selectRecorridosForLine(recorridos, queryToken) {
    const source = Array.isArray(recorridos) ? recorridos : [];
    if (!queryToken) return source;

    const tokenized = source.map(recorrido => ({ recorrido, token: normalizeLineToken(getRecorridoShortName(recorrido)) }));
    if (!tokenized.some(item => item.token)) return source;

    const exact = tokenized.filter(item => item.token === queryToken);
    const selected = exact.length > 0
        ? exact
        : tokenized.filter(item => matchesLineToken(item.token, queryToken));
    return selected.map(item => item.recorrido);
}

function getShapePointsFromRecorrido(recorrido) {
    let shape = [];
    if (Array.isArray(recorrido?.shape)) {
        shape = recorrido.shape;
    } else if (Array.isArray(recorrido?.points)) {
        shape = recorrido.points;
    }

    return shape
        .map(point => parseLatLon(point))
        .filter(Boolean)
        .map(point => [point.lat, point.lon]);
}

function hasValidRouteShape(routeData, anchorCoordinates) {
    const cfg = getBusRouteConfig();
    const shape = Array.isArray(routeData?.shape) ? routeData.shape : [];
    const shapeSize = shape.length;
    if (shapeSize < getMinShapePointsFor(routeData, cfg)) return false;

    if (!anchorCoordinates) return true;
    const minDistance = getMinDistanceToShapeMeters(shape, anchorCoordinates);
    if (!Number.isFinite(minDistance)) return false;

    return minDistance <= cfg.maxShapeDistanceMeters;
}

function hasRenderableRouteShape(routeData) {
    const shape = Array.isArray(routeData?.shape) ? routeData.shape : [];
    let validPoints = 0;
    for (const point of shape) {
        if (parseLatLon(point)) validPoints += 1;
        if (validPoints >= 2) return true;
    }
    return false;
}

function normalizeHeadsign(value) {
    return normalizeText(value || '').replaceAll(/\s+/g, ' ').trim();
}

function shapeFromRecorrido(recorrido) {
    if (Array.isArray(recorrido?.shape)) return recorrido.shape;
    if (Array.isArray(recorrido?.points)) return recorrido.points;
    return [];
}

function scoreRecorridoForVehicle(recorrido, selectedVehicle, anchorCoordinates, cfg) {
    const unscored = { score: Number.POSITIVE_INFINITY, distance: Number.POSITIVE_INFINITY };
    const shape = shapeFromRecorrido(recorrido);
    if (shape.length < getMinShapePointsFor(recorrido, cfg)) return unscored;

    const distance = getMinDistanceToShapeMeters(shape, anchorCoordinates);
    if (!Number.isFinite(distance)) return unscored;

    const selectedHeadsign = normalizeHeadsign(selectedVehicle?.trip_headsign);
    const recorridoHeadsign = normalizeHeadsign(recorrido?.trip_headsign);

    let score = distance;
    if (selectedHeadsign && recorridoHeadsign) {
        if (selectedHeadsign === recorridoHeadsign) score -= 300;
        else if (selectedHeadsign.includes(recorridoHeadsign) || recorridoHeadsign.includes(selectedHeadsign)) score -= 120;
    }

    return { score, distance };
}

function pickBestRecorridoForVehicle(recorridos, selectedVehicle, anchorCoordinates) {
    const cfg = getBusRouteConfig();
    let best = null;
    let bestScore = Number.POSITIVE_INFINITY;
    let bestDistance = Number.POSITIVE_INFINITY;

    recorridos.forEach(recorrido => {
        const { score, distance } = scoreRecorridoForVehicle(recorrido, selectedVehicle, anchorCoordinates, cfg);
        if (score < bestScore) {
            best = recorrido;
            bestScore = score;
            bestDistance = distance;
        }
    });

    if (!best || bestDistance > cfg.maxShapeDistanceMeters) return null;
    const shape = shapeFromRecorrido(best);

    return {
        info: {
            route_short_name: best?.route_short_name || best?.routeShortName || best?.short_name || globalThis.getVehicleShortName?.(selectedVehicle) || '',
            trip_headsign: best?.trip_headsign || selectedVehicle?.trip_headsign || '',
            source: 'buscar-linea',
            fromStatic: best?.source === 'static'
        },
        shape,
        stops: []
    };
}

async function fetchRouteInfoFromLineSearch(selectedVehicle, requestBudget, anchorCoordinates) {
    if (!requestBudget || requestBudget.remaining <= 0) return null;

    const lineQuery = (globalThis.getVehicleShortName?.(selectedVehicle) || selectedVehicle?.route_id || '').toString().trim();
    if (!lineQuery) return null;

    requestBudget.remaining -= 1;
    const lineInfo = await fetchLineSearchInfo(lineQuery);
    const recorridos = Array.isArray(lineInfo?.recorridos) ? lineInfo.recorridos : [];
    if (recorridos.length === 0) return null;

    return pickBestRecorridoForVehicle(recorridos, selectedVehicle, anchorCoordinates);
}

Object.assign(globalThis, { getConfiguredPath, getBusRouteConfig, getMinDistanceToShapeMeters, getMinShapePointsFor, isBusRouteRecentlyMissed, markBusRouteMiss, clearBusRouteMiss, readTimedCache, writeTimedCache, staticRoutesState, isStaticBusRoutesEnabled, getStaticRoutesBaseUrl, getStaticRouteFileBase, fetchStaticRouteResource, areStaticRoutesAvailable, isStaticRouteFile, loadStaticRouteFile, decodeStaticPolyline, adaptStaticRouteVariant, pickStaticVariantForVehicle, fetchStaticRouteInfo, fetchStaticLineSearchInfo, fetchRouteInfo, shouldAcceptRouteCandidate, buildRouteQueryCandidates, buildInfoTrayectoParams, fetchLineSearchInfo, getRecorridoShortName, selectRecorridosForLine, getShapePointsFromRecorrido, hasValidRouteShape, hasRenderableRouteShape, normalizeHeadsign, shapeFromRecorrido, scoreRecorridoForVehicle, pickBestRecorridoForVehicle, fetchRouteInfoFromLineSearch });
export { getConfiguredPath, getBusRouteConfig, getMinDistanceToShapeMeters, getMinShapePointsFor, isBusRouteRecentlyMissed, markBusRouteMiss, clearBusRouteMiss, readTimedCache, writeTimedCache, staticRoutesState, isStaticBusRoutesEnabled, getStaticRoutesBaseUrl, getStaticRouteFileBase, fetchStaticRouteResource, areStaticRoutesAvailable, isStaticRouteFile, loadStaticRouteFile, decodeStaticPolyline, adaptStaticRouteVariant, pickStaticVariantForVehicle, fetchStaticRouteInfo, fetchStaticLineSearchInfo, fetchRouteInfo, shouldAcceptRouteCandidate, buildRouteQueryCandidates, buildInfoTrayectoParams, fetchLineSearchInfo, getRecorridoShortName, selectRecorridosForLine, getShapePointsFromRecorrido, hasValidRouteShape, hasRenderableRouteShape, normalizeHeadsign, shapeFromRecorrido, scoreRecorridoForVehicle, pickBestRecorridoForVehicle, fetchRouteInfoFromLineSearch };
