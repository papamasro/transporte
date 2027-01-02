// Agrupado geométrico de paradas cercanas por esquina/sentido y consulta al worker.
import { haversineMeters, angleDiffDeg, parseFiniteBearing, offsetLatLonByMeters, parseLatLon } from '../../shared/geo.js';
import { normalizeText } from '../../shared/utils.js';
import { parseBusStopAddress, cleanBusStopHeadsign, normalizeBusStopBaseLines, computeStopBearing, formatBusStopName } from '../markers-ui.js';

const NEARBY_STOP_MERGE_RADIUS_METERS = 45;
const NEARBY_STOP_SAME_STREET_MERGE_METERS = 75;
const NEARBY_STOP_CROSS_STREET_MERGE_METERS = 30;
const NEARBY_STOP_MAX_BEARING_DIFF_DEG = 50;
const NEARBY_STOP_OVERLAP_THRESHOLD_METERS = 26;
const NEARBY_STOP_CURB_OFFSET_METERS = 10;
const NEARBY_STOP_MIN_SEPARATION_METERS = 18;

function bearingDiffDegrees(a, b) {
    return angleDiffDeg(a, b);
}

function normalizeNearbyStopKey(stop) {
    const lat = Number(stop.lat);
    const lon = Number(stop.lon);
    const bearing = parseFiniteBearing(stop?.bearing);
    const sector = bearing === null ? 'x' : String(Math.round(bearing / 45) % 8);
    return `${lat.toFixed(5)}|${lon.toFixed(5)}|${sector}`;
}

function pickBetterStopName(currentName, candidateName) {
    const cur = (currentName || '').toString().trim();
    const cand = (candidateName || '').toString().trim();
    if (!cand || normalizeText(cand) === 'parada') return cur || 'Parada';
    if (!cur || normalizeText(cur) === 'parada') return cand;
    return cand.length > cur.length ? cand : cur;
}

function getStopAddressMeta(name) {
    if (typeof parseBusStopAddress === 'function') return parseBusStopAddress(name);
    return { displayName: (name || 'Parada').toString().trim() || 'Parada', streetKey: '', number: null, parity: null };
}

function mergeStopDestinations(target, source) {
    const merged = { ...(target || {}) };
    if (!source || typeof source !== 'object') return merged;
    Object.entries(source).forEach(([lineKey, list]) => {
        if (!Array.isArray(list) || list.length === 0) return;
        const existing = Array.isArray(merged[lineKey]) ? [...merged[lineKey]] : [];
        const seen = new Set(existing.map(item => normalizeText(item)));
        list.forEach(rawDest => {
            const label = (typeof cleanBusStopHeadsign === 'function' ? cleanBusStopHeadsign(rawDest) : String(rawDest || '')).trim();
            const key = normalizeText(label);
            if (!label || !key || seen.has(key) || existing.length >= 2) return;
            seen.add(key);
            existing.push(label);
        });
        if (existing.length > 0) merged[lineKey] = existing;
    });
    return merged;
}

function areStopsDirectionCompatible(group, stopMeta, stopBearing) {
    if (group.bearing !== null && stopBearing !== null) {
        return bearingDiffDegrees(group.bearing, stopBearing) <= NEARBY_STOP_MAX_BEARING_DIFF_DEG;
    }
    // Sin bearing (fallback / backend viejo): en la misma calle, par e impar son veredas opuestas.
    if (group.streetKey && stopMeta.streetKey && group.streetKey === stopMeta.streetKey
        && group.parity && stopMeta.parity && group.parity !== stopMeta.parity) {
        return false;
    }
    return true;
}

// Cuando el GTFS ubica ida y vuelta sobre el eje de la avenida (< 26 m entre sí), desplaza
// cada parada hacia su vereda derecha (en Argentina se circula por la derecha) para que no se pisen.
function separateOverlappingBusStops(groups) {
    if (!Array.isArray(groups) || groups.length < 2) return groups;
    const shifted = new Set();

    for (let i = 0; i < groups.length; i += 1) {
        for (let j = i + 1; j < groups.length; j += 1) {
            const dist = haversineMeters(groups[i].lat, groups[i].lon, groups[j].lat, groups[j].lon);
            if (dist >= NEARBY_STOP_OVERLAP_THRESHOLD_METERS) continue;

            [i, j].forEach(idx => {
                if (shifted.has(idx)) return;
                const bearing = parseFiniteBearing(groups[idx].bearing);
                if (bearing === null) return;
                const moved = offsetLatLonByMeters(groups[idx].lat, groups[idx].lon, (bearing + 90) % 360, NEARBY_STOP_CURB_OFFSET_METERS);
                groups[idx].displayLat = moved.lat;
                groups[idx].displayLon = moved.lon;
                shifted.add(idx);
            });
        }
    }

    // Segunda pasada: si dos paradas (ej. esquina perpendicular o sin rumbo) siguen encimadas, las separa simétricamente.
    for (let i = 0; i < groups.length; i += 1) {
        for (let j = i + 1; j < groups.length; j += 1) {
            const aLat = groups[i].displayLat ?? groups[i].lat;
            const aLon = groups[i].displayLon ?? groups[i].lon;
            const bLat = groups[j].displayLat ?? groups[j].lat;
            const bLon = groups[j].displayLon ?? groups[j].lon;
            const dist = haversineMeters(aLat, aLon, bLat, bLon);
            if (dist >= NEARBY_STOP_MIN_SEPARATION_METERS) continue;

            const pushEach = (NEARBY_STOP_MIN_SEPARATION_METERS - dist) / 2 + 1;
            const angle = (typeof computeStopBearing === 'function' ? computeStopBearing({ lat: aLat, lon: aLon }, { lat: bLat, lon: bLon }) : null) ?? 90;
            const movedA = offsetLatLonByMeters(aLat, aLon, (angle + 180) % 360, pushEach);
            const movedB = offsetLatLonByMeters(bLat, bLon, angle, pushEach);
            groups[i].displayLat = movedA.lat;
            groups[i].displayLon = movedA.lon;
            groups[j].displayLat = movedB.lat;
            groups[j].displayLon = movedB.lon;
        }
    }

    return groups;
}

// Agrupa postes de la misma cuadra y mismo sentido sin mezclar ida y vuelta en avenidas doble mano.
function groupNearbyBusStops(rawStops, mergeRadiusMeters = NEARBY_STOP_MERGE_RADIUS_METERS) {
    if (!Array.isArray(rawStops) || rawStops.length === 0) return [];
    const sorted = [...rawStops].sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
    const groups = [];

    sorted.forEach(stop => {
        const lat = Number(stop?.lat);
        const lon = Number(stop?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const rawName = (stop?.name || stop?.nombre || 'Parada').toString().trim() || 'Parada';
        const addr = getStopAddressMeta(rawName);
        const bearing = parseFiniteBearing(stop?.bearing);
        const lines = Array.isArray(stop?.lines) ? stop.lines : [];
        const distance = Number.isFinite(Number(stop?.distance)) ? Number(stop.distance) : 0;

        const match = groups.find(group => {
            if (!areStopsDirectionCompatible(group, addr, bearing)) return false;
            const dist = haversineMeters(group.anchorLat, group.anchorLon, lat, lon);
            const bothHaveBearing = group.bearing !== null && bearing !== null;
            if (bothHaveBearing) {
                const sameStreet = Boolean(group.streetKey && addr.streetKey && group.streetKey === addr.streetKey);
                const limit = sameStreet
                    ? Math.max(mergeRadiusMeters, NEARBY_STOP_SAME_STREET_MERGE_METERS)
                    : Math.min(mergeRadiusMeters, NEARBY_STOP_CROSS_STREET_MERGE_METERS);
                return dist <= limit;
            }
            return dist <= mergeRadiusMeters;
        });

        if (!match) {
            const rad = bearing !== null ? bearing * Math.PI / 180 : 0;
            groups.push({
                name: rawName,
                streetKey: addr.streetKey,
                parity: addr.parity,
                anchorLat: lat,
                anchorLon: lon,
                lat,
                lon,
                latSum: lat,
                lonSum: lon,
                count: 1,
                distance,
                bearing,
                bearingSin: bearing !== null ? Math.sin(rad) : 0,
                bearingCos: bearing !== null ? Math.cos(rad) : 0,
                bearingCount: bearing !== null ? 1 : 0,
                lines: Array.from(new Set(lines)),
                destinations: mergeStopDestinations({}, stop?.destinations)
            });
            return;
        }

        // Si ya tenemos dirección real sobre la misma calle, preferimos conservar el nombre más cercano al usuario.
        const sameStreet = Boolean(match.streetKey && addr.streetKey && match.streetKey === addr.streetKey);
        if (!sameStreet) {
            match.name = pickBetterStopName(match.name, rawName);
            if (!match.streetKey && addr.streetKey) match.streetKey = addr.streetKey;
            if (!match.parity && addr.parity) match.parity = addr.parity;
        }
        match.lines = Array.from(new Set([...match.lines, ...lines]));
        match.destinations = mergeStopDestinations(match.destinations, stop?.destinations);
        match.latSum += lat;
        match.lonSum += lon;
        match.count += 1;
        match.lat = match.latSum / match.count;
        match.lon = match.lonSum / match.count;

        if (bearing !== null) {
            const rad = bearing * Math.PI / 180;
            match.bearingSin += Math.sin(rad);
            match.bearingCos += Math.cos(rad);
            match.bearingCount += 1;
            match.bearing = Math.round((((Math.atan2(match.bearingSin, match.bearingCos) * 180 / Math.PI) + 360) % 360)) % 360;
        }
        if (distance < match.distance) {
            match.distance = distance;
        }
    });

    const cleaned = groups
        .map(group => ({
            name: group.name,
            lat: group.lat,
            lon: group.lon,
            distance: group.distance,
            bearing: group.bearing,
            lines: group.lines,
            destinations: group.destinations
        }))
        .sort((a, b) => a.distance - b.distance);

    return separateOverlappingBusStops(cleaned);
}

const NEARBY_STOP_HUB_RADIUS_METERS = 80;

function extractStopStreetLabel(rawName) {
    const formatted = typeof formatBusStopName === 'function'
        ? formatBusStopName(rawName)
        : String(rawName || '').trim();
    if (!formatted || normalizeText(formatted) === 'parada') return '';
    // Quita altura final (ej. "Av. Monroe 2530" -> "Av. Monroe")
    return formatted.replace(/\s+\d+[a-z]?$/i, '').trim();
}

function buildBusStopHubName(subStops) {
    if (!Array.isArray(subStops) || subStops.length === 0) return 'Parada de colectivo';
    const streetMap = new Map();
    subStops.forEach(st => {
        const label = extractStopStreetLabel(st?.name);
        const key = normalizeText(label);
        if (label && key && !streetMap.has(key)) streetMap.set(key, label);
    });
    const streets = Array.from(streetMap.values());
    if (streets.length >= 2) {
        return `${streets[0]} y ${streets[1]}`;
    }
    return subStops[0].name || 'Parada de colectivo';
}

// Agrupa paradas cercanas de una misma esquina/cuadra (incluyendo ida y vuelta) en un solo
// marcador limpio para el mapa, conservando cada parada individual en `subStops`.
function clusterNearbyBusStopHubs(stops, hubRadiusMeters = NEARBY_STOP_HUB_RADIUS_METERS) {
    if (!Array.isArray(stops) || stops.length === 0) return [];
    const sorted = [...stops].sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
    const hubs = [];

    sorted.forEach(stop => {
        const lat = Number(stop?.lat);
        const lon = Number(stop?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const match = hubs.find(hub => haversineMeters(hub.anchorLat, hub.anchorLon, lat, lon) <= hubRadiusMeters);
        if (!match) {
            hubs.push({
                anchorLat: lat,
                anchorLon: lon,
                latSum: lat,
                lonSum: lon,
                subStops: [stop]
            });
            return;
        }
        match.subStops.push(stop);
        match.latSum += lat;
        match.lonSum += lon;
    });

    return hubs.map(hub => {
        if (hub.subStops.length === 1) return hub.subStops[0];
        const orderedSubs = [...hub.subStops].sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
        const allLines = [];
        let mergedDestinations = {};
        orderedSubs.forEach(st => {
            if (Array.isArray(st.lines)) allLines.push(...st.lines);
            mergedDestinations = mergeStopDestinations(mergedDestinations, st.destinations);
        });
        return {
            name: buildBusStopHubName(orderedSubs),
            lat: hub.latSum / orderedSubs.length,
            lon: hub.lonSum / orderedSubs.length,
            distance: orderedSubs[0].distance,
            bearing: null,
            lines: Array.from(new Set(allLines)),
            destinations: mergedDestinations,
            subStops: orderedSubs
        };
    }).sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
}

const NEARBY_BUS_STOPS_CONCURRENCY = 3;
// Rutas sin paradas (fallo o vacío) no se vuelven a pedir en cada refresh de cercanos.
const nearbyBusStopsMissUntil = new Map();

function getNearbyBusStopsMissTtlMs() {
    return Math.max(0, Number(globalThis.NETWORK_CONFIG?.busRouteNegativeCacheTtlMs ?? 120000));
}

function isNearbyBusRouteMissed(key) {
    const until = nearbyBusStopsMissUntil.get(key);
    if (!until) return false;
    if (until > Date.now()) return true;
    nearbyBusStopsMissUntil.delete(key);
    return false;
}

async function mapWithConcurrency(items, limit, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const worker = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await mapper(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

let nearbyBusStopsEndpointUnsupported = false;
let nearbyBusStopsQuotaCooldownUntil = 0;
const NEARBY_STOPS_PREFETCH_TTL_MS = 180_000;
const prefetchedNearbyStops = new Map();

async function fetchNearbyBusStopsFromWorker(center, radiusMeters) {
    if (nearbyBusStopsEndpointUnsupported || typeof fetchAPI !== 'function') return null;
    if (Date.now() < nearbyBusStopsQuotaCooldownUntil) return [];
    const path = globalThis.APP_CONFIG?.PATHS?.busNearbyStops || '/paradas-cercanas';
    // Redondear a la misma grilla del Worker (0.001° ≈ 111 m, radio cada 100 m) para maximizar HITs en caché HTTP y Cloudflare Edge.
    const qLat = (Math.round(Number(center.lat) * 1000) / 1000).toFixed(3);
    const qLon = (Math.round(Number(center.lon) * 1000) / 1000).toFixed(3);
    const qRadius = Math.min(1500, Math.max(200, Math.round(Number(radiusMeters) / 100) * 100));
    const cacheKey = `${qLat},${qLon}:${qRadius}`;
    const mapStops = rawStops => rawStops.map(stop => {
        const lat = Number(stop.lat);
        const lon = Number(stop.lon);
        return {
            name: (stop?.name || 'Parada').toString(),
            lat,
            lon,
            distance: Math.round(haversineMeters(center.lat, center.lon, lat, lon)),
            bearing: parseFiniteBearing(stop?.bearing),
            lines: Array.isArray(stop.lines) ? stop.lines : [],
            destinations: stop?.destinations && typeof stop.destinations === 'object' ? stop.destinations : {}
        };
    });

    const cached = prefetchedNearbyStops.get(cacheKey);
    if (cached && (Date.now() - cached.at) < NEARBY_STOPS_PREFETCH_TTL_MS) {
        return mapStops(cached.stops);
    }

    const query = `lat=${encodeURIComponent(qLat)}&lon=${encodeURIComponent(qLon)}&radius=${encodeURIComponent(qRadius)}`;
    const res = await fetchAPI(`${path}?${query}`);
    if (res?.status === 404) {
        nearbyBusStopsEndpointUnsupported = true;
        return null;
    }
    if (res?.status === 503) {
        // D1 temporalmente sin cuota: evitar disparar múltiples /info-trayecto en paralelo que también golpean D1.
        nearbyBusStopsQuotaCooldownUntil = Date.now() + 60_000;
        return [];
    }
    if (!res?.success || !Array.isArray(res.data?.stops)) return null;
    if (prefetchedNearbyStops.size >= 16) {
        const oldest = prefetchedNearbyStops.keys().next().value;
        if (oldest !== undefined) prefetchedNearbyStops.delete(oldest);
    }
    prefetchedNearbyStops.set(cacheKey, { at: Date.now(), stops: res.data.stops });
    return mapStops(res.data.stops);
}

async function collectNearbyBusStops(center, radiusMeters, nearbyVehicles) {
    if (!isNearbySliceEnabled('busStops')) return [];

    // Consulta directa a la base GTFS (D1) del Worker: trae TODAS las paradas físicas del radio
    // con todas sus líneas, sin depender de qué colectivos justo pasen en vivo en ese segundo.
    try {
        const directStops = await fetchNearbyBusStopsFromWorker(center, radiusMeters);
        if (Array.isArray(directStops)) {
            return groupNearbyBusStops(directStops);
        }
    } catch {
        // fallback al método por vehículos en vivo
    }

    const cfg = getNearbyFeatureConfig();
    const routeMap = new Map();
    const routeFetchQueue = [];

    nearbyVehicles.forEach(item => {
        const vehicle = item.vehicle;
        const routeId = getVehicleRouteId(vehicle);
        const lineShortName = (getVehicleShortName(vehicle) || routeId || '').toString().trim();
        const direction = vehicle?.direction;
        const tripCandidates = getVehicleTripCandidates(vehicle);
        const key = `${routeId}::${lineShortName}::${direction ?? ''}`;
        if (!lineShortName && !routeId) return;
        if (routeMap.has(key)) return;
        if (isNearbyBusRouteMissed(key)) return;

        routeMap.set(key, true);
        routeFetchQueue.push({ key, routeId, lineShortName, tripCandidates, direction });
    });

    const selectedRoutes = routeFetchQueue.slice(0, cfg.maxRouteFetch);

    const routeResults = await mapWithConcurrency(selectedRoutes, NEARBY_BUS_STOPS_CONCURRENCY, async route => {
        const routeRequestBudget = { remaining: 2 };
        let routeInfo = null;
        try {
            routeInfo = await fetchRouteInfo(
                route.routeId,
                route.lineShortName,
                route.tripCandidates,
                route.direction,
                routeRequestBudget,
                center
            );
        } catch {
            routeInfo = null;
        }

        const stops = Array.isArray(routeInfo?.stops) ? routeInfo.stops : [];
        if (stops.length === 0) nearbyBusStopsMissUntil.set(route.key, Date.now() + getNearbyBusStopsMissTtlMs());
        return { route, stops, headsign: routeInfo?.info?.trip_headsign || '' };
    });

    const rawStops = [];

    routeResults.forEach(({ route, stops, headsign }) => {
        const lineLabel = route.lineShortName || route.routeId || '-';
        const baseLines = typeof normalizeBusStopBaseLines === 'function' ? normalizeBusStopBaseLines([lineLabel]) : [lineLabel];
        const cleanHeadsign = typeof cleanBusStopHeadsign === 'function' ? cleanBusStopHeadsign(headsign) : '';
        const destinations = cleanHeadsign && baseLines[0] ? { [baseLines[0]]: [cleanHeadsign] } : {};
        const parsedList = stops.map(stop => ({ stop, coords: parseLatLon(stop) }));

        parsedList.forEach(({ stop, coords }, index) => {
            if (!coords) return;

            const distance = haversineMeters(center.lat, center.lon, coords.lat, coords.lon);
            if (distance > radiusMeters) return;

            let bearing = null;
            if (typeof computeStopBearing === 'function') {
                const nextCoords = parsedList[index + 1]?.coords;
                const prevCoords = parsedList[index - 1]?.coords;
                if (nextCoords) bearing = computeStopBearing(coords, nextCoords);
                if (bearing === null && prevCoords) bearing = computeStopBearing(prevCoords, coords);
            }

            rawStops.push({
                name: (stop?.name || stop?.nombre || 'Parada').toString(),
                lat: coords.lat,
                lon: coords.lon,
                distance,
                bearing,
                lines: [lineLabel],
                destinations
            });
        });
    });

    return groupNearbyBusStops(rawStops);
}

Object.assign(globalThis, { bearingDiffDegrees, normalizeNearbyStopKey, pickBetterStopName, getStopAddressMeta, mergeStopDestinations, areStopsDirectionCompatible, separateOverlappingBusStops, groupNearbyBusStops, clusterNearbyBusStopHubs, getNearbyBusStopsMissTtlMs, isNearbyBusRouteMissed, mapWithConcurrency, fetchNearbyBusStopsFromWorker, collectNearbyBusStops, NEARBY_STOP_MERGE_RADIUS_METERS, NEARBY_STOP_SAME_STREET_MERGE_METERS, NEARBY_STOP_CROSS_STREET_MERGE_METERS, NEARBY_STOP_MAX_BEARING_DIFF_DEG, NEARBY_STOP_OVERLAP_THRESHOLD_METERS, NEARBY_STOP_CURB_OFFSET_METERS, NEARBY_STOP_MIN_SEPARATION_METERS, NEARBY_STOP_HUB_RADIUS_METERS, NEARBY_BUS_STOPS_CONCURRENCY, nearbyBusStopsMissUntil });
export { bearingDiffDegrees, normalizeNearbyStopKey, pickBetterStopName, getStopAddressMeta, mergeStopDestinations, areStopsDirectionCompatible, separateOverlappingBusStops, groupNearbyBusStops, clusterNearbyBusStopHubs, getNearbyBusStopsMissTtlMs, isNearbyBusRouteMissed, mapWithConcurrency, fetchNearbyBusStopsFromWorker, collectNearbyBusStops, NEARBY_STOP_MERGE_RADIUS_METERS, NEARBY_STOP_SAME_STREET_MERGE_METERS, NEARBY_STOP_CROSS_STREET_MERGE_METERS, NEARBY_STOP_MAX_BEARING_DIFF_DEG, NEARBY_STOP_OVERLAP_THRESHOLD_METERS, NEARBY_STOP_CURB_OFFSET_METERS, NEARBY_STOP_MIN_SEPARATION_METERS, NEARBY_STOP_HUB_RADIUS_METERS, NEARBY_BUS_STOPS_CONCURRENCY, nearbyBusStopsMissUntil };
