// Capa Leaflet de Cercano a vos (círculo de radio, paradas, bicisendas y vehículos en vivo).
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

Object.assign(globalThis, { clearNearbyMapOverlay, deactivateMainTransportFilters, restoreMainTransportFilters, isNearbyLayerOverlayOpen, pruneNearbyKeyedLayers, updateNearbyLiveBusMarkers, renderNearbyBikeRoutes, getNearbyLinesLayer, upsertNearbyTransitPolyline, renderNearbyTransitLines, renderNearbyMapOverlay, handleNearbyPopupClose, upsertNearbyStationMarker, upsertNearbyApproachRing, buildNearbyBusStopTooltip, buildNearbyBusStopPopup, buildNearbyBusStopIcon, openBusLineFromStopChip, upsertNearbyBusStopMarker, isTouchPrimaryDevice, syncNearbyAutoTooltip, renderNearbyStopsLayer, getNearbyCircleLayer, renderNearbyRadiusCircle, storeNearbyResults, focusMapOnNearbyArea });
export { clearNearbyMapOverlay, deactivateMainTransportFilters, restoreMainTransportFilters, isNearbyLayerOverlayOpen, pruneNearbyKeyedLayers, updateNearbyLiveBusMarkers, renderNearbyBikeRoutes, getNearbyLinesLayer, upsertNearbyTransitPolyline, renderNearbyTransitLines, renderNearbyMapOverlay, handleNearbyPopupClose, upsertNearbyStationMarker, upsertNearbyApproachRing, buildNearbyBusStopTooltip, buildNearbyBusStopPopup, buildNearbyBusStopIcon, openBusLineFromStopChip, upsertNearbyBusStopMarker, isTouchPrimaryDevice, syncNearbyAutoTooltip, renderNearbyStopsLayer, getNearbyCircleLayer, renderNearbyRadiusCircle, storeNearbyResults, focusMapOnNearbyArea };
