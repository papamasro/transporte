// Recorridos de colectivos sobre GTFS estático y ruteo peatonal por calles (OSRM foot).
// ─── Búsqueda de colectivos usando recorridos GTFS estáticos ────────────────
// Usa loadStaticRouteFile y decodeStaticPolyline de markers-bus-overlay.js.
// Fallback a estimación si los archivos estáticos no están disponibles.

// Mínima fracción del recorrido (0-1) que debe haber entre el punto de subida y bajada.
// Evita rutas donde origen y destino están en el mismo segmento extremo del recorrido.
const BUS_MIN_COVERAGE = 0.05;
// Máximo de líneas candidatas a evaluar (por performance)
const BUS_MAX_CANDIDATES = 60;
// Máximo de líneas en el resultado
const BUS_MAX_RESULTS = 2;

// Encuentra el índice del punto del shape más cercano a un punto geográfico,
// dentro del radio dado. Devuelve -1 si ningún punto está en rango.
// Modelo físico de tiempo de viaje del colectivo: cuando conocemos la cantidad real de paradas del tramo,
// combina marcha (~27 km/h) + detención por parada (~26 s), capturando recorridos con menos paradas sin bonos arbitrarios.
// Si no conocemos paradas, ajusta la velocidad comercial por longitud (13,5 km/h en tramos cortos hasta 20 km/h en largos).
function estimateBusRideMinutes(distMeters, stopsCount = null) {
    const d = Math.max(0, Number(distMeters) || 0);
    if (Number.isFinite(Number(stopsCount)) && Number(stopsCount) >= 1) {
        const rawSec = (d / 7.5) + Number(stopsCount) * 26;
        const minSec = d > 0 ? (d / (42 * 1000 / 3600)) : 180;
        const maxSec = d > 0 ? (d / (10 * 1000 / 3600)) : 180;
        return Math.max(3, Math.round(Math.min(maxSec, Math.max(minSec, rawSec)) / 60));
    }
    const kmh = d <= 2000 ? 13.5 : (d >= 10000 ? 20 : 13.5 + (d - 2000) / 8000 * 6.5);
    return Math.max(3, Math.round(d / (kmh * 1000 / 60)));
}
function findNearestShapePoint(shape, lat, lon, radiusM) {
    let bestIdx = -1;
    let bestDist = radiusM;
    for (let i = 0; i < shape.length; i++) {
        const pt = shape[i];
        const d = haversineMeters(lat, lon, pt.lat, pt.lon);
        if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
        }
    }
    return { idx: bestIdx, dist: bestDist };
}

// Calcula la distancia acumulada en metros de un segmento del shape (de idxA a idxB inclusive).
function shapeSegmentLengthM(shape, idxA, idxB) {
    let total = 0;
    const start = Math.min(idxA, idxB);
    const end = Math.max(idxA, idxB);
    for (let i = start; i < end; i++) {
        total += haversineMeters(shape[i].lat, shape[i].lon, shape[i + 1].lat, shape[i + 1].lon);
    }
    return total;
}

// Intenta encontrar líneas de colectivo con recorridos reales que conecten origen y destino.
// Devuelve array de opciones (puede ser vacío si los estáticos no están disponibles).
async function findBusRoutesFromStatic(origin, destination) {
    // Verificar que las funciones de markers-bus-overlay.js están disponibles
    if (typeof loadStaticRouteFile !== 'function' ||
        typeof decodeStaticPolyline !== 'function' ||
        typeof getStaticRouteFileBase !== 'function') {
        return [];
    }

    // Verificar que los recorridos estáticos están disponibles (HEAD a index.json)
    let available = false;
    try {
        available = await areStaticRoutesAvailable();
    } catch {
        return [];
    }
    if (!available) return [];

    // Leer el index para obtener la lista de líneas
    let indexData = null;
    try {
        const result = await fetchStaticRouteResource('index.json');
        if (result.ok && result.data && typeof result.data.lines === 'object') {
            indexData = result.data;
        }
    } catch {
        return [];
    }
    if (!indexData) return [];

    const lineNames = Object.keys(indexData.lines || {});
    // Limitar candidatos para no hacer demasiados fetch
    const candidates = lineNames.slice(0, BUS_MAX_CANDIDATES);

    // Archivos únicos a cargar (varias líneas pueden compartir archivo por número base)
    const fileBases = new Set(candidates.map(name => {
        const info = indexData.lines[name];
        return info && info.file ? info.file : getStaticRouteFileBase(name);
    }));

    const results = [];

    for (const base of fileBases) {
        if (results.length >= BUS_MAX_RESULTS) break;
        let file = null;
        try {
            file = await loadStaticRouteFile(base);
        } catch {
            continue;
        }
        if (!file || !file.variants) continue;

        // Evaluar cada variante del archivo
        for (const [variantId, variant] of Object.entries(file.variants)) {
            if (results.length >= BUS_MAX_RESULTS) break;
            const encoded = variant.shape;
            if (!encoded) continue;

            // Decodificar shape (cacheado en _decodedShape por adaptStaticRouteVariant)
            if (!variant._decodedShape) {
                variant._decodedShape = decodeStaticPolyline(encoded);
            }
            const shape = variant._decodedShape;
            if (!shape || shape.length < 4) continue;

            // Buscar punto del shape más cercano al origen (dentro del máximo de cuadras elegido)
            const busStopRadius = getMaxWalkRadiusMeters();
            const nearO = findNearestShapePoint(shape, origin.lat, origin.lon, busStopRadius);
            if (nearO.idx === -1) continue;

            // Buscar punto del shape más cercano al destino
            const nearD = findNearestShapePoint(shape, destination.lat, destination.lon, busStopRadius);
            if (nearD.idx === -1) continue;
            if (nearO.dist + nearD.dist > busStopRadius) continue;

            // El colectivo debe recorrer el trayecto en la dirección correcta
            // (el índice de bajada debe ser mayor que el de subida)
            if (nearD.idx <= nearO.idx) continue;

            // Verificar que hay suficiente recorrido entre los dos puntos
            const coverage = (nearD.idx - nearO.idx) / (shape.length - 1);
            if (coverage < BUS_MIN_COVERAGE) continue;

            // Calcular distancias y tiempos
            const walk1Dist = Math.round(nearO.dist * 1.25);
            const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
            const walk2Dist = Math.round(nearD.dist * 1.25);
            const walk2Min = Math.max(1, Math.round(walk2Dist / 80));

            // Distancia real del recorrido en colectivo (siguiendo el shape)
            const busDist = Math.round(shapeSegmentLengthM(shape, nearO.idx, nearD.idx) * 1.05);

            const lineShort = variant.short || base;
            const headsign = variant.headsign || '';

            // Coordenadas reales del tramo en colectivo (subconjunto del shape)
            const busCoords = shape.slice(nearO.idx, nearD.idx + 1).map(pt => [pt.lat, pt.lon]);

            // Punto de subida (parada más cercana al origen, o punto del shape)
            const boardPt = shape[nearO.idx];
            // Punto de bajada
            const alightPt = shape[nearD.idx];

            // Buscar paradas del variant cerca del punto de subida, bajada y paradas intermedias
            let boardStop = null;
            let alightStop = null;
            let boardStopIdx = -1;
            let alightStopIdx = -1;
            if (Array.isArray(variant.stops) && file.stops) {
                let bestBoardDist = 300;
                let bestAlightDist = 300;
                variant.stops.forEach((stopId, idx) => {
                    const stopData = file.stops[stopId];
                    if (!Array.isArray(stopData) || stopData.length < 3) return;
                    const sLat = stopData[1];
                    const sLon = stopData[2];
                    const dBoard = haversineMeters(boardPt.lat, boardPt.lon, sLat, sLon);
                    const dAlight = haversineMeters(alightPt.lat, alightPt.lon, sLat, sLon);
                    if (dBoard < bestBoardDist) {
                        bestBoardDist = dBoard;
                        boardStop = { name: stopData[0], lat: sLat, lon: sLon };
                        boardStopIdx = idx;
                    }
                    if (dAlight < bestAlightDist) {
                        bestAlightDist = dAlight;
                        alightStop = { name: stopData[0], lat: sLat, lon: sLon };
                        alightStopIdx = idx;
                    }
                });
            }

            const legStops = [];
            if (boardStopIdx >= 0 && alightStopIdx > boardStopIdx && Array.isArray(variant.stops) && file.stops) {
                for (let idx = boardStopIdx; idx <= alightStopIdx; idx += 1) {
                    const stopData = file.stops[variant.stops[idx]];
                    if (!Array.isArray(stopData) || stopData.length < 3) continue;
                    legStops.push({
                        name: stopData[0],
                        lat: stopData[1],
                        lon: stopData[2],
                        role: idx === boardStopIdx ? 'board' : (idx === alightStopIdx ? 'alight' : 'stop')
                    });
                }
            } else {
                if (boardStop) legStops.push({ name: boardStop.name, lat: boardStop.lat, lon: boardStop.lon, role: 'board' });
                if (alightStop) legStops.push({ name: alightStop.name, lat: alightStop.lat, lon: alightStop.lon, role: 'alight' });
            }

            const stopsCount = legStops.length >= 2 ? legStops.length - 1 : null;
            const busMin = estimateBusRideMinutes(busDist, stopsCount);
            const totalDurationMin = walk1Min + 5 + busMin + walk2Min; // 5 min espera promedio (luego sincronizada con horarios/GPS)

            const boardName = boardStop?.name || `Parada ${lineShort}`;
            const alightName = alightStop?.name || `Parada ${lineShort} (bajada)`;
            const boardLatLon = boardStop ? [boardStop.lat, boardStop.lon] : [boardPt.lat, boardPt.lon];
            const alightLatLon = alightStop ? [alightStop.lat, alightStop.lon] : [alightPt.lat, alightPt.lon];

            // Color de la línea (desde cache activo de colectivos si está disponible)
            let badgeColor = '#4f46e5';
            if (typeof getColor === 'function') badgeColor = getColor('bus', lineShort);

            // Evitar duplicados: si ya hay una variante de la misma línea base, saltear
            const lineBase = lineShort.replace(/[^0-9]/g, '') || lineShort;
            const alreadyAdded = results.some(r => (r._lineBase || '') === lineBase);
            if (alreadyAdded) continue;

            // Tramo previo del shape (hasta 6 km antes de la parada) para estimar colectivos acercándose
            const approachCoords = [];
            if (nearO.idx > 0) {
                let approachAcc = 0;
                let prevPt = { lat: boardLatLon[0], lon: boardLatLon[1] };
                approachCoords.push(boardLatLon);
                for (let i = nearO.idx; i >= 0; i -= 1) {
                    const sPt = shape[i];
                    const stepM = haversineMeters(sPt.lat, sPt.lon, prevPt.lat, prevPt.lon);
                    if (stepM < 1) continue;
                    approachCoords.push([sPt.lat, sPt.lon]);
                    approachAcc += stepM;
                    prevPt = sPt;
                    if (approachAcc >= 6000) break;
                }
                approachCoords.reverse();
            }

            const route = {
                id: `bus-${variantId}`,
                type: 'bus',
                title: `Línea ${lineShort}`,
                _lineBase: lineBase,
                durationMin: totalDurationMin,
                distanceMeters: walk1Dist + busDist + walk2Dist,
                summaryPills: [
                    { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                    { icon: '🚌', text: `Línea ${lineShort}${headsign ? ` → ${headsign}` : ''}`, color: badgeColor },
                    { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
                ],
                legs: [
                    {
                        mode: 'walk',
                        distanceMeters: walk1Dist,
                        durationMin: walk1Min,
                        fromName: origin.label || 'Origen',
                        toName: boardName,
                        coords: [[origin.lat, origin.lon], boardLatLon]
                    },
                    {
                        mode: 'bus',
                        lineName: `Línea ${lineShort}`,
                        color: badgeColor,
                        durationMin: busMin,
                        distanceMeters: busDist,
                        headsign,
                        ...(Number.isFinite(Number(variant.dir)) ? { directionId: Number(variant.dir) } : {}),
                        ...(approachCoords.length >= 2 ? { approachCoords } : {}),
                        fromName: boardName,
                        toName: alightName,
                        coords: busCoords,
                        stops: legStops
                    },
                    {
                        mode: 'walk',
                        distanceMeters: walk2Dist,
                        durationMin: walk2Min,
                        fromName: alightName,
                        toName: destination.label || 'Destino',
                        coords: [alightLatLon, [destination.lat, destination.lon]]
                    }
                ],
                steps: [
                    { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} hasta la parada de Línea ${lineShort} (~${walk1Min} min)` },
                    { icon: '🚌', text: `Tomar Línea ${lineShort}${headsign ? ` hacia ${headsign}` : ''} (~${busMin} min, ${formatDistanceText(busDist)})` },
                    { icon: '🚶', text: `Bajar en ${alightName} y caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
                ]
            };

            results.push(route);
        }
    }

    // Limpiar campo interno antes de devolver
    results.forEach(r => { delete r._lineBase; });
    return results;
}

function formatRouteBusStopLabel(rawName) {
    const text = String(rawName || '').trim();
    if (!text) return '';
    return typeof formatBusStopName === 'function' ? formatBusStopName(text) : text;
}

function normalizeBusRouteStopNames(route) {
    const replacements = [];
    const registerRaw = raw => {
        const cleanRaw = String(raw || '').trim();
        if (!cleanRaw) return cleanRaw;
        const formatted = formatRouteBusStopLabel(cleanRaw);
        if (formatted && formatted !== cleanRaw) {
            replacements.push([cleanRaw, formatted]);
        }
        return formatted || cleanRaw;
    };

    const legs = (route.legs || []).map(leg => {
        const nextLeg = { ...leg };
        if (leg.mode === 'bus') {
            if (nextLeg.fromName) nextLeg.fromName = registerRaw(nextLeg.fromName);
            if (nextLeg.toName) nextLeg.toName = registerRaw(nextLeg.toName);
            if (Array.isArray(nextLeg.stops)) {
                nextLeg.stops = nextLeg.stops.map(s => (s?.name ? { ...s, name: registerRaw(s.name) } : s));
            }
        } else if (leg.mode === 'walk') {
            if (nextLeg.fromName && nextLeg.fromName !== 'Origen') nextLeg.fromName = registerRaw(nextLeg.fromName);
            if (nextLeg.toName && nextLeg.toName !== 'Destino') nextLeg.toName = registerRaw(nextLeg.toName);
        }
        return nextLeg;
    });

    // Reemplazar nombres crudos más largos primero para no romper subcadenas
    const uniqueReplacements = Array.from(new Map(replacements).entries())
        .sort((a, b) => b[0].length - a[0].length);
    const steps = (route.steps || []).map(step => {
        if (!step?.text || uniqueReplacements.length === 0) return step;
        let text = step.text;
        for (const [raw, formatted] of uniqueReplacements) {
            if (text.includes(raw)) text = text.split(raw).join(formatted);
        }
        return { ...step, text };
    });

    return { ...route, legs, steps };
}

async function findBusRouteOptions(origin, destination) {
    const useStaticFallback = async () => {
        try {
            return await findBusRoutesFromStatic(origin, destination);
        } catch (error) {
            console.warn('No se pudieron cargar recorridos estáticos de colectivos:', error);
            return [];
        }
    };
    if (typeof fetchAPI !== 'function') return useStaticFallback();

    const path = globalThis.APP_CONFIG?.PATHS?.busRoutePlan || '/planificar-colectivo';
    // Redondear a grilla de ~55 m (0.0005°): coincide con la clave del Worker y habilita HITs en Workers Edge Cache.
    const snapCoord = value => (Math.round(Number(value) * 2000) / 2000).toFixed(4);
    const endpoint = `${path}?origin_lat=${encodeURIComponent(snapCoord(origin.lat))}&origin_lon=${encodeURIComponent(snapCoord(origin.lon))}`
        + `&destination_lat=${encodeURIComponent(snapCoord(destination.lat))}&destination_lon=${encodeURIComponent(snapCoord(destination.lon))}`
        + `&max_walk=${getMaxWalkRadiusMeters()}`;
    const response = await fetchAPI(endpoint);
    if (!response?.success) return useStaticFallback();
    if (!Array.isArray(response.data?.routes)) {
        console.warn('El Worker respondió con un formato inválido al planificar colectivos.');
        return useStaticFallback();
    }

    const rawRoutes = response.data.routes
        .filter(route => route?.type === 'bus' && Number.isFinite(route.durationMin) &&
            Array.isArray(route.legs) && Array.isArray(route.steps) && Array.isArray(route.summaryPills))
        .map(route => {
            const normalized = normalizeBusRouteStopNames(route);
            const firstWalk = normalized.legs.find(leg => leg.mode === 'walk');
            const lastWalk = [...normalized.legs].reverse().find(leg => leg.mode === 'walk');
            if (firstWalk) {
                firstWalk.fromName = origin.label || 'Origen';
                if (Array.isArray(firstWalk.coords) && firstWalk.coords.length >= 2) {
                    firstWalk.coords = [[origin.lat, origin.lon], ...firstWalk.coords.slice(1)];
                }
            }
            if (lastWalk) {
                lastWalk.toName = destination.label || 'Destino';
                if (Array.isArray(lastWalk.coords) && lastWalk.coords.length >= 2) {
                    lastWalk.coords = [...lastWalk.coords.slice(0, -1), [destination.lat, destination.lon]];
                }
            }
            return normalized;
        });

    // Agrupar ramales del mismo conjunto de líneas en una sola tarjeta (combinando Común y Expreso/Rápido)
    const seenLineBases = new Map();
    for (const route of rawRoutes) {
        const key = getRouteBusLinesKey(route);
        const existing = seenLineBases.get(key);
        if (!existing) {
            seenLineBases.set(key, route);
        } else if (typeof mergeSameLineBusRoutes === 'function') {
            seenLineBases.set(key, mergeSameLineBusRoutes(existing, route));
        } else if (compareDirectionsRoutes(route, existing) < 0) {
            seenLineBases.set(key, route);
        }
    }
    return Array.from(seenLineBases.values());
}

// ─── Ruteo peatonal por calles (OSRM foot / OpenStreetMap) ───────────────────

const WALK_ROUTER_DEFAULT_URL = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
const WALK_ROUTE_TIMEOUT_MS = 4000;
const WALK_ROUTE_CACHE_MAX = 200;
const WALK_ROUTE_MIN_METERS = 15;
const WALK_ROUTER_RATE_LIMIT_COOLDOWN_MS = 45000;
const walkRouteCache = new Map();
const walkRouteInflight = new Map();
let walkRouterCooldownUntilMs = 0;

function getWalkRouterBaseUrl() {
    return (globalThis.APP_CONFIG?.API?.walkRouterBaseUrl || WALK_ROUTER_DEFAULT_URL).replace(/\/+$/, '');
}

function walkCacheKey(fromLat, fromLon, toLat, toLon) {
    return `${fromLat.toFixed(5)},${fromLon.toFixed(5)}->${toLat.toFixed(5)},${toLon.toFixed(5)}`;
}

function setWalkCacheEntry(key, value) {
    if (walkRouteCache.size >= WALK_ROUTE_CACHE_MAX) {
        const oldestKey = walkRouteCache.keys().next().value;
        if (oldestKey !== undefined) walkRouteCache.delete(oldestKey);
    }
    walkRouteCache.set(key, value);
}

function anchorWalkEndpoints(routedCoords, fromLat, fromLon, toLat, toLon) {
    const result = routedCoords.slice();
    const distFn = typeof haversineMeters === 'function' ? haversineMeters : null;
    const first = result[0];
    if (!distFn || distFn(fromLat, fromLon, first[0], first[1]) > 2) {
        result.unshift([fromLat, fromLon]);
    }
    const last = result[result.length - 1];
    if (!distFn || distFn(toLat, toLon, last[0], last[1]) > 2) {
        result.push([toLat, toLon]);
    }
    return result;
}

async function fetchWalkingStreetPath(fromLat, fromLon, toLat, toLon) {
    if (typeof fetch !== 'function') return null;
    if (!Number.isFinite(fromLat) || !Number.isFinite(fromLon) ||
        !Number.isFinite(toLat) || !Number.isFinite(toLon)) {
        return null;
    }
    if (typeof haversineMeters === 'function' &&
        haversineMeters(fromLat, fromLon, toLat, toLon) < WALK_ROUTE_MIN_METERS) {
        return null;
    }

    const key = walkCacheKey(fromLat, fromLon, toLat, toLon);
    if (walkRouteCache.has(key)) return walkRouteCache.get(key);
    if (walkRouteInflight.has(key)) return walkRouteInflight.get(key);
    if (Date.now() < walkRouterCooldownUntilMs) return null;

    const requestPromise = (async () => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller && typeof setTimeout === 'function'
            ? setTimeout(() => controller.abort(), WALK_ROUTE_TIMEOUT_MS)
            : null;
        try {
            const url = `${getWalkRouterBaseUrl()}/${fromLon},${fromLat};${toLon},${toLat}?overview=full&geometries=geojson&steps=false`;
            const response = await fetch(url, controller ? { signal: controller.signal } : undefined);
            if (response?.status === 429) {
                walkRouterCooldownUntilMs = Date.now() + WALK_ROUTER_RATE_LIMIT_COOLDOWN_MS;
                return null;
            }
            if (!response?.ok) return null;
            const data = await response.json();
            const route = data?.code === 'Ok' && Array.isArray(data.routes) ? data.routes[0] : null;
            const rawCoords = route?.geometry?.coordinates;
            if (!Array.isArray(rawCoords) || rawCoords.length < 2) return null;

            const latLngs = rawCoords
                .map(pt => (Array.isArray(pt) && pt.length >= 2 ? [Number(pt[1]), Number(pt[0])] : null))
                .filter(pt => pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
            if (latLngs.length < 2) return null;

            const coords = anchorWalkEndpoints(latLngs, fromLat, fromLon, toLat, toLon);
            const distanceMeters = Number.isFinite(Number(route.distance)) && Number(route.distance) > 0
                ? Math.round(Number(route.distance))
                : null;
            const result = { coords, distanceMeters };
            setWalkCacheEntry(key, result);
            return result;
        } catch {
            return null;
        } finally {
            if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
        }
    })();

    walkRouteInflight.set(key, requestPromise);
    try {
        return await requestPromise;
    } finally {
        walkRouteInflight.delete(key);
    }
}

async function enrichRouteWalkingLegs(route) {
    if (!route || !Array.isArray(route.legs)) return false;
    const pendingLegs = route.legs.filter(leg =>
        leg && leg.mode === 'walk' && !leg._walkRouted &&
        Array.isArray(leg.coords) && leg.coords.length >= 2
    );
    if (pendingLegs.length === 0) return false;

    let updated = false;
    await Promise.all(pendingLegs.map(async leg => {
        const legIndex = route.legs.indexOf(leg);
        const start = leg.coords[0];
        const end = leg.coords[leg.coords.length - 1];
        if (!Array.isArray(start) || !Array.isArray(end)) return;
        const routed = await fetchWalkingStreetPath(
            Number(start[0]), Number(start[1]),
            Number(end[0]), Number(end[1])
        );
        if (routed && Array.isArray(routed.coords) && routed.coords.length >= 2) {
            leg.coords = routed.coords;
            leg._walkRouted = true;
            if (routed.distanceMeters && legIndex >= 0) {
                syncRouteAfterWalkEnrichment(route, legIndex, routed.distanceMeters);
            }
            updated = true;
        }
    }));
    return updated;
}

function selectDirectionsRoute(index, { fitBounds = true } = {}) {
    const route = directionsState.routes[index];
    if (!route) return;
    directionsState.selectedRouteIndex = index;
    directionsState.step = 'route';
    if (fitBounds) {
        directionsState.cameraMode = 'boarding';
        directionsState.userMovedCamera = false;
    }
    stopDirectionsMapPick();

    // En la lista acordeón mantenemos todas las opciones visibles y expandimos inline la elegida.
    renderDirectionsResults();
    syncDirectionsStepperUI();
    if (typeof syncDirectionsSaveTripButton === 'function') syncDirectionsSaveTripButton();

    if (isMobileSheetViewport() && typeof setSheetState === 'function') {
        const cur = typeof getSheetState === 'function' ? getSheetState() : 'half';
        if (cur === 'full') setSheetState('half', { silent: true });
    }

    // Dibujar el recorrido elegido en el mapa (junto con alternativas / comparados)
    drawDirectionsRoute(route, { fitBounds });
    if (typeof startDirectionsTimingLoop === 'function') startDirectionsTimingLoop();

    // Despertar el polling en vivo para que el bondi/subte/tren se siga moviendo en tiempo real
    if (typeof scheduleNextRefresh === 'function') scheduleNextRefresh();
    if (typeof forceRefreshSource === 'function' && (route.type === 'bus' || route.type === 'subte' || route.type === 'train')) {
        const lastFetchedAt = route.type === 'bus'
            ? Number(globalThis.cache?.busFetchedAt || 0)
            : (route.type === 'subte' ? Number(globalThis.cache?.subteFetchedAt || 0) : 0);
        if (route.type === 'train' || (Date.now() - lastFetchedAt > 15000)) {
            forceRefreshSource(route.type);
        }
    }

    // Enriquecer tramos a pie por calles si aún no fueron ruteados
    const routingId = directionsState.routingRequestId;
    enrichRouteWalkingLegs(route).then(updated => {
        if (!updated) return;
        if (!directionsState.isOpen) return;
        if (directionsState.routingRequestId !== routingId) return;
        if (directionsState.routes[directionsState.selectedRouteIndex] !== route) return;
        if (typeof renderDirectionsResults === 'function') {
            renderDirectionsResults();
        } else {
            refreshDirectionsTimings();
        }
        drawDirectionsRoute(route, { fitBounds: false });
    }).catch(() => {});
}

Object.assign(globalThis, { estimateBusRideMinutes, findNearestShapePoint, shapeSegmentLengthM, findBusRoutesFromStatic, findBusRouteOptions, getWalkRouterBaseUrl, walkCacheKey, setWalkCacheEntry, anchorWalkEndpoints, fetchWalkingStreetPath, enrichRouteWalkingLegs, selectDirectionsRoute, BUS_MIN_COVERAGE, BUS_MAX_CANDIDATES, BUS_MAX_RESULTS, WALK_ROUTER_DEFAULT_URL, WALK_ROUTE_TIMEOUT_MS, WALK_ROUTE_CACHE_MAX, WALK_ROUTE_MIN_METERS, walkRouteCache, walkRouteInflight });
export { estimateBusRideMinutes, findNearestShapePoint, shapeSegmentLengthM, findBusRoutesFromStatic, findBusRouteOptions, getWalkRouterBaseUrl, walkCacheKey, setWalkCacheEntry, anchorWalkEndpoints, fetchWalkingStreetPath, enrichRouteWalkingLegs, selectDirectionsRoute, BUS_MIN_COVERAGE, BUS_MAX_CANDIDATES, BUS_MAX_RESULTS, WALK_ROUTER_DEFAULT_URL, WALK_ROUTE_TIMEOUT_MS, WALK_ROUTE_CACHE_MAX, WALK_ROUTE_MIN_METERS, walkRouteCache, walkRouteInflight };
