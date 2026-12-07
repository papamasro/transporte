let isNearbyPanelOpen = false;
let nearbyRadiusMeters = null;
let nearbySortMode = 'distance';
let nearbySummaryText = '';
// Secciones que el usuario abrió/cerró a mano (clave -> abierta); el resto se abre si tiene resultados.
const nearbySectionOpen = new Map();
const NEARBY_BUS_COLLAPSED_LIMIT = 5;
let nearbyBusExpanded = false;
let nearbyRefreshRequestId = 0;
let nearbyNextGeolocationAttemptAt = 0;
let nearbySavedActiveTypes = null;
let nearbyPrunePending = false;
let nearbyRenderedBikeRoutes = null;
let nearbyAutoTooltipMarker = null;
const NEARBY_GEO_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
// Los datos de cercanos se reutilizan mientras no venza el intervalo de polling de cada fuente.
const NEARBY_SUBTE_FORECAST_MAX_AGE_MS = Math.max(1000, Number(globalThis.APP_CONFIG?.POLLING?.subteIntervalMs ?? 60000));
const NEARBY_BIKE_MAX_AGE_MS = Math.max(1000, Number(globalThis.APP_CONFIG?.POLLING?.bikeIntervalMs ?? 60000));
const NEARBY_TRAIN_ETA_MAX_AGE_MS = Math.max(1000, Number(globalThis.APP_CONFIG?.POLLING?.trainIntervalMs ?? 60000));
const NEARBY_BUS_CACHE_MAX_AGE_MS = Math.max(0, Number(globalThis.APP_CONFIG?.FEATURES?.nearbyBusCacheMaxAgeMs ?? 45000));

if (!globalThis.nearbyLiveBusMarkers) {
    globalThis.nearbyLiveBusMarkers = new Map();
}

if (!globalThis.nearbyStopMarkers) {
    globalThis.nearbyStopMarkers = new Map();
}

if (!globalThis.nearbyLineStore) {
    globalThis.nearbyLineStore = new Map();
}

if (!globalThis.nearbyState) {
    globalThis.nearbyState = {
        active: false,
        lastCenter: null,
        lastRadius: 500,
        lastResults: null,
        loading: false,
        loadingRequestId: 0,
        areaCenter: null
    };
}

if (typeof globalThis.nearbyState.loading !== 'boolean') {
    globalThis.nearbyState.loading = false;
}

if (!Number.isFinite(Number(globalThis.nearbyState.loadingRequestId))) {
    globalThis.nearbyState.loadingRequestId = 0;
}

function getNearbyFeatureConfig() {
    const featureCfg = globalThis.APP_CONFIG?.FEATURES || {};
    const defaultRadius = Number(featureCfg.nearbyStopsRadiusMeters ?? 500);
    const maxRouteFetch = Number(featureCfg.nearbyBusRouteFetchMax ?? 8);
    const maxTrainRealtime = Number(featureCfg.nearbyTrainRealtimeStations ?? 4);

    return {
        defaultRadius: Number.isFinite(defaultRadius) ? Math.min(5000, Math.max(200, defaultRadius)) : 500,
        maxRouteFetch: Number.isFinite(maxRouteFetch) ? Math.min(20, Math.max(1, maxRouteFetch)) : 8,
        maxTrainRealtime: Number.isFinite(maxTrainRealtime) ? Math.min(10, Math.max(1, maxTrainRealtime)) : 4
    };
}

function clearNearbyMapOverlay() {
    layers?.nearbyCircle?.clearLayers?.();
    layers?.nearbyRadius?.clearLayers?.();
    layers?.nearbyLines?.clearLayers?.();
    layers?.nearbyStops?.clearLayers?.();
    layers?.nearbyVehicles?.clearLayers?.();
    globalThis.nearbyLiveBusMarkers?.clear?.();
    globalThis.nearbyStopMarkers?.clear?.();
    globalThis.nearbyLineStore?.clear?.();
    nearbyRenderedBikeRoutes = null;
    nearbyAutoTooltipMarker = null;
    nearbyPrunePending = false;
    nearbyBusExpanded = false;
}

function deactivateMainTransportFilters() {
    if (!nearbySavedActiveTypes) nearbySavedActiveTypes = { ...activeTypes };
    Object.keys(activeTypes || {}).forEach(type => {
        activeTypes[type] = false;
        if (typeof setTypeButtonState === 'function') setTypeButtonState(type, false);
    });
    if (typeof renderMarkers === 'function') renderMarkers({ force: true });
}

async function restoreMainTransportFilters(savedTypes) {
    const typesToRestore = Object.keys(savedTypes || {})
        .filter(type => savedTypes[type] && Object.hasOwn(activeTypes, type));
    if (typesToRestore.length === 0) return;

    typesToRestore.forEach(type => {
        activeTypes[type] = true;
        if (typeof setTypeButtonState === 'function') setTypeButtonState(type, true);
    });
    if (typeof renderMarkers === 'function') renderMarkers({ force: true });

    if (typeof activateType !== 'function') return;
    const results = await Promise.all(typesToRestore.map(type => activateType(type).catch(() => false)));
    if (isNearbyPanelOpen) return;
    // Un toggleType posterior cambió los tipos: el estado final lo define ese toggle.
    if (typesToRestore.some(type => !activeTypes[type])) return;

    if (typeof renderMarkers === 'function') renderMarkers();
    setNearbyStatusValue(results.every(Boolean) ? 'LIVE' : 'ERROR');
}

function clampNearbyRadius(value) {
    return Math.min(5000, Math.max(200, Math.round(Number(value))));
}

function getNearbyRadius() {
    if (!Number.isFinite(nearbyRadiusMeters)) nearbyRadiusMeters = getNearbyFeatureConfig().defaultRadius;
    return nearbyRadiusMeters;
}

// Opciones de FEATURES.nearbyRadiusOptions + el radio inicial configurado + uno custom (setNearbyRadius).
function getNearbyRadiusOptions() {
    const raw = globalThis.APP_CONFIG?.FEATURES?.nearbyRadiusOptions;
    const values = (Array.isArray(raw) && raw.length > 0 ? raw : [300, 500, 1000])
        .map(clampNearbyRadius)
        .filter(Number.isFinite);
    values.push(getNearbyFeatureConfig().defaultRadius, getNearbyRadius());
    return [...new Set(values)].sort((a, b) => a - b);
}

function formatNearbyRadiusLabel(meters) {
    if (meters < 1000) return `${meters} m`;
    const km = meters / 1000;
    return `${Number.isInteger(km) ? km : km.toFixed(1).replace('.', ',')} km`;
}

function renderNearbyRadiusChips() {
    const group = document.getElementById('nearby-radius-group');
    if (!group) return;
    const options = getNearbyRadiusOptions();
    const signature = options.join(',');
    if (group.dataset.options !== signature) {
        group.dataset.options = signature;
        group.innerHTML = options
            .map(value => `<button type="button" role="radio" class="chip" data-radius="${value}">${formatNearbyRadiusLabel(value)}</button>`)
            .join('');
    }
    const current = getNearbyRadius();
    setRadioGroupValue(group, option => Number(option.dataset.radius) === current);
}

function getNearbySortMode() {
    return nearbySortMode === 'eta' ? 'eta' : 'distance';
}

// Cambiar el radio vuelve a buscar en el mismo centro (sin botón "Buscar").
function setNearbyRadius(value) {
    const radius = clampNearbyRadius(value);
    if (!Number.isFinite(radius)) return;
    const changed = radius !== getNearbyRadius();
    nearbyRadiusMeters = radius;
    if (changed) nearbyBusExpanded = false;
    renderNearbyRadiusChips();
    if (changed && isNearbyPanelOpen) {
        refreshNearbyTransport({ keepAreaCenter: true, allowLocatePrompt: false }).catch(() => {});
    }
}

// El orden no necesita pedir datos: reordena los últimos resultados.
function setNearbySortMode(mode) {
    nearbySortMode = mode === 'eta' ? 'eta' : 'distance';
    setRadioGroupValue(document.getElementById('nearby-sort-group'), option => option.dataset.sort === nearbySortMode);
    const lastResults = globalThis.nearbyState?.lastResults;
    if (lastResults) renderNearbyDetails(lastResults);
}

function handleNearbyContainerClick(event) {
    const summary = event.target.closest('.nearby-section > summary');
    if (summary) {
        const details = summary.parentElement;
        nearbySectionOpen.set(details.dataset.section, !details.open);
        return;
    }
    if (event.target.closest('[data-fav-toggle]')) return;
    const openBtn = event.target.closest('[data-nearby-open]');
    if (openBtn) {
        const target = nearbyTargetsByKey.get(openBtn.dataset.nearbyOpen);
        if (target && typeof openSearchTarget === 'function') {
            closeNearbyPanel({ restoreFilters: false });
            openSearchTarget(target);
        }
        return;
    }
    const action = event.target.closest('[data-nearby-action]');
    if (!action) return;
    if (action.dataset.nearbyAction === 'expand') {
        setNearbyRadius(Number(action.dataset.radius));
    } else if (action.dataset.nearbyAction === 'toggle-bus-expand') {
        nearbyBusExpanded = !nearbyBusExpanded;
        const lastResults = globalThis.nearbyState?.lastResults;
        if (lastResults) renderNearbyDetails(lastResults);
    } else if (action.dataset.nearbyAction === 'locate') {
        // Acción explícita: se reintenta el GPS aunque esté en el período de espera.
        nearbyNextGeolocationAttemptAt = 0;
        refreshNearbyTransport({}).catch(() => {});
    } else if (action.dataset.nearbyAction === 'retry') {
        refreshNearbyTransport({ keepAreaCenter: true }).catch(() => {});
    }
}

let nearbyTargetsByKey = new Map();

function initNearbyControls() {
    renderNearbyRadiusChips();
    setupRadioGroupKeyboard(document.getElementById('nearby-radius-group'), option => setNearbyRadius(Number(option.dataset.radius)));
    const sortGroup = document.getElementById('nearby-sort-group');
    setupRadioGroupKeyboard(sortGroup, option => setNearbySortMode(option.dataset.sort));
    setRadioGroupValue(sortGroup, option => option.dataset.sort === getNearbySortMode());

    const container = document.getElementById('nearby-container');
    if (container && container.dataset.ready !== 'true') {
        container.dataset.ready = 'true';
        container.addEventListener('click', handleNearbyContainerClick);
    }
}

function getNearbyCenterFromMapFallback() {
    const center = typeof getVisibleViewCenter === 'function' ? getVisibleViewCenter() : map?.getCenter?.();
    if (!center) return null;
    const lat = Number(center.lat);
    const lon = Number(center.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon };
}

function toNearbyCenter(location) {
    const lat = Number(location?.lat);
    const lon = Number(location?.lon);
    if (!location || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon };
}

function isNearbyLocationFresh(location) {
    return typeof isLocationCacheFresh !== 'function' || isLocationCacheFresh(location);
}

// source: 'area' (Buscar en esta zona), 'cache' (ubicación fresca), 'gps', 'stale' (ubicación vieja), 'map'.
async function getNearbyCenterPosition(options = {}) {
    const { allowLocatePrompt = true } = options;

    const areaCenter = toNearbyCenter(globalThis.nearbyState?.areaCenter);
    if (areaCenter) return { ...areaCenter, source: 'area' };

    const known = typeof getKnownUserLocation === 'function' ? getKnownUserLocation() : globalThis.cache?.userLocation;
    const knownCenter = toNearbyCenter(known);
    if (knownCenter && isNearbyLocationFresh(known)) return { ...knownCenter, source: 'cache' };

    const geolocationEnabled = isFeatureEnabled('geolocation');
    const canAttemptLocate = geolocationEnabled && allowLocatePrompt && Date.now() >= nearbyNextGeolocationAttemptAt;
    if (canAttemptLocate) {
        nearbyNextGeolocationAttemptAt = Date.now() + NEARBY_GEO_RETRY_COOLDOWN_MS;

        try {
            // Si el GPS falla, locateUser restaura la ubicación conocida (con su timestamp viejo).
            const loc = toNearbyCenter(await locateUser({ autoActivateNearby: false, refreshNearby: false }));
            if (loc) {
                const current = globalThis.cache?.userLocation;
                if (isNearbyLocationFresh(current)) {
                    nearbyNextGeolocationAttemptAt = 0;
                    return { ...loc, source: 'gps' };
                }
                return { ...loc, source: 'stale', timestamp: Number(current?.timestamp) || null };
            }
        } catch {
            // fallback below
        }
    }

    if (knownCenter) return { ...knownCenter, source: 'stale', timestamp: Number(known.timestamp) || null };

    const mapCenter = getNearbyCenterFromMapFallback();
    if (mapCenter) return { ...mapCenter, source: 'map' };
    return null;
}

function getSubteEtaInfo(station) {
    const referenceTs = Math.floor(Date.now() / 1000);
    const arrivals = getSubteStationForecast(station)
        .filter(r => r.arrivalTime > 0)
        .filter(r => r.arrivalTime >= (referenceTs - 60) && r.arrivalTime <= (referenceTs + 7200))
        .sort((a, b) => a.arrivalTime - b.arrivalTime)
        .slice(0, 2);

    if (arrivals.length === 0) {
        return { text: 'Sin ETA', hasData: false, etaMinutes: null };
    }

    return {
        text: arrivals.map(item => `${item.routeShort}: ${formatEtaMinutes(item.arrivalTime, referenceTs)}`).join(' · '),
        hasData: true,
        etaMinutes: Math.max(0, Math.round((arrivals[0].arrivalTime - referenceTs) / 60))
    };
}

function collectNearbySubteStations(center, radiusMeters) {
    if (!isNearbySliceEnabled('subte')) return [];

    const subteLines = globalThis.cache.subteStatic?.lines || {};
    const subteStations = globalThis.cache.subteStatic?.stations || {};
    const items = [];

    Object.entries(subteLines).forEach(([routeId, line]) => {
        (line.stations || []).forEach(stopId => {
            const station = subteStations[stopId];
            if (!station) return;

            const lat = Number(station.lat);
            const lon = Number(station.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

            const distance = haversineMeters(center.lat, center.lon, lat, lon);
            if (distance > radiusMeters) return;

            const payload = {
                id: stopId,
                ...station,
                routeId,
                lineShort: line.short,
                color: line.color
            };
            const etaInfo = getSubteEtaInfo(payload);

            items.push({
                ...payload,
                type: 'subte',
                distance,
                etaText: etaInfo.text,
                etaMinutes: etaInfo.etaMinutes,
                hasRealtimeData: etaInfo.hasData
            });
        });
    });

    items.sort((a, b) => a.distance - b.distance);
    return items;
}

function collectNearbyTrainStations(center, radiusMeters) {
    if (!isNearbySliceEnabled('train')) return [];

    const trainStatic = globalThis.cache.trainStatic || {};
    const trainLines = trainStatic.lines || {};
    const trainStations = trainStatic.stations || {};
    const items = [];

    Object.entries(trainLines).forEach(([lineId, line]) => {
        (line.stations || []).forEach(stopId => {
            const station = trainStations[stopId];
            if (!station) return;

            const lat = Number(station.lat);
            const lon = Number(station.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

            const distance = haversineMeters(center.lat, center.lon, lat, lon);
            if (distance > radiusMeters) return;

            items.push({
                ...station,
                id: station.id || stopId,
                lineId,
                lineShort: station.lineShort || line.short,
                lineName: station.lineName || line.name,
                color: line.color || '#0ea5e9',
                type: 'train',
                distance,
                etaText: 'Sin ETA',
                etaMinutes: null,
                hasRealtimeData: false
            });
        });
    });

    items.sort((a, b) => a.distance - b.distance);
    return items;
}

function collectNearbyBusVehicles(center, radiusMeters) {
    if (!isNearbySliceEnabled('busVehicles')) return [];

    const buses = Array.isArray(globalThis.cache.bus) ? globalThis.cache.bus : [];
    const items = [];

    buses.forEach(vehicle => {
        const coords = getVehicleCoordinates(vehicle);
        if (!coords) return;

        const distance = haversineMeters(center.lat, center.lon, coords.lat, coords.lon);
        if (distance > radiusMeters) return;

        items.push({
            vehicle,
            lat: coords.lat,
            lon: coords.lon,
            distance,
            line: getBusDisplayLine(vehicle)
        });
    });

    items.sort((a, b) => a.distance - b.distance);
    return items;
}

// Bounding box (en grados) que contiene el círculo de búsqueda.
function getNearbyRadiusBounds(center, radiusMeters) {
    const latDelta = radiusMeters / 111320;
    const lonDelta = radiusMeters / (111320 * Math.max(0.01, Math.cos(toRadians(center.lat))));
    return {
        minLat: center.lat - latDelta,
        maxLat: center.lat + latDelta,
        minLon: center.lon - lonDelta,
        maxLon: center.lon + lonDelta
    };
}

function isPointWithinNearbyRadius(center, radiusMeters, lat, lon, bounds) {
    if (bounds && (lat < bounds.minLat || lat > bounds.maxLat || lon < bounds.minLon || lon > bounds.maxLon)) return false;
    return haversineMeters(center.lat, center.lon, lat, lon) <= radiusMeters;
}

// El GeoJSON de bicisendas es estático: el bbox de cada feature se calcula una sola vez.
const nearbyBikeFeatureBounds = new WeakMap();

function getBikeFeatureBounds(feature) {
    if (nearbyBikeFeatureBounds.has(feature)) return nearbyBikeFeatureBounds.get(feature);

    const geometry = feature?.geometry;
    const lines = geometry?.type === 'MultiLineString' ? geometry.coordinates : [geometry?.coordinates];
    const bounds = { minLat: Infinity, maxLat: -Infinity, minLon: Infinity, maxLon: -Infinity };
    (lines || []).forEach(line => {
        if (!Array.isArray(line)) return;
        line.forEach(pair => {
            if (!Array.isArray(pair) || pair.length < 2) return;
            const lon = Number(pair[0]);
            const lat = Number(pair[1]);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
            if (lat < bounds.minLat) bounds.minLat = lat;
            if (lat > bounds.maxLat) bounds.maxLat = lat;
            if (lon < bounds.minLon) bounds.minLon = lon;
            if (lon > bounds.maxLon) bounds.maxLon = lon;
        });
    });

    const result = Number.isFinite(bounds.minLat) ? bounds : null;
    nearbyBikeFeatureBounds.set(feature, result);
    return result;
}

function nearbyBoundsIntersect(a, b) {
    return a.minLat <= b.maxLat && a.maxLat >= b.minLat && a.minLon <= b.maxLon && a.maxLon >= b.minLon;
}

function clipBikeRoutesByNearbyRadius(center, radiusMeters) {
    if (!isNearbySliceEnabled('bikeRoutes')) return null;
    const source = globalThis.cache?.bikeRoutes;
    if (!source || !Array.isArray(source.features) || source.features.length === 0) return null;

    const clippedFeatures = [];
    const radiusBounds = getNearbyRadiusBounds(center, radiusMeters);

    source.features.forEach(feature => {
        const geometry = feature?.geometry;
        const coords = geometry?.coordinates;
        if (!geometry || !Array.isArray(coords)) return;

        const featureBounds = feature && typeof feature === 'object' ? getBikeFeatureBounds(feature) : null;
        if (!featureBounds || !nearbyBoundsIntersect(featureBounds, radiusBounds)) return;

        const pushSegments = (segments) => {
            segments.forEach(segment => {
                if (!Array.isArray(segment) || segment.length < 2) return;
                clippedFeatures.push({
                    type: 'Feature',
                    properties: feature?.properties || {},
                    geometry: {
                        type: 'LineString',
                        coordinates: segment
                    }
                });
            });
        };

        const collectLineSegments = (lineCoords) => {
            const segments = [];
            let current = [];

            lineCoords.forEach(pair => {
                if (!Array.isArray(pair) || pair.length < 2) return;
                const lon = Number(pair[0]);
                const lat = Number(pair[1]);
                if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

                const inside = isPointWithinNearbyRadius(center, radiusMeters, lat, lon, radiusBounds);
                if (inside) {
                    current.push([lon, lat]);
                } else if (current.length >= 2) {
                    segments.push(current);
                    current = [];
                } else {
                    current = [];
                }
            });

            if (current.length >= 2) segments.push(current);
            return segments;
        };

        if (geometry.type === 'LineString') {
            pushSegments(collectLineSegments(coords));
            return;
        }

        if (geometry.type === 'MultiLineString') {
            coords.forEach(line => pushSegments(collectLineSegments(line)));
        }
    });

    return {
        type: 'FeatureCollection',
        features: clippedFeatures
    };
}

function collectNearbyBikeStations(center, radiusMeters) {
    if (!isNearbySliceEnabled('bikeStations')) return [];

    const bikes = Array.isArray(globalThis.cache.bike) ? globalThis.cache.bike : [];
    const items = [];

    bikes.forEach(station => {
        const available = Number(station?.num_bikes_available || 0);
        if (!Number.isFinite(available) || available <= 0) return;

        const lat = Number(station?.lat);
        const lon = Number(station?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

        const distance = haversineMeters(center.lat, center.lon, lat, lon);
        if (distance > radiusMeters) return;

        items.push({
            ...station,
            lat,
            lon,
            distance,
            bikesAvailable: available,
            type: 'bike'
        });
    });

    items.sort((a, b) => a.distance - b.distance);
    return items;
}

const NEARBY_STOP_MERGE_RADIUS_METERS = 45;
const NEARBY_STOP_SAME_STREET_MERGE_METERS = 75;
const NEARBY_STOP_CROSS_STREET_MERGE_METERS = 30;
const NEARBY_STOP_MAX_BEARING_DIFF_DEG = 50;
const NEARBY_STOP_OVERLAP_THRESHOLD_METERS = 26;
const NEARBY_STOP_CURB_OFFSET_METERS = 10;
const NEARBY_STOP_MIN_SEPARATION_METERS = 18;

function parseFiniteBearing(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    return ((num % 360) + 360) % 360;
}

function bearingDiffDegrees(a, b) {
    const diff = Math.abs(a - b) % 360;
    return diff > 180 ? 360 - diff : diff;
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

function offsetLatLonByMeters(lat, lon, bearingDeg, distanceMeters) {
    const rad = bearingDeg * Math.PI / 180;
    const dLat = (distanceMeters * Math.cos(rad)) / 111320;
    const cosLat = Math.max(Math.cos(lat * Math.PI / 180), 0.2);
    const dLon = (distanceMeters * Math.sin(rad)) / (111320 * cosLat);
    return { lat: lat + dLat, lon: lon + dLon };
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

async function fetchNearbyBusStopsFromWorker(center, radiusMeters) {
    if (nearbyBusStopsEndpointUnsupported || typeof fetchAPI !== 'function') return null;
    const path = globalThis.APP_CONFIG?.PATHS?.busNearbyStops || '/paradas-cercanas';
    const query = `lat=${encodeURIComponent(center.lat)}&lon=${encodeURIComponent(center.lon)}&radius=${encodeURIComponent(Math.round(radiusMeters))}`;
    const res = await fetchAPI(`${path}?${query}`);
    if (res?.status === 404) {
        nearbyBusStopsEndpointUnsupported = true;
        return null;
    }
    if (!res?.success || !Array.isArray(res.data?.stops)) return null;
    return res.data.stops.map(stop => ({
        name: (stop?.name || 'Parada').toString(),
        lat: Number(stop.lat),
        lon: Number(stop.lon),
        distance: Number.isFinite(Number(stop.distance))
            ? Number(stop.distance)
            : haversineMeters(center.lat, center.lon, Number(stop.lat), Number(stop.lon)),
        bearing: parseFiniteBearing(stop?.bearing),
        lines: Array.isArray(stop.lines) ? stop.lines : [],
        destinations: stop?.destinations && typeof stop.destinations === 'object' ? stop.destinations : {}
    }));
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

function isNearbyLayerOverlayOpen(layer) {
    return !!(layer?.isPopupOpen?.() || isLayerTooltipOpen(layer));
}

// Quita los layers que ya no están en `seenKeys`, salvo el que tenga popup/tooltip abierto
// (se poda al cerrarse, ver handleNearbyPopupClose).
function pruneNearbyKeyedLayers(layerGroup, store, seenKeys) {
    store.forEach((layer, key) => {
        if (seenKeys.has(key)) return;
        if (layerGroup.hasLayer(layer) && isNearbyLayerOverlayOpen(layer)) {
            nearbyPrunePending = true;
            return;
        }
        layerGroup.removeLayer(layer);
        store.delete(key);
    });
}

function updateNearbyLiveBusMarkers(busVehicles) {
    if (!layers?.nearbyVehicles) return;

    const store = globalThis.nearbyLiveBusMarkers;
    const currentKeys = new Set();

    (busVehicles || []).forEach(item => {
        const label = item.line || '-';
        const key = getVehicleUniqueKey(item.vehicle)
            || `nokey:${Number(item.lat).toFixed(5)},${Number(item.lon).toFixed(5)}|${label}`;
        if (currentKeys.has(key)) return;
        currentKeys.add(key);

        const color = getColor('bus', label);
        let marker = store.get(key);
        if (marker) {
            // Posición animada (bus-animation.js), icono si cambió rumbo/línea y popup/tooltip abiertos.
            updateMarker(marker, item.lat, item.lon, label, color, item.vehicle, { animate: true });
        } else {
            marker = createMarker(item.lat, item.lon, label, color, 'bus', item.vehicle, { iconClassName: 'nearby-live-bus-icon' });
            store.set(key, marker);
            if (typeof busAnimPlaceNewMarker === 'function') busAnimPlaceNewMarker(marker, key, item.lat, item.lon);
        }
        if (!layers.nearbyVehicles.hasLayer(marker)) marker.addTo(layers.nearbyVehicles);
    });

    // Remover marcadores de vehículos que ya no están en el radio
    pruneNearbyKeyedLayers(layers.nearbyVehicles, store, currentKeys);
}

function renderNearbyBikeRoutes(bikeRoutes) {
    if (nearbyRenderedBikeRoutes === bikeRoutes && layers.nearbyRadius.getLayers().length > 0) return;

    layers.nearbyRadius.clearLayers();
    nearbyRenderedBikeRoutes = bikeRoutes || null;
    if (!bikeRoutes?.features?.length) return;

    L.geoJSON(bikeRoutes, {
        style: () => ({
            color: '#22c55e',
            weight: 3,
            opacity: 0.85,
            lineCap: 'round',
            lineJoin: 'round'
        })
    }).addTo(layers.nearbyRadius);
}

function getNearbyLinesLayer() {
    if (!layers) return null;
    if (!layers.nearbyLines && map) layers.nearbyLines = L.layerGroup().addTo(map);
    return layers.nearbyLines;
}

function upsertNearbyTransitPolyline(layerGroup, store, key, coords, style) {
    const signature = `${style.color}|${style.weight}|${coords.length}|${coords[0]}|${coords.at(-1)}`;
    let polyline = store.get(key);
    if (polyline && polyline._transitSignature !== signature) {
        layerGroup.removeLayer(polyline);
        polyline = null;
    }
    if (!polyline) {
        polyline = L.polyline(coords, {
            ...style,
            interactive: false
        });
        polyline._transitSignature = signature;
        store.set(key, polyline);
    }
    if (!layerGroup.hasLayer(polyline)) layerGroup.addLayer(polyline);
}

function renderNearbyTransitLines(results) {
    const layerGroup = getNearbyLinesLayer();
    if (!layerGroup) return;

    const store = globalThis.nearbyLineStore;
    const seenKeys = new Set();

    if (isNearbySliceEnabled('subte')) {
        const subteStations = Array.isArray(results?.subteStations) ? results.subteStations : [];
        if (subteStations.length > 0) {
            const subteStatic = globalThis.cache.subteStatic || {};
            const subteLines = subteStatic.lines || {};
            const allSubteStations = subteStatic.stations || {};

            const nearbyRouteIds = new Set();
            subteStations.forEach(st => {
                if (st.routeId) nearbyRouteIds.add(st.routeId);
            });

            nearbyRouteIds.forEach(routeId => {
                const line = subteLines[routeId];
                if (!line || !Array.isArray(line.stations)) return;

                const coords = line.stations
                    .map(stopId => {
                        const st = allSubteStations[stopId];
                        if (!st) return null;
                        const lat = Number(st.lat);
                        const lon = Number(st.lon);
                        return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null;
                    })
                    .filter(Boolean);

                if (coords.length >= 2) {
                    const key = `subte:${routeId}`;
                    seenKeys.add(key);
                    upsertNearbyTransitPolyline(layerGroup, store, key, coords, {
                        color: safeCssColor(line.color, '#9333ea'),
                        weight: 5,
                        opacity: 0.8,
                        lineCap: 'round',
                        lineJoin: 'round'
                    });
                }
            });
        }
    }

    // En "Cercano a vos" no dibujamos trayectos de trenes (solo sus estaciones) para no saturar el mapa.
    pruneNearbyKeyedLayers(layerGroup, store, seenKeys);
}

function renderNearbyMapOverlay(center, radiusMeters, results, options = {}) {
    const { showRadiusCircle = true } = options;
    if (!layers?.nearbyRadius || !layers?.nearbyStops || !layers?.nearbyVehicles) return;

    nearbyPrunePending = false;

    if (showRadiusCircle) renderNearbyRadiusCircle(center, radiusMeters);
    else getNearbyCircleLayer()?.clearLayers();

    layers.nearbyRadius.clearLayers();
    nearbyRenderedBikeRoutes = null;
    renderNearbyTransitLines(results);
    renderNearbyStopsLayer(results);
    updateNearbyLiveBusMarkers(results.busVehicles);
}

function handleNearbyPopupClose() {
    if (!nearbyPrunePending) return;
    setTimeout(() => {
        if (!nearbyPrunePending) return;
        nearbyPrunePending = false;
        const lastResults = globalThis.nearbyState?.lastResults;
        if (!globalThis.nearbyState?.active || !lastResults || !layers?.nearbyStops) return;
        renderNearbyTransitLines(lastResults);
        renderNearbyStopsLayer(lastResults);
        updateNearbyLiveBusMarkers(lastResults.busVehicles);
    }, 100);
}

function upsertNearbyStationMarker(store, seenKeys, key, station, label, color, type) {
    if (seenKeys.has(key)) return null;
    seenKeys.add(key);

    let marker = store.get(key);
    if (marker) {
        updateMarker(marker, station.lat, station.lon, label, color, station);
    } else {
        marker = createMarker(station.lat, station.lon, label, color, type, station);
        store.set(key, marker);
    }
    if (!layers.nearbyStops.hasLayer(marker)) layers.nearbyStops.addLayer(marker);
    return marker;
}

function upsertNearbyApproachRing(store, seenKeys, key, station, fallbackColor) {
    const color = safeCssColor(station.color, fallbackColor);
    seenKeys.add(key);

    let ring = store.get(key);
    if (ring && ring._transitSignature !== color) {
        layers.nearbyStops.removeLayer(ring);
        ring = null;
    }
    if (!ring) {
        ring = L.marker([station.lat, station.lon], {
            icon: L.divIcon({
                className: '',
                html: `<div class="train-approach-ring" style="border-color:${color}"></div>`,
                iconSize: [60, 60],
                iconAnchor: [30, 30]
            }),
            interactive: false,
            zIndexOffset: -50
        });
        ring._transitSignature = color;
        store.set(key, ring);
    }
    if (!layers.nearbyStops.hasLayer(ring)) layers.nearbyStops.addLayer(ring);
}

function buildNearbyBusStopTooltip(stop) {
    if (typeof buildBusStopCardHtml === 'function') {
        return buildBusStopCardHtml(stop, { interactive: false });
    }
    const stopLines = Array.isArray(stop?.lines) ? stop.lines.join(', ') : '-';
    return `<div class="tooltip-dark bus-stop-card"><div class="bus-stop-card-title">${escapeHtml(stop?.name)}</div><div class="bus-stop-card-sub">Líneas: ${escapeHtml(stopLines)}</div></div>`;
}

function buildNearbyBusStopPopup(stop) {
    if (typeof buildBusStopCardHtml === 'function') {
        return buildBusStopCardHtml(stop, { interactive: true });
    }
    return buildNearbyBusStopTooltip(stop);
}

function buildNearbyBusStopIcon(stop) {
    const lineCount = typeof normalizeBusStopBaseLines === 'function'
        ? normalizeBusStopBaseLines(stop?.lines).length
        : (Array.isArray(stop?.lines) ? stop.lines.length : 0);
    const bearing = parseFiniteBearing(stop?.bearing);
    const dirInfo = bearing !== null && typeof formatBusStopDirection === 'function'
        ? formatBusStopDirection(bearing)
        : null;
    const title = dirInfo ? `Parada de colectivo (${dirInfo.label})` : 'Parada de colectivo';
    const arrowHtml = bearing !== null
        ? `<div class="nearby-bus-stop-arrow" style="transform:translate(-50%,-50%) rotate(${Math.round(bearing)}deg) translateY(-15px)" aria-hidden="true"></div>`
        : '';
    const badgeHtml = lineCount > 1 ? `<span class="nearby-bus-stop-count">${lineCount}</span>` : '';
    return L.divIcon({
        className: 'nearby-bus-stop-icon-wrapper',
        html: `
            <div class="nearby-bus-stop-pin" title="${escapeHtml(title)}">
                ${arrowHtml}
                <div class="nearby-bus-stop-icon">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M4 6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6z"/>
                        <path d="M4 11h16"/>
                        <path d="M8 18v2M16 18v2"/>
                        <circle cx="8" cy="14.5" r="0.8" fill="currentColor"/>
                        <circle cx="16" cy="14.5" r="0.8" fill="currentColor"/>
                    </svg>
                    ${badgeHtml}
                </div>
            </div>`,
        iconSize: [36, 36],
        iconAnchor: [18, 18]
    });
}

function openBusLineFromStopChip(line) {
    const target = typeof getBusLineFavoriteTarget === 'function' ? getBusLineFavoriteTarget(line) : null;
    if (!target || typeof openSearchTarget !== 'function') return;
    closeNearbyPanel({ restoreFilters: false });
    openSearchTarget(target);
}

function upsertNearbyBusStopMarker(store, seenKeys, stop) {
    const key = `stop:${normalizeNearbyStopKey(stop)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);

    const lineCount = typeof normalizeBusStopBaseLines === 'function'
        ? normalizeBusStopBaseLines(stop?.lines).length
        : (Array.isArray(stop?.lines) ? stop.lines.length : 0);
    const bearing = parseFiniteBearing(stop?.bearing);
    const iconSig = `${lineCount}|${bearing === null ? '' : Math.round(bearing)}`;
    const lat = Number.isFinite(Number(stop?.displayLat)) ? Number(stop.displayLat) : Number(stop.lat);
    const lon = Number.isFinite(Number(stop?.displayLon)) ? Number(stop.displayLon) : Number(stop.lon);

    let marker = store.get(key);
    if (marker) {
        marker._nearbyStop = stop;
        const current = marker.getLatLng();
        if (current.lat !== lat || current.lng !== lon) {
            withoutPopupAutoPan(marker, () => marker.setLatLng([lat, lon]));
        }
        if (marker._nearbyStopIconSig !== iconSig) {
            marker._nearbyStopIconSig = iconSig;
            marker.setIcon(buildNearbyBusStopIcon(stop));
        }
        if (isLayerTooltipOpen(marker)) marker.getTooltip().update();
        if (marker.isPopupOpen?.()) withoutPopupAutoPan(marker, () => marker.getPopup().update());
    } else {
        marker = L.marker([lat, lon], {
            icon: buildNearbyBusStopIcon(stop)
        });
        marker._nearbyStop = stop;
        marker._nearbyStopIconSig = iconSig;
        marker.bindTooltip(layer => buildNearbyBusStopTooltip(layer._nearbyStop), {
            className: 'custom-tooltip',
            direction: 'top',
            offset: [0, -14],
            opacity: 1
        });
        marker.bindPopup(layer => buildNearbyBusStopPopup(layer._nearbyStop), {
            className: 'custom-popup',
            closeButton: true,
            autoClose: true,
            closeOnClick: false,
            maxWidth: 300,
            offset: [0, -14]
        });
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            marker.closeTooltip();
            marker.openPopup();
        });
        marker.on('popupopen', event => {
            const el = event.popup?.getElement?.();
            if (!el || el.dataset.stopClickBound === 'true') return;
            el.dataset.stopClickBound = 'true';
            el.addEventListener('click', clickEvent => {
                const chip = clickEvent.target.closest('[data-stop-line]');
                if (!chip) return;
                clickEvent.preventDefault();
                clickEvent.stopPropagation();
                openBusLineFromStopChip(chip.dataset.stopLine);
            });
        });
        store.set(key, marker);
    }
    if (!layers.nearbyStops.hasLayer(marker)) layers.nearbyStops.addLayer(marker);
}

function isTouchPrimaryDevice() {
    return globalThis.matchMedia?.('(hover: none), (pointer: coarse)')?.matches === true;
}

// Abre como máximo un tooltip automático (la estación con ETA más cercana) y solo cuando cambia;
// en dispositivos táctiles ninguno, porque taparía el mapa.
function syncNearbyAutoTooltip(marker) {
    const target = isTouchPrimaryDevice() ? null : marker;
    if (target === nearbyAutoTooltipMarker) return;

    const previous = nearbyAutoTooltipMarker;
    if (previous && isLayerTooltipOpen(previous)) previous.closeTooltip();
    nearbyAutoTooltipMarker = target;
    if (target && !isLayerTooltipOpen(target)) target.openTooltip();
}

function renderNearbyStopsLayer(results) {
    const store = globalThis.nearbyStopMarkers;
    const seenKeys = new Set();
    let autoTooltipCandidate = null;
    const considerAutoTooltip = (marker, station) => {
        if (!station.hasRealtimeData) return;
        const distance = Number(station.distance);
        if (!Number.isFinite(distance)) return;
        if (!autoTooltipCandidate || distance < autoTooltipCandidate.distance) {
            autoTooltipCandidate = { marker, distance };
        }
    };

    (results.subteStations || []).forEach(station => {
        const key = `subte:${station.routeId || ''}:${station.id}`;
        const marker = upsertNearbyStationMarker(store, seenKeys, key, station, station.name, station.color || '#9333ea', 'subte');
        if (!marker) return;

        considerAutoTooltip(marker, station);

        // Pulso visual cuando el subte llega en ≤2 min
        const subteEtaMin = getNearbyItemEtaMinutes(station);
        if (Number.isFinite(subteEtaMin) && subteEtaMin <= 2) {
            upsertNearbyApproachRing(store, seenKeys, `ring:${key}`, station, '#9333ea');
        }
    });

    (results.trainStations || []).forEach(station => {
        const key = `train:${station.lineId || ''}:${station.id}`;
        const marker = upsertNearbyStationMarker(store, seenKeys, key, station, station.name, station.color || '#0ea5e9', 'train');
        if (!marker) return;

        considerAutoTooltip(marker, station);

        // Pulso visual cuando el tren llega en ≤3 min
        const trainEtaMin = getNearbyItemEtaMinutes(station);
        if (Number.isFinite(trainEtaMin) && trainEtaMin <= 3) {
            upsertNearbyApproachRing(store, seenKeys, `ring:${key}`, station, '#0ea5e9');
        }
    });

    // collectNearbyBikeStations solo devuelve estaciones con bicis disponibles.
    (results.bikeStations || []).forEach(station => {
        const key = `bike:${station.station_id ?? `${station.lat},${station.lon}`}`;
        upsertNearbyStationMarker(store, seenKeys, key, station, `🚲 ${station.bikesAvailable}`, '#10b981', 'bike');
    });

    (results.busStops || []).forEach(stop => upsertNearbyBusStopMarker(store, seenKeys, stop));

    syncNearbyAutoTooltip(autoTooltipCandidate?.marker || null);
    pruneNearbyKeyedLayers(layers.nearbyStops, store, seenKeys);
}

function getNearbyCircleLayer() {
    if (!layers) return null;
    if (!layers.nearbyCircle && map) layers.nearbyCircle = L.layerGroup().addTo(map);
    return layers.nearbyCircle;
}

// El círculo vive en su propia capa: redibujarlo no borra las bicisendas de nearbyRadius.
function renderNearbyRadiusCircle(center, radiusMeters) {
    const circleLayer = getNearbyCircleLayer();
    if (!circleLayer) return;

    const existing = circleLayer.getLayers()[0];
    if (existing) {
        existing.setLatLng([center.lat, center.lon]);
        existing.setRadius(radiusMeters);
        return;
    }

    L.circle([center.lat, center.lon], {
        radius: radiusMeters,
        color: '#6366f1',
        weight: 2,
        fillColor: '#6366f1',
        fillOpacity: 0.08
    }).addTo(circleLayer);
}

function formatDistance(distance) {
    const numeric = Number(distance);
    if (!Number.isFinite(numeric)) return '--';

    if (numeric >= 1000) {
        const km = numeric / 1000;
        const decimals = km >= 10 ? 0 : 1;
        return `${km.toFixed(decimals)} km`;
    }

    return `${Math.round(numeric)} m`;
}

function getEtaMinutes(etaText) {
    const raw = String(etaText || '').trim();
    if (!raw) return Number.POSITIVE_INFINITY;

    const normalized = normalizeText(raw);
    if (/(^|[^a-z])(arrib\w*|ya|ahora|inmediat\w*|proximo)($|[^a-z])/.test(normalized)) return 0;

    const minutesMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(min|m|minuto|minutos)\b/);
    if (minutesMatch) {
        return Number(minutesMatch[1].replace(',', '.'));
    }

    const secondsMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(s|seg|segundo|segundos)\b/);
    if (secondsMatch) {
        return Number(secondsMatch[1].replace(',', '.')) / 60;
    }

    return Number.POSITIVE_INFINITY;
}

function getNearbyItemEtaMinutes(item) {
    const etaMinutes = item?.etaMinutes;
    if (etaMinutes !== null && etaMinutes !== undefined && Number.isFinite(Number(etaMinutes))) {
        return Number(etaMinutes);
    }
    return getEtaMinutes(item?.etaText);
}

function sortNearbyItems(items, sortMode, getEtaValue) {
    const source = Array.isArray(items) ? items : [];
    const sorted = [...source];

    sorted.sort((a, b) => {
        const distanceA = Number(a?.distance);
        const distanceB = Number(b?.distance);
        const safeDistanceA = Number.isFinite(distanceA) ? distanceA : Number.POSITIVE_INFINITY;
        const safeDistanceB = Number.isFinite(distanceB) ? distanceB : Number.POSITIVE_INFINITY;

        if (sortMode === 'eta' && typeof getEtaValue === 'function') {
            const etaA = Number(getEtaValue(a));
            const etaB = Number(getEtaValue(b));
            const safeEtaA = Number.isFinite(etaA) ? etaA : Number.POSITIVE_INFINITY;
            const safeEtaB = Number.isFinite(etaB) ? etaB : Number.POSITIVE_INFINITY;

            if (safeEtaA !== safeEtaB) {
                return safeEtaA - safeEtaB;
            }
        }

        return safeDistanceA - safeDistanceB;
    });

    return sorted;
}

function formatNearbyEta(minutes) {
    if (!Number.isFinite(minutes)) return '';
    if (minutes <= 0) return 'Próximo';
    return `${Math.round(minutes)} min`;
}

// item: { badge, badgeColor?, badgeIcon?, title, meta?, value?, valueTone?, distance?, fav?, target? }. Todo dato de API se escapa.
function buildNearbyItemHtml(item, targetKey = '') {
    const star = item.fav && typeof buildFavoriteStarHtml === 'function' ? buildFavoriteStarHtml(item.fav) : '';
    const badgeStyle = item.badgeColor ? ` style="background:${safeCssColor(item.badgeColor)}"` : '';
    let badgeClass = item.badgeIcon ? 'line-badge is-icon' : 'line-badge';
    if (item.badgeIcon && !item.badgeColor) badgeClass += ' is-neutral';
    const badgeA11y = item.badgeIcon ? ' aria-hidden="true"' : '';
    const meta = item.meta ? `<span class="nearby-item-meta">${escapeHtml(item.meta)}</span>` : '';
    const value = item.value
        ? `<span class="nearby-item-value${item.valueTone ? ` is-${item.valueTone}` : ''}">${escapeHtml(item.value)}</span>`
        : '<span class="nearby-item-value is-muted">Sin ETA</span>';
    const distance = item.distance ? `<span class="nearby-item-distance">${escapeHtml(item.distance)}</span>` : '';
    const content = `
            <span class="${badgeClass}"${badgeStyle}${badgeA11y}>${escapeHtml(item.badge)}</span>
            <span class="nearby-item-main">
                <span class="nearby-item-title">${escapeHtml(item.title || '-')}</span>
                ${meta}
            </span>
            <span class="nearby-item-side">${value}${distance}</span>`;
    if (targetKey) {
        return `
        <li class="nearby-item is-clickable">
            <button type="button" class="nearby-item-btn" data-nearby-open="${escapeHtml(targetKey)}">${content}</button>
            ${star}
        </li>`;
    }
    return `
        <li class="nearby-item">${content}${star}
        </li>`;
}

function isNearbySectionOpen(section) {
    return nearbySectionOpen.has(section.key) ? nearbySectionOpen.get(section.key) : section.items.length > 0;
}

function buildNearbySectionHtml(section) {
    const listHtml = section.items.length > 0
        ? `<ul class="nearby-list">${section.items.map((item, idx) => {
            const target = item.target || item.fav || null;
            let key = '';
            if (target) {
                key = `${section.key}:${idx}`;
                nearbyTargetsByKey.set(key, target);
            }
            return buildNearbyItemHtml(item, key);
        }).join('')}</ul>`
        : '<p class="nearby-empty">Nada en este radio.</p>';
    const hidden = section.total - section.items.length;
    let moreHtml = '';
    if (section.expandable) {
        const label = hidden > 0
            ? `Ver ${hidden === 1 ? '1 línea más' : `las ${hidden} restantes`}`
            : 'Ver menos';
        moreHtml = `<button type="button" class="nearby-expand-btn" data-nearby-action="toggle-bus-expand">${label}</button>`;
    } else if (hidden > 0) {
        moreHtml = `<p class="nearby-more">y ${hidden} más en el mapa</p>`;
    }

    return `
        <details class="nearby-section nearby-section-${section.key}" data-section="${section.key}"${isNearbySectionOpen(section) ? ' open' : ''}>
            <summary class="nearby-section-header">
                <span class="nearby-section-title"><span aria-hidden="true">${section.icon}</span> ${section.title}</span>
                <span class="nearby-section-count">${section.total}<span class="sr-only"> resultados</span></span>
            </summary>
            ${listHtml}
            ${moreHtml}
        </details>`;
}

function buildNearbyLocationHintHtml(center) {
    const source = center?.source;
    let text = '';
    let actionLabel = '';
    if (source === 'area') {
        text = 'Mostrando la zona elegida en el mapa.';
        actionLabel = 'Usar mi ubicación';
    } else if (source === 'map') {
        text = 'Sin tu ubicación: mostramos el centro del mapa.';
        actionLabel = 'Usar mi ubicación';
    } else if (source === 'stale') {
        const timestamp = Number(center.timestamp);
        const ageMinutes = Number.isFinite(timestamp) && timestamp > 0
            ? Math.max(1, Math.round((Date.now() - timestamp) / 60000))
            : null;
        const ageText = ageMinutes === null ? '' : ` (hace ${ageMinutes >= 120 ? `${Math.round(ageMinutes / 60)} h` : `${ageMinutes} min`})`;
        text = `Ubicación aproximada${ageText}.`;
        actionLabel = 'Actualizar';
    }
    if (!text) return '';
    const action = isFeatureEnabled('geolocation')
        ? `<button type="button" class="chip chip-small" data-nearby-action="locate">${actionLabel}</button>`
        : '';
    return `<div class="nearby-location-hint"><span>${text}</span>${action}</div>`;
}

function buildNearbyEmptyHtml(radiusMeters) {
    const nextRadius = getNearbyRadiusOptions().find(value => value > radiusMeters);
    const expand = nextRadius
        ? `<button type="button" class="chip" data-nearby-action="expand" data-radius="${nextRadius}">Ampliar a ${formatNearbyRadiusLabel(nextRadius)}</button>`
        : '';
    return `
        <div class="nearby-empty-state">
            <p class="nearby-empty-title">No encontramos nada a menos de ${formatNearbyRadiusLabel(radiusMeters)}.</p>
            <p class="nearby-empty-text">Probá con un radio más grande o buscá en otra zona del mapa.</p>
            ${expand}
        </div>`;
}

function buildNearbySkeletonHtml(rows = 4) {
    const row = '<div class="skeleton-row"><span class="skeleton-badge"></span><span class="skeleton-lines"><span></span><span></span></span><span class="skeleton-side"></span></div>';
    return `<div class="skeleton-list" aria-hidden="true">${row.repeat(rows)}</div>`;
}

function parseNearbyBusLine(rawLabel) {
    const label = (rawLabel || '').toString().trim();
    const match = label.match(/^(\d+)\s*([a-zA-Z][a-zA-Z0-9]{0,4})$/);
    if (match) {
        return { baseLabel: match[1], branch: match[2].toUpperCase() };
    }
    return { baseLabel: label, branch: '' };
}

function formatNearbyBusMeta(entry) {
    const branches = [...entry.branches].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    let branchPart = '';
    if (branches.length === 1) branchPart = `Ramal ${branches[0]}`;
    else if (branches.length > 1 && branches.length <= 3) branchPart = `Ramales ${branches.join(', ')}`;
    else if (branches.length > 3) branchPart = `Ramales ${branches.slice(0, 3).join(', ')} +${branches.length - 3}`;

    let statusPart = 'Parada cercana';
    if (entry.liveCount > 0 && entry.stopCount > 0) statusPart = `${entry.liveCount} en vivo · parada cerca`;
    else if (entry.liveCount > 0) statusPart = `${entry.liveCount} en vivo`;

    return branchPart ? `${branchPart} · ${statusPart}` : statusPart;
}

function buildNearbySections(results, sortMode) {
    const sortedSubteStations = sortNearbyItems(results.subteStations, sortMode, getNearbyItemEtaMinutes);
    const sortedTrainStations = sortNearbyItems(results.trainStations, sortMode, getNearbyItemEtaMinutes);
    const sortedBusVehicles = sortNearbyItems(results.busVehicles, 'distance');
    const sortedBusStops = sortNearbyItems(results.busStops, 'distance');
    const sortedBikeStations = sortNearbyItems(results.bikeStations, 'distance');
    const etaTone = minutes => (Number.isFinite(minutes) && minutes <= 2 ? 'soon' : '');
    const favTarget = (type, data) => (typeof getStationFavoriteTarget === 'function' ? getStationFavoriteTarget(type, data) : null);
    const stationItem = (station, fallbackColor, meta) => {
        const etaMinutes = getNearbyItemEtaMinutes(station);
        return {
            badge: station.lineShort || '?',
            badgeColor: station.color || fallbackColor,
            title: station.name || 'Estación',
            meta,
            value: formatNearbyEta(etaMinutes),
            valueTone: etaTone(etaMinutes),
            distance: formatDistance(station.distance),
            fav: favTarget(station.type, station)
        };
    };

    const sections = [];

    if (isNearbySliceEnabled('subte')) {
        sections.push({
            key: 'subte',
            icon: '🚇',
            title: 'Subte',
            total: sortedSubteStations.length,
            items: sortedSubteStations.slice(0, 5).map(st => stationItem(st, '#9333ea', st.lineShort ? `Línea ${st.lineShort}` : 'Subte'))
        });
    }

    if (isNearbySliceEnabled('train')) {
        sections.push({
            key: 'train',
            icon: '🚆',
            title: 'Trenes',
            total: sortedTrainStations.length,
            items: sortedTrainStations.slice(0, 5).map(st => stationItem(st, '#0ea5e9', st.lineName || (st.lineShort ? `Línea ${st.lineShort}` : 'Tren')))
        });
    }

    if (isNearbySliceEnabled('busVehicles') || isNearbySliceEnabled('busStops')) {
        const busLines = new Map();
        const touchLine = (rawLabel, distance, kind) => {
            const label = (rawLabel || '').toString().trim();
            if (!label || label === '?' || label === '??') return;
            const { baseLabel, branch } = parseNearbyBusLine(label);
            const key = typeof normalizeLineToken === 'function' ? normalizeLineToken(baseLabel) : baseLabel.toLowerCase();
            if (!key) return;
            const dist = Number.isFinite(Number(distance)) ? Number(distance) : Number.POSITIVE_INFINITY;
            let entry = busLines.get(key);
            if (!entry) {
                entry = { label: baseLabel, branches: new Set(), liveCount: 0, stopCount: 0, distance: dist };
                busLines.set(key, entry);
            }
            if (branch) entry.branches.add(branch);
            if (kind === 'live') entry.liveCount += 1;
            else if (kind === 'stop') entry.stopCount += 1;
            if (dist < entry.distance) entry.distance = dist;
        };

        sortedBusVehicles.forEach(item => touchLine(item.line, item.distance, 'live'));
        sortedBusStops.forEach(stop => {
            (Array.isArray(stop.lines) ? stop.lines : []).forEach(line => touchLine(line, stop.distance, 'stop'));
        });

        const busItems = [...busLines.values()]
            .sort((a, b) => (a.distance - b.distance) || a.label.localeCompare(b.label, 'es', { numeric: true }))
            .map(entry => ({
                badge: entry.label,
                badgeColor: getColor('bus', entry.label),
                title: `Línea ${entry.label}`,
                meta: formatNearbyBusMeta(entry),
                value: Number.isFinite(entry.distance) ? formatDistance(entry.distance) : '',
                valueTone: 'distance',
                fav: typeof getBusLineFavoriteTarget === 'function' ? getBusLineFavoriteTarget(entry.label) : null
            }));

        const hasOverflow = busItems.length > NEARBY_BUS_COLLAPSED_LIMIT;
        sections.push({
            key: 'bus',
            icon: '🚌',
            title: 'Colectivos',
            total: busItems.length,
            expandable: hasOverflow,
            items: hasOverflow && !nearbyBusExpanded ? busItems.slice(0, NEARBY_BUS_COLLAPSED_LIMIT) : busItems
        });
    }

    if (isNearbySliceEnabled('bike')) {
        sections.push({
            key: 'bike',
            icon: '🚲',
            title: 'Ecobici',
            total: sortedBikeStations.length,
            items: sortedBikeStations.slice(0, 6).map(st => {
                const bikes = Math.max(0, Number(st.bikesAvailable || 0));
                const cleanName = (typeof getBikeStationSearchName === 'function' ? getBikeStationSearchName(st.name) : st.name) || st.name || 'Estación';
                return {
                    badge: '🚲',
                    badgeIcon: true,
                    badgeColor: '#10b981',
                    title: cleanName,
                    value: `${bikes} ${bikes === 1 ? 'bici' : 'bicis'}`,
                    valueTone: 'bike',
                    distance: formatDistance(st.distance),
                    fav: favTarget('bike', st)
                };
            })
        });
    }
    return sections;
}

// Re-render completo del contenedor (son pocas filas); se conserva el foco en la sección enfocada.
function renderNearbyDetails(results) {
    const container = document.getElementById('nearby-container');
    if (!container) return;

    const sortMode = getNearbySortMode();
    nearbyTargetsByKey = new Map();
    const sections = buildNearbySections(results, sortMode);
    if (sections.length === 0) {
        container.innerHTML = '<p class="nearby-empty">No hay funcionalidades de cercanos habilitadas.</p>';
        return;
    }

    const totalMatches = sections.reduce((acc, section) => acc + section.total, 0);
    const radiusMeters = Number(results.radiusMeters) || getNearbyRadius();
    const radiusLabel = formatNearbyRadiusLabel(radiusMeters);
    const isLoading = !!globalThis.nearbyState?.loading;
    nearbySummaryText = totalMatches > 0
        ? `${totalMatches} ${totalMatches === 1 ? 'resultado' : 'resultados'} a menos de ${radiusLabel}`
        : `Sin resultados a menos de ${radiusLabel}`;
    if (isNearbyPanelOpen && typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(totalMatches, { loading: isLoading });

    const focusedSection = document.activeElement?.closest?.('#nearby-container .nearby-section > summary')
        ? document.activeElement.parentElement.dataset.section
        : null;

    let bodyHtml;
    if (totalMatches === 0) {
        bodyHtml = isLoading ? buildNearbySkeletonHtml(3) : buildNearbyEmptyHtml(radiusMeters);
    } else {
        bodyHtml = `
            <p class="nearby-summary">${nearbySummaryText}</p>
            <div class="nearby-sections">${sections.map(section => buildNearbySectionHtml(section)).join('')}</div>`;
    }

    container.innerHTML = `${buildNearbyLocationHintHtml(results.center)}${bodyHtml}`;
    if (focusedSection) container.querySelector(`[data-section="${focusedSection}"] > summary`)?.focus({ preventScroll: true });
}

async function enrichTrainEtas(trainStations, options = {}) {
    if (!Array.isArray(trainStations) || trainStations.length === 0) return;

    if (!isFeatureEnabled('trainRealtime')) {
        trainStations.forEach(station => {
            station.etaText = 'Sin ETA';
            station.hasRealtimeData = false;
        });
        return;
    }

    const cfg = getNearbyFeatureConfig();
    trainStations.filter(station => !trainLineHasRealtime(station.lineId)).forEach(station => {
        station.etaText = 'Sin horarios en vivo';
        station.etaMinutes = null;
        station.hasRealtimeData = false;
    });
    const withRealtime = trainStations.filter(station => trainLineHasRealtime(station.lineId));
    const sample = withRealtime.slice(0, cfg.maxTrainRealtime);

    await Promise.all(sample.map(async station => {
        const arrivalsRes = await getTrainArrivalsForStation(station, options);
        if (!arrivalsRes?.success) {
            station.etaText = 'Sin ETA';
            station.etaMinutes = null;
            station.hasRealtimeData = false;
            return;
        }

        const arrivals = arrivalsRes.data?.arrivals || [];
        const first = arrivals[0];
        const hasEtaSeconds = first?.etaSeconds !== null && first?.etaSeconds !== undefined;
        station.etaText = first ? formatTrainEta(first.etaSeconds) : 'Sin ETA';
        station.etaMinutes = hasEtaSeconds ? Math.max(0, Math.round(Number(first.etaSeconds) / 60)) : null;
        station.hasRealtimeData = !!first;
    }));

    withRealtime.slice(cfg.maxTrainRealtime).forEach(station => {
        station.etaText = 'Sin ETA';
        station.etaMinutes = null;
        station.hasRealtimeData = false;
    });
}

function setNearbyLoadingState() {
    const container = document.getElementById('nearby-container');
    if (!container) return;
    container.setAttribute('aria-busy', 'true');
    container.innerHTML = buildNearbySkeletonHtml(4);
    setNearbyLiveText('Buscando transportes cercanos…');
}

function setNearbyLiveText(text) {
    const live = document.getElementById('nearby-live');
    if (live && live.textContent !== text) live.textContent = text;
}

async function ensureNearbyBusDataReady() {
    if (!isNearbySliceEnabled('busVehicles')) return;

    const busCacheAgeMs = Date.now() - Number(globalThis.cache.busFetchedAt || 0);
    if (Array.isArray(globalThis.cache.bus) && busCacheAgeMs < NEARBY_BUS_CACHE_MAX_AGE_MS) return;

    const snapshot = await fetchBusSnapshot();
    if (snapshot) {
        updateBusCache(snapshot);
        return;
    }

    if (!Array.isArray(globalThis.cache.bus)) globalThis.cache.bus = [];
}

async function ensureNearbyBikeDataReady() {
    if (!isNearbySliceEnabled('bikeStations')) return;

    const bikeAgeMs = Date.now() - Number(globalThis.cache.bikeFetchedAt || 0);
    const stationsStale = bikeAgeMs >= NEARBY_BIKE_MAX_AGE_MS;
    const stationsOk = stationsStale ? await refreshBikeNow({ force: true }) : true;

    if (!stationsOk && !Array.isArray(globalThis.cache.bike)) globalThis.cache.bike = [];
}

async function ensureNearbyStaticDataReady() {
    const pendingLoads = [];
    if (isNearbySliceEnabled('subte')
        && (!globalThis.cache.subteStatic?.lines || !globalThis.cache.subteStatic?.stations)) {
        pendingLoads.push(loadSubteStaticFromKV());
    }

    if (isNearbySliceEnabled('train')
        && (!globalThis.cache.trainStatic?.lines || !globalThis.cache.trainStatic?.stations)) {
        pendingLoads.push(loadTrainStaticFromKV());
    }

    if (pendingLoads.length > 0) await Promise.all(pendingLoads);
}

function isCurrentNearbyRefresh(requestId) {
    return requestId === nearbyRefreshRequestId;
}

function renderNearbyErrorState() {
    const container = document.getElementById('nearby-container');
    if (!container) return;
    container.innerHTML = `
        <div class="nearby-empty-state is-error">
            <p class="nearby-empty-title">No pudimos cargar lo cercano</p>
            <p class="nearby-empty-text">No se pudo obtener ubicación o datos cercanos.</p>
            <button type="button" class="chip" data-nearby-action="retry">Reintentar</button>
        </div>`;
}

function storeNearbyResults(center, radiusMeters, results) {
    globalThis.nearbyState.active = true;
    globalThis.nearbyState.lastCenter = center;
    globalThis.nearbyState.lastRadius = radiusMeters;
    globalThis.nearbyState.lastResults = results;
}

function focusMapOnNearbyArea(center, radiusMeters) {
    const fallbackRadius = getNearbyFeatureConfig().defaultRadius;
    const baseRadius = Number.isFinite(Number(radiusMeters)) ? Number(radiusMeters) : fallbackRadius;
    const clampedRadius = Math.min(5000, Math.max(200, baseRadius));

    // Acerca mas para usar el radio como referencia visual y cortar parte del circulo.
    let targetZoom = 15.3;
    if (clampedRadius <= 3000) targetZoom = 15.6;
    if (clampedRadius <= 2000) targetZoom = 15.9;
    if (clampedRadius <= 1200) targetZoom = 16.2;
    if (clampedRadius <= 700) targetZoom = 16.5;

    if (map?.flyTo) {
        moveMapTo(map, getVisibleMapCenter([center.lat, center.lon], targetZoom), targetZoom, {
            animate: true,
            duration: 1.75,
            easeLinearity: 0.14,
            noMoveStart: true
        });
        return;
    }

    if (!map?.fitBounds) return;
    const fallbackBounds = L.circle([center.lat, center.lon], { radius: clampedRadius * 0.44 }).getBounds();
    map.fitBounds(fallbackBounds, {
        padding: [12, 12],
        maxZoom: targetZoom,
        animate: !prefersReducedMotion(),
        duration: 1.65,
        easeLinearity: 0.14
    });
}

function applyNearbyResults(center, radiusMeters, results, silent, overlayOptions = {}) {
    storeNearbyResults(center, radiusMeters, results);
    renderNearbyMapOverlay(center, radiusMeters, results, overlayOptions);
    renderNearbyDetails(results);

    if (!silent && center?.source !== 'area') {
        focusMapOnNearbyArea(center, radiusMeters);
    }
}

function getNearbyOverlayOptions(shouldDelayRadiusCircle) {
    return { showRadiusCircle: !shouldDelayRadiusCircle };
}

function setNearbyStatusValue(state) {
    if (typeof setStatus === 'function') setStatus(state);
}

function beginNearbyRefreshStatus(requestId, silent) {
    if (silent) return;

    if (!globalThis.nearbyState) return;

    globalThis.nearbyState.loading = true;
    globalThis.nearbyState.loadingRequestId = requestId;
    setNearbyStatusValue('CARGANDO');
    setNearbyLoadingState();
}

function endNearbyRefreshStatus(requestId, state) {
    if (!globalThis.nearbyState) return;
    if (Number(globalThis.nearbyState.loadingRequestId) !== Number(requestId)) return;

    globalThis.nearbyState.loading = false;
    globalThis.nearbyState.loadingRequestId = 0;
    setNearbyStatusValue(state);
    document.getElementById('nearby-container')?.removeAttribute('aria-busy');
    if (state === 'ERROR') {
        setNearbyLiveText('No se pudieron cargar los transportes cercanos.');
        return;
    }
    // El último render pudo ser el esqueleto (sin resultados mientras cargaba): se vuelve a dibujar.
    const lastResults = globalThis.nearbyState.lastResults;
    if (isNearbyPanelOpen && lastResults) renderNearbyDetails(lastResults);
    setNearbyLiveText(nearbySummaryText);
}

function waitForNearbyMapStabilization(timeoutMs = 3200) {
    return new Promise(resolve => {
        if (!map?.once) {
            resolve();
            return;
        }

        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };

        const timer = setTimeout(done, Math.max(2600, timeoutMs));

        // Espera al proximo tick para ignorar moveend sincronos de animaciones previas.
        setTimeout(() => {
            if (settled || !map?.once) return;
            map.once('moveend', done);
        }, 0);
    });
}

function buildNearbyProgressiveContext(
    requestId,
    center,
    radiusMeters,
    previousResults = {},
    options = {}
) {
    const {
        shouldDelayRadiusCircle = false,
        shouldReuseBusStops = false,
        shouldReuseBusVehicles = false,
        shouldReuseSubteStations = false,
        shouldReuseTrainStations = false
    } = options;

    const previousBusStops = Array.isArray(previousResults.busStops) ? previousResults.busStops : [];
    const previousBusVehicles = Array.isArray(previousResults.busVehicles) ? previousResults.busVehicles : [];
    const previousSubteStations = Array.isArray(previousResults.subteStations) ? previousResults.subteStations : [];
    const previousTrainStations = Array.isArray(previousResults.trainStations) ? previousResults.trainStations : [];

    const collectedSubteStations = collectNearbySubteStations(center, radiusMeters);
    const collectedTrainStations = collectNearbyTrainStations(center, radiusMeters);
    const collectedBusVehicles = collectNearbyBusVehicles(center, radiusMeters);

    const stableSubteStations = (shouldReuseSubteStations && collectedSubteStations.length === 0)
        ? previousSubteStations
        : collectedSubteStations;

    const stableTrainStations = (shouldReuseTrainStations && collectedTrainStations.length === 0)
        ? previousTrainStations
        : collectedTrainStations;

    const stableBusVehicles = (shouldReuseBusVehicles && collectedBusVehicles.length === 0)
        ? previousBusVehicles
        : collectedBusVehicles;

    const results = {
        center,
        radiusMeters,
        subteStations: stableSubteStations,
        trainStations: stableTrainStations,
        busVehicles: stableBusVehicles,
        bikeStations: collectNearbyBikeStations(center, radiusMeters),
        bikeRoutes: null,
        busStops: shouldReuseBusStops ? previousBusStops : []
    };

    return {
        requestId,
        center,
        radiusMeters,
        results,
        shouldDelayRadiusCircle,
        radiusCircleRevealed: !shouldDelayRadiusCircle,
        shouldReuseBusStops,
        shouldReuseBusVehicles,
        shouldReuseSubteStations,
        shouldReuseTrainStations
    };
}

function renderNearbyInitialState(context, silent) {
    applyNearbyResults(
        context.center,
        context.radiusMeters,
        context.results,
        silent,
        getNearbyOverlayOptions(context.shouldDelayRadiusCircle)
    );
}

function revealNearbyRadiusCircle(context) {
    if (context.radiusCircleRevealed) return;
    if (!isCurrentNearbyRefresh(context.requestId)) return;

    context.shouldDelayRadiusCircle = false;
    context.radiusCircleRevealed = true;

    // Reveal liviano: dibuja solo el circulo y evita rerender completo del panel.
    renderNearbyRadiusCircle(context.center, context.radiusMeters);
}

async function synchronizeNearbyRadiusCircle(context) {
    if (!context.shouldDelayRadiusCircle) return;

    await waitForNearbyMapStabilization();
    revealNearbyRadiusCircle(context);
}

function handleNearbyRefreshError(requestId, silent, error) {
    if (!isCurrentNearbyRefresh(requestId)) return;
    if (!silent) renderNearbyErrorState();
    setNearbyStatusValue('ERROR');
    console.warn('Nearby transport error', error);
}

async function resolveNearbyRefreshContext(requestId, allowLocatePrompt, previousResults = {}, options = {}) {
    const {
        silent = false,
        shouldReuseBusStops = false,
        shouldReuseBusVehicles = false,
        shouldReuseSubteStations = false,
        shouldReuseTrainStations = false
    } = options;

    const radiusMeters = getNearbyRadius();
    const [center] = await Promise.all([
        getNearbyCenterPosition({ allowLocatePrompt }),
        ensureNearbyStaticDataReady()
    ]);

    if (!center) throw new Error('Sin ubicación disponible');
    if (!isCurrentNearbyRefresh(requestId)) return null;

    // "Buscar en esta zona" no mueve el mapa y con movimiento reducido el salto es instantáneo:
    // en ambos casos no hay animación que esperar para dibujar el círculo.
    const shouldDelayRadiusCircle = !silent && center.source !== 'area' && !prefersReducedMotion();

    const context = buildNearbyProgressiveContext(
        requestId,
        center,
        radiusMeters,
        previousResults,
        {
            shouldDelayRadiusCircle,
            shouldReuseBusStops,
            shouldReuseBusVehicles,
            shouldReuseSubteStations,
            shouldReuseTrainStations
        }
    );
    context.silent = silent;
    return context;
}

async function runNearbyProgressiveTasks(context) {
    const progressiveTasks = [
        runNearbyBikeProgressiveTask(context),
        runNearbyBusProgressiveTask(context),
        runNearbySubteProgressiveTask(context),
        runNearbyTrainProgressiveTask(context)
    ];

    await Promise.allSettled(progressiveTasks);
}

function renderNearbyProgressiveUpdate(context) {
    const { center, radiusMeters, results, shouldDelayRadiusCircle } = context;
    applyNearbyResults(center, radiusMeters, results, true, getNearbyOverlayOptions(shouldDelayRadiusCircle));
}

async function runNearbyBikeProgressiveTask(context) {
    await ensureNearbyBikeDataReady();
    if (!isCurrentNearbyRefresh(context.requestId)) return;

    context.results.bikeStations = collectNearbyBikeStations(context.center, context.radiusMeters);
    renderNearbyProgressiveUpdate(context);
}

async function runNearbyBusProgressiveTask(context) {
    await ensureNearbyBusDataReady();
    if (!isCurrentNearbyRefresh(context.requestId)) return;

    const refreshedBusVehicles = collectNearbyBusVehicles(context.center, context.radiusMeters);
    if (refreshedBusVehicles.length > 0 || !context.shouldReuseBusVehicles) {
        context.results.busVehicles = refreshedBusVehicles;
    }
    renderNearbyProgressiveUpdate(context);

    if (!context.shouldReuseBusStops) {
        const refreshedBusStops = await collectNearbyBusStops(
            context.center,
            context.radiusMeters,
            context.results.busVehicles
        );
        if (!isCurrentNearbyRefresh(context.requestId)) return;
        if (Array.isArray(refreshedBusStops) && refreshedBusStops.length > 0) {
            context.results.busStops = refreshedBusStops;
        }
    }

    renderNearbyProgressiveUpdate(context);
}

async function runNearbySubteProgressiveTask(context) {
    if (!isNearbySliceEnabled('subte')) return;

    const subteForecastAgeMs = Date.now() - Number(globalThis.cache.subteFetchedAt || 0);
    const shouldRefreshSubteForecast = !Array.isArray(globalThis.cache.subteForecast)
        || globalThis.cache.subteForecast.length === 0
        || subteForecastAgeMs > NEARBY_SUBTE_FORECAST_MAX_AGE_MS;
    if (shouldRefreshSubteForecast) {
        await refreshSubteNow({ force: true });
        if (!isCurrentNearbyRefresh(context.requestId)) return;
    }

    const refreshedSubteStations = collectNearbySubteStations(context.center, context.radiusMeters);
    if (refreshedSubteStations.length > 0 || !context.shouldReuseSubteStations) {
        context.results.subteStations = refreshedSubteStations;
    }
    renderNearbyProgressiveUpdate(context);
}

async function runNearbyTrainProgressiveTask(context) {
    // Refresh silencioso: los arribos se renuevan al ritmo de POLLING.trainIntervalMs, no en cada ciclo.
    const options = context.silent ? { maxAgeMs: NEARBY_TRAIN_ETA_MAX_AGE_MS } : {};
    await enrichTrainEtas(context.results.trainStations, options);
    if (!isCurrentNearbyRefresh(context.requestId)) return;

    renderNearbyProgressiveUpdate(context);
}

async function refreshNearbyTransport(options = {}) {
    if (!isFeatureEnabled('nearbyPanel')) return;

    const { silent = false, allowLocatePrompt = !silent, keepAreaCenter = false } = options;
    const requestId = ++nearbyRefreshRequestId;
    // Una búsqueda explícita vuelve a centrar en el usuario; los refresh silenciosos mantienen la zona.
    if (!silent && !keepAreaCenter) globalThis.nearbyState.areaCenter = null;
    initNearbyControls();

    const previousResults = {
        busStops: Array.isArray(globalThis.nearbyState?.lastResults?.busStops)
            ? [...globalThis.nearbyState.lastResults.busStops]
            : [],
        busVehicles: Array.isArray(globalThis.nearbyState?.lastResults?.busVehicles)
            ? [...globalThis.nearbyState.lastResults.busVehicles]
            : [],
        subteStations: Array.isArray(globalThis.nearbyState?.lastResults?.subteStations)
            ? [...globalThis.nearbyState.lastResults.subteStations]
            : [],
        trainStations: Array.isArray(globalThis.nearbyState?.lastResults?.trainStations)
            ? [...globalThis.nearbyState.lastResults.trainStations]
            : []
    };

    const shouldReuseBusStops = silent && previousResults.busStops.length > 0;
    const shouldReuseBusVehicles = silent && previousResults.busVehicles.length > 0;
    const shouldReuseSubteStations = silent && previousResults.subteStations.length > 0;
    const shouldReuseTrainStations = silent && previousResults.trainStations.length > 0;

    beginNearbyRefreshStatus(requestId, silent);

    let finalStatus = 'LIVE';
    try {
        const progressiveContext = await resolveNearbyRefreshContext(
            requestId,
            allowLocatePrompt,
            previousResults,
            {
                silent,
                shouldReuseBusStops,
                shouldReuseBusVehicles,
                shouldReuseSubteStations,
                shouldReuseTrainStations
            }
        );
        if (!progressiveContext) return;

        renderNearbyInitialState(progressiveContext, silent);
        const circleSyncPromise = synchronizeNearbyRadiusCircle(progressiveContext);
        await runNearbyProgressiveTasks(progressiveContext);
        await circleSyncPromise;
        revealNearbyRadiusCircle(progressiveContext);
    } catch (error) {
        if (isCurrentNearbyRefresh(requestId)) finalStatus = 'ERROR';
        handleNearbyRefreshError(requestId, silent, error);
    } finally {
        endNearbyRefreshStatus(requestId, finalStatus);
        reportNearbyRefreshResult(requestId, silent, finalStatus);
    }
}

// Un refresh visible que falla ya muestra el error (con Reintentar) en la vista; uno silencioso,
// con resultados viejos en pantalla, lo avisa arriba de la hoja.
function reportNearbyRefreshResult(requestId, silent, finalStatus) {
    if (!isCurrentNearbyRefresh(requestId) || typeof reportSourceResult !== 'function') return;
    if (finalStatus !== 'ERROR') {
        globalThis.nearbyState.updatedAt = Date.now();
        reportSourceResult('nearby', true);
    } else if (silent) {
        reportSourceResult('nearby', false);
    }
}

function closeNearbyPanel(options = {}) {
    const { restoreFilters = true } = options;
    const wasOpen = isNearbyPanelOpen;
    nearbyRefreshRequestId += 1;
    isNearbyPanelOpen = false;
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('nearby', false);
    }

    const panel = document.getElementById('nearby-panel');
    if (panel) {
        panel.classList.remove('is-open');
    }

    clearNearbyMapOverlay();
    globalThis.nearbyState.active = false;
    globalThis.nearbyState.lastResults = null;
    globalThis.nearbyState.areaCenter = null;
    globalThis.nearbyState.loading = false;
    globalThis.nearbyState.loadingRequestId = 0;
    if (typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(null);
    if (typeof clearSourceError === 'function') clearSourceError('nearby');

    const savedTypes = nearbySavedActiveTypes;
    nearbySavedActiveTypes = null;
    if (!wasOpen) return;

    setNearbyStatusValue('LIVE');
    if (restoreFilters && savedTypes) {
        restoreMainTransportFilters(savedTypes).catch(() => {});
    }
}

async function openNearbyPanel(options = {}) {
    if (!isFeatureEnabled('nearbyPanel')) return;

    const { silentRefresh = false, keepAreaCenter = false } = options;

    const alertsPanel = document.getElementById('alerts-panel');
    const isAlertsOpen = alertsPanel?.classList?.contains('is-open');
    if (isAlertsOpen && typeof toggleAlertPanel === 'function') {
        await toggleAlertPanel();
    }
    if (typeof closeDirectionsPanel === 'function') {
        closeDirectionsPanel();
    }

    isNearbyPanelOpen = true;
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('nearby', true);
    }

    const panel = document.getElementById('nearby-panel');
    if (!panel) return;

    deactivateMainTransportFilters();
    panel.classList.add('is-open');
    if (typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(0, { loading: true });
    initNearbyControls();
    await refreshNearbyTransport({ silent: silentRefresh, keepAreaCenter });
}

async function searchNearbyInMapArea() {
    if (!isFeatureEnabled('nearbyPanel')) return;
    const center = getNearbyCenterFromMapFallback();
    if (!center) return;

    globalThis.nearbyState.areaCenter = center;
    if (!isNearbyPanelOpen) {
        await openNearbyPanel({ keepAreaCenter: true });
        return;
    }
    await refreshNearbyTransport({ allowLocatePrompt: false, keepAreaCenter: true });
}

async function toggleNearbyPanel() {
    if (!isFeatureEnabled('nearbyPanel')) return;

    if (isNearbyPanelOpen) {
        closeNearbyPanel();
        return;
    }

    await openNearbyPanel();
}

async function activateNearbyFromLocation() {
    if (!isFeatureEnabled('nearbyPanel')) return;

    if (!isNearbyPanelOpen) {
        await openNearbyPanel();
        return;
    }

    await refreshNearbyTransport({ allowLocatePrompt: false });
}
