// Coordinador de capas de marcadores (colectivos, subte, trenes y Ecobici).
// Render incremental: un Map<clave, layer> por capa; se reutilizan instancias entre renders.
const markerStores = {
    bus: new Map(),
    busClusters: new Map(),
    bike: new Map(),
    subteLines: new Map(),
    subteStations: new Map(),
    trainLines: new Map(),
    trainStations: new Map(),
    trainVehicles: new Map()
};

const bikeRoutesRenderState = { source: null, layer: null };

const markerRenderState = {
    debounceTimer: null,
    debounceForce: false,
    pending: false,
    busHiddenByZoom: false
};

function isLayerOverlayOpen(layer) {
    return !!(layer?.isPopupOpen?.() || isLayerTooltipOpen(layer));
}

// options.animate: posición animada por bus-animation.js (solo la capa principal de colectivos).
// Un marker que vuelve al mapa (estaba dentro de una burbuja) se ubica directo, sin animar desde la
// posición vieja.
function upsertKeyedMarker(layerGroup, store, key, lat, lon, label, color, type, data, options = {}) {
    let marker = store.get(key);
    if (marker) {
        const animate = !!options.animate && layerGroup.hasLayer(marker);
        updateMarker(marker, lat, lon, label, color, data, { ...options, animate });
    } else {
        marker = createMarker(lat, lon, label, color, type, data);
        store.set(key, marker);
        if (options.animate) busAnimPlaceNewMarker(marker, key, lat, lon);
    }
    if (!layerGroup.hasLayer(marker)) layerGroup.addLayer(marker);
    return marker;
}

// El layer con popup/tooltip abierto nunca se quita mientras siga abierto: se poda al cerrarse.
function pruneKeyedLayers(layerGroup, store, seenKeys) {
    store.forEach((layer, key) => {
        if (seenKeys.has(key)) return;
        if (layerGroup?.hasLayer(layer) && isLayerOverlayOpen(layer)) {
            markerRenderState.pending = true;
            return;
        }
        layerGroup?.removeLayer(layer);
        store.delete(key);
    });
}

function upsertKeyedPolyline(layerGroup, store, key, coords, style) {
    const signature = `${style.color}|${coords.length}|${coords[0]}|${coords.at(-1)}`;
    let polyline = store.get(key);
    if (polyline && polyline._transitSignature !== signature) {
        layerGroup.removeLayer(polyline);
        polyline = null;
    }
    if (!polyline) {
        polyline = L.polyline(coords, style);
        polyline._transitSignature = signature;
        store.set(key, polyline);
    }
    if (!layerGroup.hasLayer(polyline)) layerGroup.addLayer(polyline);
}

function matchesBusLineFilter(vehicle, filterToken) {
    return matchesLineToken(normalizeLineToken(getVehicleRouteShortNameForSearch(vehicle)), filterToken);
}

// Sin búsqueda, debajo de POLLING.busMinZoom no se dibujan colectivos (y bootstrap no los pide).
function getBusMinZoom() {
    const value = Number(globalThis.APP_CONFIG?.POLLING?.busMinZoom);
    return Number.isFinite(value) ? value : 0;
}

function isBusZoomTooLow(filter) {
    return !filter && !!map && map.getZoom() < getBusMinZoom();
}


function getDirectionsBusBearing(vehicle) {
    if (typeof globalThis.getBusVehicleBearing === 'function') {
        return globalThis.getBusVehicleBearing(vehicle);
    }
    const raw = Number(vehicle?.bearing ?? vehicle?.vehicle?.position?.bearing ?? vehicle?._derivedBearing);
    return Number.isFinite(raw) ? ((raw % 360) + 360) % 360 : null;
}

function matchesDirectionsBusCorridor(vehicle, contexts, vBearing, requireBearingConfirm = false) {
    if (!Array.isArray(contexts) || contexts.length === 0) return !requireBearingConfirm;

    if (typeof globalThis.isBusHeadsignOpposite === 'function' && vehicle?.trip_headsign) {
        const anyCompatibleHeadsign = contexts.some(ctx => !globalThis.isBusHeadsignOpposite(vehicle.trip_headsign, ctx.headsign));
        if (!anyCompatibleHeadsign) return false;
    }

    const withCorridor = contexts.filter(ctx => Array.isArray(ctx?.corridorCoords) && ctx.corridorCoords.length >= 2);
    if (withCorridor.length === 0) return !requireBearingConfirm;

    const coords = typeof getVehicleCoordinates === 'function' ? getVehicleCoordinates(vehicle) : null;
    if (!coords) return !requireBearingConfirm;
    if (typeof projectPointOntoPolyline !== 'function' || typeof angleDiffDeg !== 'function') {
        return !requireBearingConfirm;
    }

    if (requireBearingConfirm) {
        if (vBearing === null) return false;
        return withCorridor.some(ctx => {
            const proj = projectPointOntoPolyline(ctx.corridorCoords, coords.lat, coords.lon);
            return !!proj && proj.offsetMeters <= 300 && proj.segmentBearing !== null && angleDiffDeg(vBearing, proj.segmentBearing) <= 90;
        });
    }

    return withCorridor.some(ctx => {
        const proj = projectPointOntoPolyline(ctx.corridorCoords, coords.lat, coords.lon);
        if (!proj) return false;
        const maxOffset = ctx.directionId === null ? 400 : 350;
        if (proj.offsetMeters > maxOffset) return false;
        if (vBearing !== null && proj.segmentBearing !== null && angleDiffDeg(vBearing, proj.segmentBearing) > 90) {
            return false;
        }
        return true;
    });
}

function matchesDirectionsActiveBus(vehicle, activeTransit, { requireExactBranch = false } = {}) {
    if (!activeTransit?.busLines?.size) return false;

    const line = getBusDisplayLine(vehicle);
    const lineParts = typeof parseBusLineParts === 'function'
        ? parseBusLineParts(line)
        : { base: line.replace(/[^0-9]/g, '') || line, branch: line.replace(/^[0-9]+/, '').trim().toUpperCase() };
    const lineBase = lineParts.base || line;
    const routeShort = getVehicleRouteShortNameForSearch(vehicle);
    const routeParts = typeof parseBusLineParts === 'function'
        ? parseBusLineParts(routeShort)
        : { base: routeShort.replace(/[^0-9]/g, '') || routeShort, branch: routeShort.replace(/^[0-9]+/, '').trim().toUpperCase() };
    const routeBase = routeParts.base || routeShort;
    const candidateKeys = [line, lineBase, routeShort, routeBase].filter(Boolean);
    const matchedKeys = candidateKeys.filter(key => activeTransit.busLines.has(key));
    if (matchedKeys.length === 0) return false;

    const isStrictLine = activeTransit.strictBranchLines instanceof Set
        && (activeTransit.strictBranchLines.has(lineBase) || activeTransit.strictBranchLines.has(routeBase));
    const isExactOnlyLine = activeTransit.exactBranchOnlyLines instanceof Set
        && (activeTransit.exactBranchOnlyLines.has(lineBase) || activeTransit.exactBranchOnlyLines.has(routeBase));
    if ((requireExactBranch || isStrictLine || isExactOnlyLine) && activeTransit.busLineBranches instanceof Map && activeTransit.busLineBranches.size > 0) {
        const allowedBranches = activeTransit.busLineBranches.get(lineBase) || activeTransit.busLineBranches.get(routeBase);
        if (allowedBranches && allowedBranches.size > 0) {
            const vBranch = lineParts.branch || routeParts.branch || '';
            if (isExactOnlyLine) {
                if (!vBranch || !allowedBranches.has(vBranch)) return false;
            } else if (vBranch && !allowedBranches.has(vBranch)) {
                return false;
            }
        }
    }

    // Las 2 unidades próximas ya fueron validadas en dirección, ramal y aproximación por timing.js.
    if (activeTransit.trackedBusKeys instanceof Set && activeTransit.trackedBusKeys.size > 0) {
        const vKey = typeof getVehicleUniqueKey === 'function'
            ? getVehicleUniqueKey(vehicle)
            : String(vehicle?.id || vehicle?.vehicle?.id || '');
        if (vKey && activeTransit.trackedBusKeys.has(vKey)) return true;
    }

    const rawDir = vehicle?.direction;
    const hasVehicleDir = rawDir !== null && rawDir !== undefined && rawDir !== '' && Number.isFinite(Number(rawDir));
    const vehicleDirNum = hasVehicleDir ? Number(rawDir) : null;
    const vBearing = getDirectionsBusBearing(vehicle);
    const allContexts = Array.isArray(activeTransit.busLegContexts) ? activeTransit.busLegContexts : [];
    const matchingContexts = allContexts.filter(ctx =>
        (ctx.base === lineBase || ctx.base === routeBase)
        && (!hasVehicleDir || ctx.directionId === null || ctx.directionId === vehicleDirNum)
    );

    const dirMap = activeTransit.busLineDirections;
    const withoutDir = activeTransit.busLinesWithoutDirection;
    if (dirMap instanceof Map && dirMap.size > 0) {
        const hasUnrestrictedMatch = withoutDir instanceof Set && matchedKeys.some(key => withoutDir.has(key));
        if (!hasUnrestrictedMatch) {
            const allowedDirs = new Set();
            for (const key of matchedKeys) {
                const dirs = dirMap.get(key);
                if (dirs) dirs.forEach(d => allowedDirs.add(d));
            }
            if (allowedDirs.size > 0) {
                if (hasVehicleDir) {
                    if (!allowedDirs.has(vehicleDirNum)) return false;
                } else {
                    // Sin direction en el feed: solo permitir si el rumbo confirma el sentido del corredor.
                    return matchesDirectionsBusCorridor(vehicle, matchingContexts, vBearing, true);
                }
            }
        }
    }

    if (matchingContexts.length > 0 && !matchesDirectionsBusCorridor(vehicle, matchingContexts, vBearing, false)) {
        return false;
    }

    return true;
}

function renderBusLayer(filter, bounds) {
    const store = markerStores.bus;
    const seenKeys = new Set();
    const seenClusterKeys = new Set();
    let visibleCount = 0;
    markerRenderState.busHiddenByZoom = false;

    const hasDirectionsTransit = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit);
    const shouldRenderBuses = (activeTypes.bus && isTransportTypeEnabled('bus')) ||
        (hasDirectionsTransit && globalThis._directionsActiveTransit.busLines?.size > 0);

    if (shouldRenderBuses && isBusZoomTooLow(filter) && !hasDirectionsTransit) {
        markerRenderState.busHiddenByZoom = true;
        if (typeof setMapStatusOffscreenBuses === 'function') setMapStatusOffscreenBuses(null);
    } else if (shouldRenderBuses) {
        const filterToken = filter ? normalizeLineToken(filter) : '';
        const vehicles = Array.isArray(globalThis.cache.bus) ? globalThis.cache.bus : [];
        const items = [];
        const activeTransit = hasDirectionsTransit ? globalThis._directionsActiveTransit : null;
        // Si la ruta pide un ramal específico (ej. 60A) y hay unidades de ese ramal en vivo, mostrar solo ese ramal.
        const preferExactBranch = !!(activeTransit?.busLineBranches?.size > 0)
            && vehicles.some(v => matchesDirectionsActiveBus(v, activeTransit, { requireExactBranch: true }));

        let inViewCount = 0;
        const filteredCoords = [];
        for (let index = 0; index < vehicles.length; index++) {
            const vehicle = vehicles[index];

            if (hasDirectionsTransit) {
                if (!matchesDirectionsActiveBus(vehicle, activeTransit, { requireExactBranch: preferExactBranch })) continue;
            } else if (filter && (!filterToken || !matchesBusLineFilter(vehicle, filterToken))) {
                continue;
            }

            const coords = getVehicleCoordinates(vehicle);
            if (!coords) continue;
            const insideBounds = !bounds || bounds.contains([coords.lat, coords.lon]);
            if (!filter && !hasDirectionsTransit && !insideBounds) continue;
            if (insideBounds) inViewCount += 1;
            if (filter && !hasDirectionsTransit) filteredCoords.push([coords.lat, coords.lon]);

            const key = getVehicleUniqueKey(vehicle) || `idx:${index}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            items.push({ key, vehicle, lat: coords.lat, lon: coords.lon });
        }

        visibleCount = filter && !hasDirectionsTransit ? inViewCount : items.length;
        if (typeof setMapStatusOffscreenBuses === 'function') {
            if (filter && !hasDirectionsTransit && items.length > 0 && inViewCount === 0) {
                setMapStatusOffscreenBuses({
                    total: items.length,
                    inView: inViewCount,
                    query: String(filter).trim(),
                    coords: filteredCoords
                });
            } else {
                setMapStatusOffscreenBuses(null);
            }
        }
        const grid = hasDirectionsTransit ? null : getBusClusterGrid(filter, map.getZoom(), items.length);
        const individual = grid ? clusterBusItems(items, grid, seenClusterKeys) : items;
        for (const item of individual) {
            const line = getBusDisplayLine(item.vehicle);
            upsertKeyedMarker(layers.bus, store, item.key, item.lat, item.lon, line, getColor('bus', line), 'bus', item.vehicle, { animate: true });
        }
    }

    pruneKeyedLayers(layers.bus, store, seenKeys);
    pruneKeyedLayers(layers.busClusters, markerStores.busClusters, seenClusterKeys);
    return visibleCount;
}

function renderBikeRoutesLayer() {
    const featureEnabled = isTransportTypeEnabled('bike') && isFeatureEnabled('bikeRoutes');
    const directionsHasBike = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit?.hasBike);
    const bikeRoutes = (featureEnabled && (activeTypes.bike || directionsHasBike)) ? globalThis.cache.bikeRoutes : null;
    const state = bikeRoutesRenderState;

    if (!bikeRoutes?.features?.length) {
        layers.bikeRoutes.clearLayers();
        state.source = null;
        state.layer = null;
        state.mode = null;
        return;
    }

    const mode = directionsHasBike && !activeTypes.bike ? 'directions' : 'main';
    // El GeoJSON es estático: solo se reconstruye si cambia la fuente, el modo visual o se limpió la capa.
    if (state.source === bikeRoutes && state.mode === mode && state.layer && layers.bikeRoutes.hasLayer(state.layer)) return;

    layers.bikeRoutes.clearLayers();
    state.source = bikeRoutes;
    state.mode = mode;
    state.layer = L.geoJSON(bikeRoutes, {
        style: () => ({
            color: '#22c55e',
            weight: mode === 'directions' ? 2.5 : 2.5,
            opacity: mode === 'directions' ? 0.35 : 0.6,
            lineCap: 'round',
            lineJoin: 'round'
        })
    }).addTo(layers.bikeRoutes);
}

function renderBikeLayer(filter, bounds) {
    const store = markerStores.bike;
    const seenKeys = new Set();
    let visibleCount = 0;
    const stationsEnabled = isTransportTypeEnabled('bike') && isFeatureEnabled('bikeStations');

    const hasDirectionsTransit = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit);
    const activeTransit = globalThis._directionsActiveTransit;
    // Si cómo llegar está activo y no es ruta en bici, no mostrar las cientos de estaciones de ecobici
    if (hasDirectionsTransit && !globalThis._directionsActiveTransit.hasBike) {
        pruneKeyedLayers(layers.bike, store, seenKeys);
        return 0;
    }

    if (stationsEnabled && (activeTypes.bike || (hasDirectionsTransit && globalThis._directionsActiveTransit.hasBike))) {
        globalThis.cache.bike.forEach(s => {
            if (filter && !normalizeText(s.name).includes(filter)) return;
            const lat = Number.parseFloat(s.lat);
            const lon = Number.parseFloat(s.lon);
            if (Number.isNaN(lat) || Number.isNaN(lon) || !bounds.contains([lat, lon])) return;
            if (hasDirectionsTransit && !isBikeStationRelevantToDirections(s, lat, lon, activeTransit)) return;

            const key = (s.station_id ?? `${lat},${lon}`).toString();
            if (seenKeys.has(key)) return;
            seenKeys.add(key);

            const bikesCount = s.num_bikes_available;
            const markerColor = bikesCount === 0 ? '#ef4444' : '#10b981';
            const labelText = bikesCount === 0 ? 'Sin 🚲' : `🚲 ${bikesCount}`;

            upsertKeyedMarker(layers.bike, store, key, lat, lon, labelText, markerColor, 'bike', s);
            visibleCount++;
        });
    }

    pruneKeyedLayers(layers.bike, store, seenKeys);
    return visibleCount;
}

function isBikeStationRelevantToDirections(station, lat, lon, activeTransit) {
    const stationId = String(station.station_id ?? station.id ?? '');
    if (stationId && activeTransit.bikeStationIds?.has(stationId)) return true;

    const endpointRadiusMeters = 500;
    const origin = globalThis.directionsState?.origin;
    const destination = globalThis.directionsState?.destination;
    if (origin && haversineMeters(lat, lon, origin.lat, origin.lon) <= endpointRadiusMeters) return true;
    if (destination && haversineMeters(lat, lon, destination.lat, destination.lon) <= endpointRadiusMeters) return true;

    const routeRadiusMeters = 300;
    return (activeTransit.bikeRouteCoords || []).some(coords => {
        for (let index = 1; index < coords.length; index += 1) {
            if (distanceToBikeRouteSegmentMeters(lat, lon, coords[index - 1], coords[index]) <= routeRadiusMeters) {
                return true;
            }
        }
        return false;
    });
}

function distanceToBikeRouteSegmentMeters(lat, lon, start, end) {
    if (!Array.isArray(start) || !Array.isArray(end) || start.length < 2 || end.length < 2) return Infinity;
    const longitudeScale = 111320 * Math.cos(lat * Math.PI / 180);
    const latitudeScale = 110540;
    const startX = (start[1] - lon) * longitudeScale;
    const startY = (start[0] - lat) * latitudeScale;
    const deltaX = (end[1] - start[1]) * longitudeScale;
    const deltaY = (end[0] - start[0]) * latitudeScale;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;
    const fraction = lengthSquared > 0
        ? Math.max(0, Math.min(1, -(startX * deltaX + startY * deltaY) / lengthSquared))
        : 0;
    return Math.hypot(startX + fraction * deltaX, startY + fraction * deltaY);
}

function renderSubteLayer(filter, bounds) {
    const stationStore = markerStores.subteStations;
    const lineStore = markerStores.subteLines;
    const seenStationKeys = new Set();
    const seenLineKeys = new Set();
    let visibleCount = 0;

    if (globalThis._directionsActiveTransit?.hideSubteLayers) {
        pruneKeyedLayers(layers.subteLines, lineStore, seenLineKeys);
        pruneKeyedLayers(layers.subteStations, stationStore, seenStationKeys);
        return 0;
    }

    const hasDirectionsTransit = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit);
    const shouldRenderSubte = (isTransportTypeEnabled('subte') && activeTypes.subte) ||
        (hasDirectionsTransit && globalThis._directionsActiveTransit.subteLines?.size > 0);

    if (shouldRenderSubte) {
        const subteLines = globalThis.cache.subteStatic?.lines || {};
        const subteStations = globalThis.cache.subteStatic?.stations || {};
        const filterToken = filter ? normalizeLineToken(filter) : '';

        Object.entries(subteLines).forEach(([routeId, line]) => {
            if (hasDirectionsTransit) {
                const lineShort = line.short || routeId.replace('Linea', '');
                const matches = globalThis._directionsActiveTransit.subteLines.has(lineShort) ||
                                globalThis._directionsActiveTransit.subteLines.has(routeId);
                if (!matches) return;
            }

            const routeFilterMatch = !filter || (!!filterToken && (
                matchesLineToken(normalizeLineToken(routeId), filterToken)
                || matchesLineToken(normalizeLineToken(line.short), filterToken)
            ));

            const stationItems = line.stations
                .map(stopId => {
                    const station = subteStations[stopId];
                    if (!station) return null;
                    return { id: stopId, ...station, lineShort: line.short, routeId };
                })
                .filter(Boolean);

            const hasStationMatch = stationItems.some(s => normalizeText(s.name).includes(filter));
            if (!routeFilterMatch && !hasStationMatch) return;

            const polyCoords = stationItems.map(s => [s.lat, s.lon]);
            if (polyCoords.length >= 2) {
                seenLineKeys.add(routeId);
                upsertKeyedPolyline(layers.subteLines, lineStore, routeId, polyCoords, {
                    color: line.color,
                    weight: 5,
                    opacity: 0.8,
                    lineCap: 'round',
                    lineJoin: 'round'
                });
            }

            stationItems.forEach(station => {
                if (!bounds.contains([station.lat, station.lon])) return;
                const key = `${routeId}:${station.id}`;
                if (seenStationKeys.has(key)) return;
                seenStationKeys.add(key);

                upsertKeyedMarker(layers.subteStations, stationStore, key, station.lat, station.lon, station.name, line.color, 'subte', station);
                visibleCount++;
            });
        });
    }

    pruneKeyedLayers(layers.subteLines, lineStore, seenLineKeys);
    pruneKeyedLayers(layers.subteStations, stationStore, seenStationKeys);
    return visibleCount;
}


function renderTrainLayer(filter, bounds) {
    const stationStore = markerStores.trainStations;
    const lineStore = markerStores.trainLines;
    const seenStationKeys = new Set();
    const seenLineKeys = new Set();
    const seenVehicleKeys = new Set();
    let visibleCount = 0;

    const hasDirectionsTransit = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit);
    const activeTransit = hasDirectionsTransit ? globalThis._directionsActiveTransit : null;

    if (activeTransit?.hideTrainLayers) {
        pruneKeyedLayers(layers.trainLines, lineStore, seenLineKeys);
        pruneKeyedLayers(layers.trainStations, stationStore, seenStationKeys);
        const trainStatic = globalThis.cache.trainStatic || {};
        const trainLines = trainStatic?.lines || {};
        const trainStations = trainStatic?.stations || {};
        if (activeTransit.trainLines?.size > 0 && Object.keys(trainLines).length > 0) {
            visibleCount += renderTrainVehicles(trainLines, trainStations, bounds, seenVehicleKeys, activeTransit.trainLines);
        }
        pruneKeyedLayers(layers.trainVehicles, markerStores.trainVehicles, seenVehicleKeys);
        if (seenVehicleKeys.size === 0) stopLiveTrainTicker();
        return visibleCount;
    }

    const shouldRenderTrain = (isTransportTypeEnabled('train') && activeTypes.train) ||
        (hasDirectionsTransit && activeTransit.trainLines?.size > 0);

    if (shouldRenderTrain) {
        const trainStatic = globalThis.cache.trainStatic || {};
        const trainLines = trainStatic?.lines || {};
        const trainStations = trainStatic?.stations || {};
        const filterToken = filter ? normalizeLineToken(filter) : '';

        Object.entries(trainLines).forEach(([lineId, line]) => {
            if (hasDirectionsTransit) {
                const lineName = line.name || '';
                const lineShort = line.short || '';
                const matches = globalThis._directionsActiveTransit.trainLines.has(lineId) ||
                                globalThis._directionsActiveTransit.trainLines.has(lineName) ||
                                globalThis._directionsActiveTransit.trainLines.has(lineShort) ||
                                [...globalThis._directionsActiveTransit.trainLines].some(tl =>
                                    lineName.toLowerCase().includes(tl.toLowerCase()) ||
                                    lineId.toLowerCase().includes(tl.toLowerCase())
                                );
                if (!matches) return;
            }

            const routeFilterMatch = !filter
                || (!!filterToken && (
                    matchesLineToken(normalizeLineToken(lineId), filterToken)
                    || matchesLineToken(normalizeLineToken(line.short || ''), filterToken)
                ))
                || normalizeText(line.name || '').includes(filter);

            const stationItems = (line.stations || [])
                .map(stopId => {
                    const station = trainStations[stopId];
                    if (!station) return null;
                    return {
                        ...station,
                        id: station.id || stopId,
                        lineId,
                        lineShort: station.lineShort || line.short,
                        lineName: station.lineName || line.name,
                        color: line.color || '#0ea5e9'
                    };
                })
                .filter(Boolean);

            const hasStationMatch = stationItems.some(s => normalizeText(s.name).includes(filter));
            if (!routeFilterMatch && !hasStationMatch) return;

            const polyCoords = stationItems.map(s => [s.lat, s.lon]);
            if (polyCoords.length >= 2) {
                seenLineKeys.add(lineId);
                upsertKeyedPolyline(layers.trainLines, lineStore, lineId, polyCoords, {
                    color: line.color || '#0ea5e9',
                    weight: 4,
                    opacity: 0.85,
                    lineCap: 'round',
                    lineJoin: 'round'
                });
            }

            stationItems.forEach(station => {
                if (!bounds.contains([station.lat, station.lon])) return;
                const key = `${lineId}:${station.id}`;
                if (seenStationKeys.has(key)) return;
                seenStationKeys.add(key);

                upsertKeyedMarker(layers.trainStations, stationStore, key, station.lat, station.lon, station.name, station.color || '#0ea5e9', 'train', station);
                visibleCount++;
            });
        });

        if (!hasDirectionsTransit) {
            visibleCount += renderTrainVehicles(trainLines, trainStations, bounds, seenVehicleKeys);
        }
    }

    pruneKeyedLayers(layers.trainLines, lineStore, seenLineKeys);
    pruneKeyedLayers(layers.trainStations, stationStore, seenStationKeys);
    pruneKeyedLayers(layers.trainVehicles, markerStores.trainVehicles, seenVehicleKeys);
    if (seenVehicleKeys.size === 0) stopLiveTrainTicker();
    return visibleCount;
}

function scheduleRenderMarkers(delayMs = 100, options = {}) {
    markerRenderState.debounceForce = markerRenderState.debounceForce || !!options.force;
    clearTimeout(markerRenderState.debounceTimer);
    markerRenderState.debounceTimer = setTimeout(() => {
        const force = markerRenderState.debounceForce;
        markerRenderState.debounceTimer = null;
        markerRenderState.debounceForce = false;
        renderMarkers({ force });
    }, delayMs);
}

// Tras cerrar un popup se poda el marker que quedó vivo solo por estar abierto.
function handleMarkerPopupClose() {
    if (markerRenderState.pending) scheduleRenderMarkers(100);
}

// Evita que la transición CSS de los iconos (p.ej. .nearby-live-bus-icon) los arrastre durante el zoom.
function setupMarkerZoomTransitionGuard() {
    if (!map || map._transitZoomGuardReady) return;
    map._transitZoomGuardReady = true;

    const container = map.getContainer();
    const transitionedIconSelector = '.leaflet-marker-icon.nearby-live-bus-icon';
    let releaseFrame = 0;

    map.on('zoomstart', () => {
        cancelAnimationFrame(releaseFrame);
        container.classList.add('map-zooming');
        container.querySelectorAll(transitionedIconSelector).forEach(el => { el.style.transition = 'none'; });
    });

    map.on('zoomend', () => {
        cancelAnimationFrame(releaseFrame);
        // Doble rAF: la nueva posición ya quedó aplicada antes de devolver la transición.
        releaseFrame = requestAnimationFrame(() => {
            releaseFrame = requestAnimationFrame(() => {
                container.classList.remove('map-zooming');
                container.querySelectorAll(transitionedIconSelector).forEach(el => { el.style.transition = ''; });
            });
        });
    });
}

function renderMarkers(options = {}) {
    if (!map || !globalThis.cache) return;
    markerRenderState.pending = false;

    const searchValue = document.getElementById('search').value || '';
    const filter = typeof parseSearchQuery === 'function' ? parseSearchQuery(searchValue).text : normalizeText(searchValue);
    const bounds = map.getBounds().pad(0.1);

    renderBikeRoutesLayer();

    const visibleCount =
        renderBusLayer(filter, bounds)
        + renderBikeLayer(filter, bounds)
        + renderSubteLayer(filter, bounds)
        + renderTrainLayer(filter, bounds);

    // El filtro de marcadores sigue al texto en vivo (local); el recorrido (red) solo a la búsqueda
    // confirmada (Enter, sugerencia o link).
    const committedQuery = getCommittedSearchQuery();
    const committedFilter = typeof parseSearchQuery === 'function' ? parseSearchQuery(committedQuery).text : committedQuery;
    updateBusRouteOverlay(committedFilter).catch(() => {});

    const mapContainer = document.getElementById('map');
    if (visibleCount > 1500) {
        mapContainer.classList.add('hide-labels');
    } else {
        mapContainer.classList.remove('hide-labels');
    }

    setMapStatusCount(visibleCount, markerRenderState.busHiddenByZoom);
    scheduleFavoritesRender();
}

Object.assign(globalThis, { isLayerOverlayOpen, upsertKeyedMarker, pruneKeyedLayers, upsertKeyedPolyline, matchesBusLineFilter, getBusMinZoom, isBusZoomTooLow, getDirectionsBusBearing, matchesDirectionsBusCorridor, matchesDirectionsActiveBus, renderBusLayer, renderBikeRoutesLayer, renderBikeLayer, isBikeStationRelevantToDirections, distanceToBikeRouteSegmentMeters, renderSubteLayer, renderTrainLayer, scheduleRenderMarkers, handleMarkerPopupClose, setupMarkerZoomTransitionGuard, renderMarkers, markerStores, bikeRoutesRenderState, markerRenderState });
export { isLayerOverlayOpen, upsertKeyedMarker, pruneKeyedLayers, upsertKeyedPolyline, matchesBusLineFilter, getBusMinZoom, isBusZoomTooLow, getDirectionsBusBearing, matchesDirectionsBusCorridor, matchesDirectionsActiveBus, renderBusLayer, renderBikeRoutesLayer, renderBikeLayer, isBikeStationRelevantToDirections, distanceToBikeRouteSegmentMeters, renderSubteLayer, renderTrainLayer, scheduleRenderMarkers, handleMarkerPopupClose, setupMarkerZoomTransitionGuard, renderMarkers, markerStores, bikeRoutesRenderState, markerRenderState };
