// Orquestador de arranque del mapa, capas y activación/desactivación de tipos de transporte.

function init() {
    const isMobile = window.innerWidth < 768;
    const reduceMotion = prefersReducedMotion();
    map = L.map('map', { 
        zoomControl: false, 
        attributionControl: false,
        tap: false,
        zoomAnimation: !reduceMotion,
        fadeAnimation: !reduceMotion,
        markerZoomAnimation: !reduceMotion,
        inertia: !reduceMotion
    }).setView([-34.6037, -58.3816], isMobile ? 13 : 14);

    // Atribución compacta: el texto largo de Esri se trunca y se expande con hover/foco (tap en mobile).
    const attributionControl = L.control.attribution({
        position: 'bottomright',
        prefix: '<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>'
    }).addTo(map);
    const attributionEl = attributionControl.getContainer();
    attributionEl.classList.add('map-attribution-compact');
    attributionEl.tabIndex = 0;
    attributionEl.setAttribute('aria-label', 'Atribución del mapa');
    // Se agrega después de la atribución: en las esquinas inferiores Leaflet apila los nuevos arriba.
    L.control.zoom({ position: 'bottomright', zoomInTitle: 'Acercar', zoomOutTitle: 'Alejar' }).addTo(map);

    initMapTheme(map);

    layers.bus = L.layerGroup().addTo(map);
    layers.bike = L.layerGroup().addTo(map);
    layers.subteLines = L.layerGroup().addTo(map);
    layers.subteStations = L.layerGroup().addTo(map);
    layers.trainLines = L.layerGroup().addTo(map);
    layers.trainStations = L.layerGroup().addTo(map);
    layers.trainVehicles = L.layerGroup().addTo(map);
    layers.bikeRoutes = L.layerGroup().addTo(map);
    layers.busRoute = L.layerGroup().addTo(map);
    layers.busStops = L.layerGroup().addTo(map);
    layers.nearbyCircle = L.layerGroup().addTo(map);
    layers.nearbyRadius = L.layerGroup().addTo(map);
    layers.nearbyLines = L.layerGroup().addTo(map);
    layers.nearbyStops = L.layerGroup().addTo(map);
    layers.nearbyVehicles = L.layerGroup().addTo(map);
    layers.directionsRoute = L.layerGroup().addTo(map);
    userLayer = L.layerGroup().addTo(map);
    setupMarkerZoomTransitionGuard();

    lucide.createIcons();
    initStatusBanners();
    initFavorites();
    initSearch();
    
    setTypeButtonState('bus', activeTypes.bus);
    initMapLayersControl();
    document.getElementById('search').addEventListener('input', () => {
        scheduleRenderMarkers(250, { force: true });
        refreshIfBusBecameDue();
    });
    map.on('moveend', () => {
        scheduleRenderMarkers(100);
        refreshIfBusBecameDue();
    });
    map.on('popupclose', () => {
        handleMarkerPopupClose();
        if (typeof handleNearbyPopupClose === 'function') handleNearbyPopupClose();
    });
    
    if (isFeatureEnabled('installPrompt')) setupInstallPrompt();
    setStatus('CARGANDO');
    // Un link compartido manda sobre la experiencia guiada inicial: no se recentra ni abre el asistente.
    const sharedView = initUrlState();
    const hasSharedContext = sharedView.hasContext
        || !!(sharedView.parsed?.type || sharedView.parsed?.types?.length || sharedView.parsed?.query);
    forceRefresh();
    if (hasSharedContext) {
        if (isFeatureEnabled('geolocation')) showKnownUserLocationWithoutMoving();
    } else if (isFeatureEnabled('geolocation')) {
        // Inicio limpio estilo Google Maps: mapa 100 % libre, centra en ubicación guardada o GPS sin modales.
        let userMovedMapDuringBoot = false;
        const markBootMapInteracted = () => { userMovedMapDuringBoot = true; };
        map.on('dragstart', markBootMapInteracted);
        map.getContainer?.()?.addEventListener('wheel', markBootMapInteracted, { passive: true, once: true });

        const centerMapForBoot = (lat, lon, zoom, { animate = true } = {}) => {
            if (userMovedMapDuringBoot || !map || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
            if (globalThis.directionsState?.isOpen || globalThis.nearbyState?.active) return;
            const target = typeof getVisibleMapCenter === 'function'
                ? getVisibleMapCenter([lat, lon], zoom)
                : [lat, lon];
            if (animate && typeof moveMapTo === 'function') {
                moveMapTo(map, target, zoom, {
                    animate: true,
                    duration: 0.85,
                    easeLinearity: 0.15,
                    noMoveStart: true
                });
            } else {
                map.setView(target, zoom, { animate: false });
            }
        };

        const restoredKnown = showKnownUserLocationWithoutMoving();
        if (restoredKnown) {
            centerMapForBoot(restoredKnown.lat, restoredKnown.lon, 15, { animate: false });
            if (typeof activateNearbyIfExploring === 'function') activateNearbyIfExploring();
        }

        if (typeof acquireUserLocationOnce === 'function') {
            const locReq = acquireUserLocationOnce({ auto: true });
            locReq?.promise?.then(res => {
                if (res?.ok && Number.isFinite(res.lat) && Number.isFinite(res.lon)) {
                    const known = { lat: res.lat, lon: res.lon, timestamp: Date.now() };
                    globalThis.cache.userLocation = known;
                    if (typeof drawUserMarker === 'function') drawUserMarker(res.lat, res.lon);
                    if (typeof persistUserLocation === 'function') persistUserLocation(known);
                    if (typeof preloadServicesForLocation === 'function') preloadServicesForLocation(known);
                    centerMapForBoot(res.lat, res.lon, 15, { animate: true });
                    if (typeof activateNearbyIfExploring === 'function') activateNearbyIfExploring();
                    return;
                }
                // En escritorio (Wi-Fi/red) el navegador suele devolver > 250 m: si no hay ubicación guardada,
                // centramos la zona aproximada con halo sin guardarla como punto exacto.
                const maxUsable = typeof LOCATION_GPS_MAX_USABLE_ACCURACY_M === 'number'
                    ? LOCATION_GPS_MAX_USABLE_ACCURACY_M
                    : 5000;
                if (!restoredKnown
                    && res?.reason === 'imprecise'
                    && Number.isFinite(res.lat)
                    && Number.isFinite(res.lon)
                    && (res.accuracy == null || res.accuracy <= maxUsable)) {
                    if (typeof drawApproximateUserArea === 'function') {
                        drawApproximateUserArea(res.lat, res.lon, res.accuracy);
                    }
                    const approxZoom = (Number.isFinite(res.accuracy) && res.accuracy <= 1000) ? 14 : 13;
                    centerMapForBoot(res.lat, res.lon, approxZoom, { animate: true });
                }
            }).catch(() => {});
        }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    globalThis.addEventListener('pageshow', (event) => {
        if (event?.persisted) checkForAppUpdate();
    });
    setupServiceWorker();
}

function showKnownUserLocationWithoutMoving() {
    const known = getKnownUserLocation();
    if (!known) return null;
    globalThis.cache.userLocation = known;
    drawUserMarker(known.lat, known.lon);
    return known;
}

function syncMapLayersCountBadge() {
    const badge = document.getElementById('map-layers-count');
    const btn = document.getElementById('map-layers-btn');
    const activeCount = Object.values(activeTypes || {}).filter(Boolean).length;
    if (badge) {
        badge.textContent = String(activeCount);
        badge.hidden = activeCount === 0;
    }
    if (btn) {
        btn.classList.toggle('has-active', activeCount > 0);
    }
}

function toggleMapLayersMenu(forceOpen) {
    const control = document.getElementById('map-layers-control');
    const popover = document.getElementById('map-layers-popover');
    const btn = document.getElementById('map-layers-btn');
    if (!popover || !btn) return;
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : popover.hidden;
    popover.hidden = !nextOpen;
    btn.setAttribute('aria-expanded', String(nextOpen));
    control?.classList.toggle('is-open', nextOpen);
}

function closeMapLayersMenu() {
    toggleMapLayersMenu(false);
}

function initMapLayersControl() {
    syncMapLayersCountBadge();
    if (globalThis._mapLayersControlBound || typeof document?.addEventListener !== 'function') return;
    globalThis._mapLayersControlBound = true;
    document.addEventListener('click', event => {
        const popover = document.getElementById('map-layers-popover');
        if (!popover || popover.hidden) return;
        const control = document.getElementById('map-layers-control');
        if (control && !control.contains(event.target)) {
            closeMapLayersMenu();
        }
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const popover = document.getElementById('map-layers-popover');
        if (popover && !popover.hidden) {
            closeMapLayersMenu();
            document.getElementById('map-layers-btn')?.focus?.();
        }
    });
}

function setTypeButtonState(type, isActive) {
    const btn = document.getElementById(`t-${type}`);
    if (btn) {
        btn.setAttribute('aria-pressed', String(!!isActive));
        if (type === 'bike') {
            btn.classList.toggle('active-eco', isActive);
        } else {
            btn.classList.toggle('active', isActive);
        }
    }
    if (typeof updateLiveSummary === 'function') updateLiveSummary(activeTypes);
    syncMapLayersCountBadge();
}

// isCurrent(): false si un toggle posterior ya reemplazó a esta activación; en ese caso
// no se escriben caches (los refresh* también re-chequean activeTypes tras sus awaits).
async function activateType(type, isCurrent = () => true) {
    const stillWanted = () => isCurrent() && !!activeTypes[type];

    if (type === 'subte') {
        setStatus('CARGANDO');
        const staticLoaded = await loadSubteStaticFromKV();
        if (!stillWanted()) return false;
        pollLastAt.subte = Date.now();
        const realtimeLoaded = await refreshSubteNow();
        return staticLoaded && realtimeLoaded !== false;
    }

    if (type === 'train') {
        setStatus('CARGANDO');
        const staticLoaded = await loadTrainStaticFromKV();
        if (staticLoaded && stillWanted()) {
            pollLastAt.train = Date.now();
            refreshTrainLiveNow()
                .then(updated => { if (updated) scheduleRenderMarkers(50); })
                .catch(() => {});
        }
        return staticLoaded;
    }

    if (type === 'bike') {
        setStatus('CARGANDO');
        pollLastAt.bike = Date.now();
        const [stationsOk, routesOk] = await Promise.all([
            refreshBikeNow(),
            refreshBikeRoutesNow()
        ]);
        return stationsOk !== false && routesOk !== false;
    }

    if (type === 'bus') {
        if (!isMainBusPollingNeeded()) return true;
        setStatus('CARGANDO');
        pollLastAt.bus = Date.now();
        const snapshot = await fetchBusSnapshot();
        if (!stillWanted()) return false;
        updateBusCache(snapshot);
        return !!snapshot;
    }

    return true;
}

function deactivateType(type) {
    clearSourceError(type);
    if (type === 'bus') {
        globalThis.cache.bus = [];
        globalThis.cache.busFetchedAt = 0;
        busAnimClear();
        clearBusRouteLayers();
        return;
    }

    if (type === 'subte') {
        globalThis.cache.subteForecast = [];
        globalThis.cache.subteForecastByBaseStop = {};
        globalThis.cache.subteForecastByName = {};
        globalThis.cache.subteTimestamp = null;
        globalThis.cache.subteFetchedAt = 0;
        return;
    }

    if (type === 'bike') {
        globalThis.cache.bike = [];
        layers.bikeRoutes?.clearLayers();
        return;
    }

    if (type === 'train') {
        layers.trainLines?.clearLayers();
        layers.trainStations?.clearLayers();
        layers.trainVehicles?.clearLayers();
        return;
    }
}



const typeToggleSeq = { bus: 0, subte: 0, train: 0, bike: 0 };
const pendingTypeActivations = new Set();

async function toggleType(type) {
    if (!Object.hasOwn(activeTypes, type) || !isTransportTypeEnabled(type)) return;

    const toggleSeq = ++typeToggleSeq[type];
    const isCurrentToggle = () => toggleSeq === typeToggleSeq[type];

    const nearbyPanel = document.getElementById('nearby-panel');
    const isNearbyOpen = nearbyPanel?.classList?.contains('is-open');
    if (isNearbyOpen && typeof closeNearbyPanel === 'function') {
        closeNearbyPanel({ restoreFilters: false });
    }

    const shouldBeActive = !activeTypes[type];
    activeTypes[type] = shouldBeActive;
    setTypeButtonState(type, shouldBeActive);

    let onDemandHadError = false;
    if (shouldBeActive) {
        pendingTypeActivations.add(type);
        renderMarkers({ force: true });
        let activated = false;
        try {
            activated = await activateType(type, isCurrentToggle);
        } catch {
            activated = false;
        } finally {
            if (isCurrentToggle()) pendingTypeActivations.delete(type);
        }
        if (!isCurrentToggle() || !activeTypes[type]) {
            pendingTypeActivations.delete(type);
            setStatus(pendingTypeActivations.size ? 'CARGANDO' : 'LIVE');
            return;
        }
        onDemandHadError = !activated;
        reportSourceResult(type, activated);
        if (activated) markDataUpdated();
    } else {
        pendingTypeActivations.delete(type);
        deactivateType(type);
    }

    renderMarkers({ force: true });
    setStatus(pendingTypeActivations.size ? 'CARGANDO' : onDemandHadError ? 'ERROR' : 'LIVE');
    // El próximo ciclo depende de qué capas quedaron activas.
    if (!isRefreshing) scheduleNextRefresh();
}

Object.assign(globalThis, { init, showKnownUserLocationWithoutMoving, syncMapLayersCountBadge, toggleMapLayersMenu, closeMapLayersMenu, initMapLayersControl, setTypeButtonState, activateType, deactivateType, toggleType, typeToggleSeq, pendingTypeActivations });
export { init, showKnownUserLocationWithoutMoving, syncMapLayersCountBadge, toggleMapLayersMenu, closeMapLayersMenu, initMapLayersControl, setTypeButtonState, activateType, deactivateType, toggleType, typeToggleSeq, pendingTypeActivations };
