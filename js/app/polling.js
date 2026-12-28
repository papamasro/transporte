// Polling adaptativo por fuente de transporte, cola de refrescos forzados y pausa en segundo plano.
// Pedidos manuales que llegan con un ciclo en curso se encolan: el botón o Reintentar nunca se pierden.
// true = todas las fuentes activas; Set = solo esas.
let queuedForcedRefresh = null;

// Manual / arranque: pide todas las fuentes activas aunque no haya vencido su intervalo.
function forceRefresh() {
    checkForAppUpdate({ force: true });
    if (isRefreshing) {
        queuedForcedRefresh = true;
        return;
    }
    refreshLoop({ force: true });
}

function forceRefreshSource(source) {
    if (!isRefreshing) {
        refreshLoop({ forceSources: new Set([source]) });
        return;
    }
    if (queuedForcedRefresh === true) return;
    queuedForcedRefresh ||= new Set();
    queuedForcedRefresh.add(source);
}

function runQueuedForcedRefresh() {
    const queued = queuedForcedRefresh;
    queuedForcedRefresh = null;
    if (queued === true) refreshLoop({ force: true });
    else if (queued) refreshLoop({ forceSources: queued });
}

// "Reintentar" de un aviso: vuelve a pedir solo esa fuente.
function retryDataSource(source) {
    if (source === 'nearby') {
        if (typeof refreshNearbyTransport === 'function') refreshNearbyTransport({ keepAreaCenter: true }).catch(() => {});
        return;
    }
    // Subte y trenes sin datos estáticos (falló la activación): se reintenta la activación completa.
    const staticMissing = (source === 'subte' && !globalThis.cache.subteStatic?.lines)
        || (source === 'train' && !globalThis.cache.trainStatic?.lines);
    if (staticMissing && activeTypes[source]) retryTypeActivation(source);
    else if (Object.hasOwn(pollLastAt, source)) forceRefreshSource(source);
    else forceRefresh();
}

async function retryTypeActivation(type) {
    const toggleSeq = ++typeToggleSeq[type];
    const isCurrent = () => toggleSeq === typeToggleSeq[type];
    const activated = await activateType(type, isCurrent);
    if (!isCurrent() || !activeTypes[type]) return;
    reportSourceResult(type, activated);
    if (activated) markDataUpdated();
    renderMarkers({ force: true });
    setStatus(activated ? 'LIVE' : 'ERROR');
}

function handleConnectivityRestored() {
    forceRefresh();
    if (globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
        refreshNearbyTransport({ silent: true, keepAreaCenter: true }).catch(() => {});
    }
}

function markDataUpdated() {
    setMapStatusUpdated(Date.now());
}

// Acepta el array de posiciones o el snapshot de fetchBusSnapshot() ({ current, prev, ... }).
function updateBusCache(busData) {
    const snapshot = Array.isArray(busData) ? { current: busData, prev: null } : busData;
    if (Array.isArray(snapshot?.current)) {
        busAnimIngestSnapshot(snapshot.current, snapshot.prev, snapshot);
        globalThis.cache.bus = snapshot.current;
        globalThis.cache.busFetchedAt = Date.now();
        markDataUpdated();
        if (typeof refreshOpenSearchSuggestions === 'function') refreshOpenSearchSuggestions();
    } else {
        console.warn('Datos de colectivos inválidos o error de red. Se preserva el caché existente.');
    }
}

// /colectivos/vehiclePositionsKV trae además el snapshot previo del worker: solo vale la pena
// (pesa el doble) cuando el cliente no tiene un snapshot propio reciente para animar. Si la ruta
// no está desplegada (404) no se vuelve a pedir en la sesión; ante 5xx se pausa un rato.
const busKvState = { unsupported: false, retryAfter: 0 };
const BUS_KV_RETRY_AFTER_5XX_MS = 10 * 60 * 1000;

function shouldUseBusKv() {
    const kvPath = APP_PATHS.busVehiclePositionsKV;
    if (!kvPath || busKvState.unsupported || Date.now() < busKvState.retryAfter) return false;
    if (!isFeatureEnabled('busAnimation') || appConfig.BUS_ANIMATION?.enabled === false || prefersReducedMotion()) return false;
    const maxAgeMs = Number(appConfig.BUS_ANIMATION?.kvWhenSnapshotOlderThanMs ?? 75000);
    return Date.now() - Number(globalThis.cache.busFetchedAt || 0) > maxAgeMs;
}

function parseBusKvPayload(payload) {
    const current = payload?.current;
    if (!Array.isArray(current?.data)) return null;
    const prev = Array.isArray(payload.prev?.data) ? payload.prev : null;
    return {
        current: current.data,
        prev: prev ? prev.data : null,
        currentTs: Number(current.ts),
        prevTs: prev ? Number(prev.ts) : Number.NaN
    };
}

// null = no se pudo obtener (se preserva el caché).
// options.fastSimple = true omite vehiclePositionsKV (pesa el doble) para poblar rápido Cómo llegar.
async function fetchBusSnapshot(options = {}) {
    if (!options?.fastSimple && shouldUseBusKv()) {
        const kvRes = await fetchAPI(APP_PATHS.busVehiclePositionsKV);
        const parsed = kvRes.success ? parseBusKvPayload(kvRes.data) : null;
        if (parsed) return parsed;
        if (kvRes.status === 404) busKvState.unsupported = true;
        else if (kvRes.status >= 500 || kvRes.success) busKvState.retryAfter = Date.now() + BUS_KV_RETRY_AFTER_5XX_MS;
        // status 0 (red/timeout): la ruta simple también fallaría.
        else if (kvRes.status === 0) return null;
    }
    const busData = await fetchWithRetry(APP_PATHS.busVehiclePositions);
    return Array.isArray(busData) ? { current: busData, prev: null } : null;
}

function hasActiveSearch() {
    return !!normalizeText(document.getElementById('search')?.value || '');
}

// Colectivos de la capa principal: activos y con zoom suficiente (o con búsqueda de línea).
function isMainBusPollingNeeded() {
    if (!activeTypes.bus || !isTransportTypeEnabled('bus')) return false;
    if (hasActiveSearch()) return true;
    const minZoom = Number(appConfig.POLLING?.busMinZoom);
    return !map || !Number.isFinite(minZoom) || map.getZoom() >= minZoom;
}

function isNearbyBusPollingNeeded() {
    return !!globalThis.nearbyState?.active && isNearbySliceEnabled('busVehicles');
}

function isDirectionsRouteTypeOpen(routeType) {
    const state = globalThis.directionsState;
    return !!(state?.isOpen && Array.isArray(state.routes) && state.routes.some(r =>
        r?.type === routeType || (Array.isArray(r?.legs) && r.legs.some(l => l?.mode === routeType))
    ));
}

function isDirectionsBusPollingNeeded() {
    return isDirectionsRouteTypeOpen('bus');
}

function isDirectionsSubtePollingNeeded() {
    return isDirectionsRouteTypeOpen('subte');
}

function isDirectionsTrainPollingNeeded() {
    return isDirectionsRouteTypeOpen('train');
}

async function refreshDirectionsTrainArrivals() {
    const state = globalThis.directionsState;
    if (!state?.isOpen || !Array.isArray(state.routes) || typeof fetchAPI !== 'function' || typeof getAppPath !== 'function') {
        return null;
    }
    const lineIds = Array.from(new Set(
        state.routes
            .filter(r => r?.type === 'train')
            .map(r => r.legs?.find(l => l.mode === 'train')?.lineId)
            .filter(Boolean)
    ));
    if (lineIds.length === 0) return null;
    const trainPath = getAppPath('trainLineArrivals', '/trenes/arribosLinea');
    const responses = await Promise.all(lineIds.map(lineId => fetchAPI(`${trainPath}?linea=${encodeURIComponent(lineId)}`)));
    let stored = 0;
    responses.forEach(res => {
        if (res?.success && typeof storeTrainLineArrivals === 'function') {
            stored += storeTrainLineArrivals(res.data);
        }
    });
    return stored > 0 ? true : null;
}

// Las posiciones de colectivos también las puede haber pedido el panel de cercanos (busFetchedAt).
function getSourceLastAt(source) {
    if (source === 'bus') return Math.max(pollLastAt.bus, Number(globalThis.cache.busFetchedAt || 0));
    return pollLastAt[source];
}

function getSourceInterval(source) {
    if (source === 'bus' && !isMainBusPollingNeeded()) return POLL_INTERVALS.nearby;
    return POLL_INTERVALS[source];
}

// force: boolean (todas) o Set de fuentes forzadas.
function isSourceDue(source, force, now = Date.now()) {
    if (force === true || (force instanceof Set && force.has(source))) return true;
    return (now - getSourceLastAt(source)) >= getSourceInterval(source) - POLL_SLACK_MS;
}

// Al acercar el mapa (o buscar) con colectivos vencidos se pide enseguida, sin esperar al timer.
function refreshIfBusBecameDue() {
    if (isRefreshing || document.hidden || !isFeatureEnabled('autoRefresh')) return;
    if (isMainBusPollingNeeded() && isSourceDue('bus', false)) refreshLoop();
}

async function refreshBusForLoop(force) {
    const mainNeeded = isMainBusPollingNeeded();
    const nearbyNeeded = isNearbyBusPollingNeeded();
    const directionsNeeded = isDirectionsBusPollingNeeded();

    if (!activeTypes.bus && !nearbyNeeded && !directionsNeeded) {
        // Preservar el caché precargado mientras el usuario está en el asistente inicial / Cómo llegar.
        if (!globalThis.directionsState?.isOpen) {
            globalThis.cache.bus = [];
            globalThis.cache.busFetchedAt = 0;
        }
        clearBusRouteLayers();
        return null;
    }
    if (!mainNeeded && !nearbyNeeded && !directionsNeeded) return null;
    if (!isSourceDue('bus', force)) return null;

    pollLastAt.bus = Date.now();
    const snapshot = await fetchBusSnapshot();
    if (activeTypes.bus || globalThis.nearbyState?.active || isDirectionsBusPollingNeeded()) updateBusCache(snapshot);
    if (!activeTypes.bus && !globalThis.markerState?.selectedBusVehicleKey) clearBusRouteLayers();
    return !!snapshot;
}

async function refreshBikeForLoop() {
    const [bikeOk, bikeRoutesOk] = await Promise.all([
        refreshBikeNow(),
        refreshBikeRoutesNow()
    ]);
    if (bikeOk === false || bikeRoutesOk === false) return false;
    return bikeOk === true || bikeRoutesOk === true ? true : null;
}

// Tareas de un ciclo: cada fuente solo si su capa está activa y venció su intervalo.
// Cada tarea lleva su fuente para que un fallo avise solo de esa fuente.
function collectRefreshTasks(force) {
    const now = Date.now();
    const nearbyDue = !!globalThis.nearbyState?.active && isSourceDue('nearby', force, now);
    const tasks = [{ source: 'bus', promise: refreshBusForLoop(force) }];
    const due = source => {
        if (!isSourceDue(source, force, now)) return false;
        pollLastAt[source] = now;
        return true;
    };
    const directionsSubteNeeded = isDirectionsSubtePollingNeeded();
    const directionsTrainNeeded = isDirectionsTrainPollingNeeded();
    if ((activeTypes.subte || directionsSubteNeeded) && due('subte')) {
        tasks.push({ source: 'subte', promise: refreshSubteNow({ force: directionsSubteNeeded && !activeTypes.subte }) });
    }
    if (activeTypes.bike && due('bike')) tasks.push({ source: 'bike', promise: refreshBikeForLoop() });
    if (activeTypes.train && due('train')) {
        tasks.push({ source: 'train', promise: refreshTrainLiveNow() });
    } else if (directionsTrainNeeded && due('train')) {
        tasks.push({ source: 'train', promise: refreshDirectionsTrainArrivals() });
    }
    return { tasks, nearbyDue };
}

// Próximo ciclo: cuando vence la primera fuente activa (sin fuentes activas, el intervalo más largo).
function getNextRefreshDelay() {
    const now = Date.now();
    const sources = [];
    if (isMainBusPollingNeeded() || isNearbyBusPollingNeeded() || isDirectionsBusPollingNeeded()) sources.push('bus');
    if (activeTypes.subte || isDirectionsSubtePollingNeeded()) sources.push('subte');
    if (activeTypes.bike) sources.push('bike');
    if (activeTypes.train || isDirectionsTrainPollingNeeded()) sources.push('train');
    if (globalThis.nearbyState?.active) sources.push('nearby');
    if (sources.length === 0) return Math.max(...Object.values(POLL_INTERVALS));
    const waits = sources.map(source => getSourceInterval(source) - (now - getSourceLastAt(source)));
    return Math.max(1000, Math.min(...waits));
}

function scheduleNextRefresh(delayMs = getNextRefreshDelay()) {
    clearTimeout(refreshTimeout);
    // Sin conexión no se sondea: al volver la red handleConnectivityRestored() pide todo.
    if (document.hidden || !isFeatureEnabled('autoRefresh') || isAppOffline()) return;
    refreshTimeout = setTimeout(() => refreshLoop(), delayMs);
}

function handleVisibilityChange() {
    if (document.hidden) {
        clearTimeout(refreshTimeout);
        return;
    }
    if (swUpdateState.pendingReloadOnVisible) {
        applyAppUpdateReload();
        return;
    }
    checkForAppUpdate();
    if (isRefreshing) return;
    const delayMs = getNextRefreshDelay();
    if (delayMs <= 1000) refreshLoop();
    else scheduleNextRefresh(delayMs);
}

async function refreshLoop(options = {}) {
    if (isRefreshing) return;
    isRefreshing = true;
    clearTimeout(refreshTimeout);
    const force = options.forceSources instanceof Set ? options.forceSources : !!options.force;
    
    const refreshIcon = document.getElementById('refresh-icon');
    const loadingLine = document.getElementById('loading-line');
    
    refreshIcon?.classList.add('animate-spin');
    if (loadingLine) loadingLine.style.width = '30%';

    let hadError = false;
    try {
        const { tasks, nearbyDue } = collectRefreshTasks(force);

        // Render progresivo: lo que llega primero se dibuja sin esperar al resto (p.ej. bus lento).
        let pendingTasks = tasks.length;
        const results = await Promise.allSettled(tasks.map(({ source, promise }) => promise.then(ok => {
            pendingTasks -= 1;
            if (ok && pendingTasks > 0) scheduleRenderMarkers(50);
            reportSourceResult(source, ok === undefined ? null : ok);
            return ok;
        }, error => {
            pendingTasks -= 1;
            reportSourceResult(source, false);
            throw error;
        })));
        // null = la tarea no tenía nada que pedir (ni error ni dato nuevo).
        hadError = results.some(result => result.status !== 'fulfilled' || result.value === false);
        if (results.some(result => result.status === 'fulfilled' && result.value === true)) markDataUpdated();

        if (loadingLine) loadingLine.style.width = '100%';
        renderMarkers();
        if (globalThis.directionsState?.isOpen && typeof refreshDirectionsTimings === 'function') {
            refreshDirectionsTimings();
        }
        if (nearbyDue && globalThis.nearbyState?.active) {
            pollLastAt.nearby = Date.now();
            refreshNearbyTransport({ silent: true }).catch(() => {});
        }

    } catch (err) {
        hadError = true;
        console.error("Error crítico en refreshLoop", err);
    } finally {
        if (hadError) {
            setStatus('ERROR');
        } else if (globalThis.nearbyState?.loading) {
            setStatus('CARGANDO');
        } else {
            setStatus('LIVE');
        }

        isRefreshing = false;
        lastRefreshCompletedAt = Date.now();
        setTimeout(() => { 
            if (isRefreshing) return;
            if (loadingLine) loadingLine.style.width = '0%'; 
            refreshIcon?.classList.remove('animate-spin');
        }, 500);
        
        scheduleNextRefresh();
        if (queuedForcedRefresh) runQueuedForcedRefresh();
    }
}

Object.assign(globalThis, { forceRefresh, forceRefreshSource, runQueuedForcedRefresh, retryDataSource, retryTypeActivation, handleConnectivityRestored, markDataUpdated, updateBusCache, shouldUseBusKv, parseBusKvPayload, fetchBusSnapshot, hasActiveSearch, isMainBusPollingNeeded, isNearbyBusPollingNeeded, isDirectionsRouteTypeOpen, isDirectionsBusPollingNeeded, isDirectionsSubtePollingNeeded, isDirectionsTrainPollingNeeded, refreshDirectionsTrainArrivals, getSourceLastAt, getSourceInterval, isSourceDue, refreshIfBusBecameDue, refreshBusForLoop, refreshBikeForLoop, collectRefreshTasks, getNextRefreshDelay, scheduleNextRefresh, handleVisibilityChange, refreshLoop, busKvState, BUS_KV_RETRY_AFTER_5XX_MS });
export { forceRefresh, forceRefreshSource, runQueuedForcedRefresh, retryDataSource, retryTypeActivation, handleConnectivityRestored, markDataUpdated, updateBusCache, shouldUseBusKv, parseBusKvPayload, fetchBusSnapshot, hasActiveSearch, isMainBusPollingNeeded, isNearbyBusPollingNeeded, isDirectionsRouteTypeOpen, isDirectionsBusPollingNeeded, isDirectionsSubtePollingNeeded, isDirectionsTrainPollingNeeded, refreshDirectionsTrainArrivals, getSourceLastAt, getSourceInterval, isSourceDue, refreshIfBusBecameDue, refreshBusForLoop, refreshBikeForLoop, collectRefreshTasks, getNextRefreshDelay, scheduleNextRefresh, handleVisibilityChange, refreshLoop, busKvState, BUS_KV_RETRY_AFTER_5XX_MS };
