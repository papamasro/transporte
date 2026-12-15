// Estado, recolección por radio y pipeline progresivo de refresco de Cercano a vos.
const nearbyRuntime = {
    isNearbyPanelOpen: false,
    nearbyRadiusMeters: null,
    nearbySortMode: 'distance',
    nearbySummaryText: '',
    nearbyBusExpanded: false,
    nearbyRefreshRequestId: 0,
    nearbyNextGeolocationAttemptAt: 0,
    nearbySavedActiveTypes: null,
    nearbyPrunePending: false,
    nearbyRenderedBikeRoutes: null,
    nearbyAutoTooltipMarker: null
};

for (const key of Object.keys(nearbyRuntime)) {
    Object.defineProperty(globalThis, key, {
        configurable: true,
        enumerable: true,
        get: () => nearbyRuntime[key],
        set: value => { nearbyRuntime[key] = value; }
    });
}

// Secciones que el usuario abrió/cerró a mano (clave -> abierta); el resto se abre si tiene resultados.
const nearbySectionOpen = new Map();
const NEARBY_BUS_COLLAPSED_LIMIT = 5;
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
            // Si el GPS falla o es aproximado, locateUser restaura la ubicación conocida o devuelve null.
            const loc = toNearbyCenter(await locateUser({ autoActivateNearby: false, refreshNearby: false, skipRelocatePrompt: true }));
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

    return { source: 'missing' };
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
    if (center.source === 'missing') {
        clearNearbyMapOverlay();
        globalThis.nearbyState.active = false;
        globalThis.nearbyState.lastResults = null;
        if (typeof renderNearbyLocationRequired === 'function') renderNearbyLocationRequired();
        if (typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(0, { loading: false });
        return null;
    }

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

Object.assign(globalThis, { getNearbyFeatureConfig, getNearbyCenterFromMapFallback, toNearbyCenter, isNearbyLocationFresh, getNearbyCenterPosition, getSubteEtaInfo, collectNearbySubteStations, collectNearbyTrainStations, collectNearbyBusVehicles, getNearbyRadiusBounds, isPointWithinNearbyRadius, getBikeFeatureBounds, nearbyBoundsIntersect, clipBikeRoutesByNearbyRadius, collectNearbyBikeStations, enrichTrainEtas, setNearbyLoadingState, setNearbyLiveText, ensureNearbyBusDataReady, ensureNearbyBikeDataReady, ensureNearbyStaticDataReady, isCurrentNearbyRefresh, renderNearbyErrorState, applyNearbyResults, getNearbyOverlayOptions, setNearbyStatusValue, beginNearbyRefreshStatus, endNearbyRefreshStatus, waitForNearbyMapStabilization, buildNearbyProgressiveContext, renderNearbyInitialState, revealNearbyRadiusCircle, synchronizeNearbyRadiusCircle, handleNearbyRefreshError, resolveNearbyRefreshContext, runNearbyProgressiveTasks, renderNearbyProgressiveUpdate, runNearbyBikeProgressiveTask, runNearbyBusProgressiveTask, runNearbySubteProgressiveTask, runNearbyTrainProgressiveTask, refreshNearbyTransport, reportNearbyRefreshResult, nearbyRuntime, nearbySectionOpen, NEARBY_BUS_COLLAPSED_LIMIT, NEARBY_GEO_RETRY_COOLDOWN_MS, NEARBY_SUBTE_FORECAST_MAX_AGE_MS, NEARBY_BIKE_MAX_AGE_MS, NEARBY_TRAIN_ETA_MAX_AGE_MS, NEARBY_BUS_CACHE_MAX_AGE_MS, nearbyBikeFeatureBounds });
export { getNearbyFeatureConfig, getNearbyCenterFromMapFallback, toNearbyCenter, isNearbyLocationFresh, getNearbyCenterPosition, getSubteEtaInfo, collectNearbySubteStations, collectNearbyTrainStations, collectNearbyBusVehicles, getNearbyRadiusBounds, isPointWithinNearbyRadius, getBikeFeatureBounds, nearbyBoundsIntersect, clipBikeRoutesByNearbyRadius, collectNearbyBikeStations, enrichTrainEtas, setNearbyLoadingState, setNearbyLiveText, ensureNearbyBusDataReady, ensureNearbyBikeDataReady, ensureNearbyStaticDataReady, isCurrentNearbyRefresh, renderNearbyErrorState, applyNearbyResults, getNearbyOverlayOptions, setNearbyStatusValue, beginNearbyRefreshStatus, endNearbyRefreshStatus, waitForNearbyMapStabilization, buildNearbyProgressiveContext, renderNearbyInitialState, revealNearbyRadiusCircle, synchronizeNearbyRadiusCircle, handleNearbyRefreshError, resolveNearbyRefreshContext, runNearbyProgressiveTasks, renderNearbyProgressiveUpdate, runNearbyBikeProgressiveTask, runNearbyBusProgressiveTask, runNearbySubteProgressiveTask, runNearbyTrainProgressiveTask, refreshNearbyTransport, reportNearbyRefreshResult, nearbyRuntime, nearbySectionOpen, NEARBY_BUS_COLLAPSED_LIMIT, NEARBY_GEO_RETRY_COOLDOWN_MS, NEARBY_SUBTE_FORECAST_MAX_AGE_MS, NEARBY_BIKE_MAX_AGE_MS, NEARBY_TRAIN_ETA_MAX_AGE_MS, NEARBY_BUS_CACHE_MAX_AGE_MS, nearbyBikeFeatureBounds };
