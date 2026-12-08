// Overlay de recorridos y paradas de colectivos en Leaflet + resolución de vehículo seleccionado.
import { parseLatLon } from '../shared/geo.js';
import { normalizeText, normalizeLineToken, matchesLineToken, escapeHtml } from '../shared/utils.js';
import {
    getBusRouteConfig,
    isBusRouteRecentlyMissed,
    markBusRouteMiss,
    clearBusRouteMiss,
    fetchRouteInfo,
    fetchLineSearchInfo,
    getShapePointsFromRecorrido,
    hasValidRouteShape,
    hasRenderableRouteShape,
    fetchRouteInfoFromLineSearch
} from './markers/bus-routes-data.js';

function clearBusRouteLayers() {
    layers.busRoute?.clearLayers();
    layers.busStops?.clearLayers();
    globalThis.markerState.currentBusRouteKey = '';
    globalThis.markerState.currentLineOverlayQuery = '';
}

// El recorrido abierto al tocar un colectivo se oculta al cerrar su popup. Si hay una búsqueda de
// línea en curso el overlay lo maneja la búsqueda (queda hasta que se borre el texto).
function handleBusPopupClosed(vehicle) {
    const state = globalThis.markerState;
    const key = getVehicleUniqueKey(vehicle);
    if (key && state.openBusPopupKey === key) state.openBusPopupKey = '';
    if (!key || state.selectedBusVehicleKey !== key) return;
    if (normalizeText(getCommittedSearchQuery())) return;

    state.selectedBusVehicleKey = '';
    state.busRouteRequestToken += 1;
    clearBusRouteLayers();
}

function getVehicleRouteId(vehicle) {
    return (
        vehicle?.route_id ||
        vehicle?.vehicle?.trip?.route_id ||
        ''
    ).toString().trim();
}

function getVehicleTripId(vehicle) {
    return (
        vehicle?.trip_id ||
        vehicle?.vehicle?.trip?.trip_id ||
        vehicle?.tip_id ||
        ''
    ).toString().trim();
}

function getVehicleTripCandidates(vehicle) {
    const rawCandidates = [
        vehicle?.trip_id,
        vehicle?.vehicle?.trip?.trip_id,
        vehicle?.tip_id
    ];

    return Array.from(new Set(rawCandidates
        .map(value => (value || '').toString().trim())
        .filter(Boolean)));
}

function getVehicleUniqueKey(vehicle) {
    const id = (vehicle?.id || vehicle?.vehicle?.id || '').toString().trim();
    if (id) return `id:${id}`;

    const routeId = getVehicleRouteId(vehicle);
    const tripId = getVehicleTripId(vehicle);
    if (routeId || tripId) return `trip:${routeId}::${tripId}`;

    const lat = Number(vehicle?.latitude ?? vehicle?.vehicle?.position?.latitude ?? Number.NaN);
    const lon = Number(vehicle?.longitude ?? vehicle?.vehicle?.position?.longitude ?? Number.NaN);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return `pos:${lat.toFixed(6)},${lon.toFixed(6)}`;

    return '';
}

function getVehicleRouteShortNameForSearch(vehicle) {
    return (
        vehicle?.route_short_name ||
        vehicle?.vehicle?.trip?.route_short_name ||
        ''
    ).toString().trim();
}

function buildBusSearchText(vehicle) {
    const parts = [
        getBusDisplayLine(vehicle),
        getVehicleShortName(vehicle),
        vehicle?.trip_headsign,
        vehicle?.agency_name,
        vehicle?.route_id,
        getVehicleTripId(vehicle),
        vehicle?.id
    ];
    return normalizeText(parts.filter(Boolean).join(' '));
}

function getVehicleCoordinates(vehicle) {
    const lat = Number.parseFloat(vehicle?.latitude ?? vehicle?.vehicle?.position?.latitude ?? Number.NaN);
    const lon = Number.parseFloat(vehicle?.longitude ?? vehicle?.vehicle?.position?.longitude ?? Number.NaN);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon };
}

function getVehicleBearing(vehicle) {
    if (!vehicle) return null;
    // _derivedBearing: rumbo calculado entre snapshots (bus-animation.js) si el feed no trae bearing.
    const b = Number(
        vehicle?.bearing ??
        vehicle?.vehicle?.position?.bearing ??
        vehicle?._derivedBearing ??
        Number.NaN
    );
    return Number.isFinite(b) ? (b % 360 + 360) % 360 : null;
}

function findVehicleByKey(vehicleKey, vehicles) {
    if (!vehicleKey || !Array.isArray(vehicles)) return null;
    return vehicles.find(vehicle => getVehicleUniqueKey(vehicle) === vehicleKey) || null;
}

function getVehiclesBySameRoute(selectedVehicle, vehicles) {
    if (!selectedVehicle || !Array.isArray(vehicles) || vehicles.length === 0) return [];

    const selectedKey = getVehicleUniqueKey(selectedVehicle);
    const selectedRouteId = normalizeText(getVehicleRouteId(selectedVehicle));
    const selectedShortName = normalizeLineToken(getVehicleShortName(selectedVehicle));

    const selectedDirection = Number(selectedVehicle?.direction);

    const matches = vehicles.filter(vehicle => {
        const vehicleKey = getVehicleUniqueKey(vehicle);
        if (!vehicleKey || vehicleKey === selectedKey) return false;

        const sameShortName = selectedShortName
            && normalizeLineToken(getVehicleShortName(vehicle)) === selectedShortName;
        if (sameShortName) return true;

        const sameRouteId = selectedRouteId
            && normalizeText(getVehicleRouteId(vehicle)) === selectedRouteId;
        return !!sameRouteId;
    });

    return matches.sort((left, right) => {
        const leftDirection = Number(left?.direction);
        const rightDirection = Number(right?.direction);
        const leftSameDirection = Number.isFinite(selectedDirection) && leftDirection === selectedDirection ? 1 : 0;
        const rightSameDirection = Number.isFinite(selectedDirection) && rightDirection === selectedDirection ? 1 : 0;
        return rightSameDirection - leftSameDirection;
    });
}

function findVehicleForBusSearch(query, vehicles) {
    const normalizedQuery = normalizeText(query);
    if (!normalizedQuery || !Array.isArray(vehicles) || vehicles.length === 0) return null;

    const compactQuery = normalizeLineToken(query);

    const exactMatch = vehicles.find(vehicle => {
        const routeShortName = getVehicleRouteShortNameForSearch(vehicle);
        const shortName = normalizeText(routeShortName);
        const shortNameCompact = normalizeLineToken(routeShortName);
        return (
            shortName === normalizedQuery
            || (compactQuery && shortNameCompact === compactQuery)
        );
    });
    if (exactMatch) return exactMatch;

    if (!compactQuery) return null;

    // Prefijo con límite ("60" -> "60A"); si el prefijo abarca varias líneas distintas no se elige ninguna.
    let partialMatch = null;
    let partialToken = '';
    for (const vehicle of vehicles) {
        const shortNameCompact = normalizeLineToken(getVehicleRouteShortNameForSearch(vehicle));
        if (!matchesLineToken(shortNameCompact, compactQuery)) continue;
        if (!partialMatch) {
            partialMatch = vehicle;
            partialToken = shortNameCompact;
        } else if (shortNameCompact !== partialToken) {
            return null;
        }
    }

    return partialMatch;
}

function getVehicleRouteContext(vehicle) {
    const routeId = getVehicleRouteId(vehicle);
    const lineShortName = (getVehicleShortName(vehicle) || routeId || '').toString().trim();
    const tripCandidates = getVehicleTripCandidates(vehicle);
    const direction = vehicle?.direction;

    return {
        routeId,
        lineShortName,
        tripCandidates,
        direction
    };
}

function buildSelectedRouteKey(selectedContext) {
    if (!selectedContext) return '';
    const routeId = (selectedContext.routeId || '').toString().trim();
    const lineShortName = (selectedContext.lineShortName || '').toString().trim();
    const tripKey = Array.isArray(selectedContext.tripCandidates)
        ? selectedContext.tripCandidates.map(value => (value || '').toString().trim()).filter(Boolean).join('|')
        : '';
    const direction = selectedContext.direction ?? '';
    return `${routeId}::${lineShortName}::${tripKey}::${direction}`;
}

function renderRouteStopMarkers(rawStops, { lineLabel = '', headsign = '', renderedStopKeys = new Set(), includeDirInKey = false } = {}) {
    const parsedStops = (Array.isArray(rawStops) ? rawStops : [])
        .map(stop => ({ stop, coords: parseLatLon(stop) }))
        .filter(item => Boolean(item.coords));

    parsedStops.forEach(({ stop, coords }, index) => {
        let bearing = null;
        if (typeof computeStopBearing === 'function') {
            const nextCoords = parsedStops[index + 1]?.coords;
            const prevCoords = parsedStops[index - 1]?.coords;
            if (nextCoords) bearing = computeStopBearing(coords, nextCoords);
            if (bearing === null && prevCoords) bearing = computeStopBearing(prevCoords, coords);
        }

        const dirSuffix = includeDirInKey ? `|${bearing === null ? 'x' : String(Math.round(bearing / 45) % 8)}` : '';
        const stopKey = `${coords.lat.toFixed(5)},${coords.lon.toFixed(5)}${dirSuffix}`;
        if (renderedStopKeys.has(stopKey)) return;
        renderedStopKeys.add(stopKey);

        const stopPayload = {
            name: stop?.name || stop?.nombre || stop?.stop_name || 'Parada',
            lines: lineLabel ? [lineLabel] : [],
            bearing,
            headsign
        };
        const tooltipHtml = typeof buildBusStopCardHtml === 'function'
            ? buildBusStopCardHtml(stopPayload, { interactive: false })
            : `<div class="tooltip-dark bus-stop-card"><div class="bus-stop-card-title">${escapeHtml(stopPayload.name)}</div></div>`;

        L.circleMarker([coords.lat, coords.lon], {
            radius: 4.5,
            color: '#1d4ed8',
            fillColor: '#60a5fa',
            fillOpacity: 0.95,
            weight: 1.5
        })
            .bindTooltip(tooltipHtml, {
                className: 'custom-tooltip',
                direction: 'top',
                offset: [0, -8],
                opacity: 1
            })
            .addTo(layers.busStops);
    });
}

function renderBusRouteInfo(routeInfo) {
    layers.busRoute?.clearLayers();
    layers.busStops?.clearLayers();

    const rawShape = Array.isArray(routeInfo?.shape) ? routeInfo.shape : [];
    const shapeCoords = rawShape
        .map(point => parseLatLon(point))
        .filter(Boolean)
        .map(point => [point.lat, point.lon]);

    if (shapeCoords.length >= 2) {
        L.polyline(shapeCoords, {
            color: '#2563eb',
            weight: 5,
            opacity: 0.85,
            lineCap: 'round',
            lineJoin: 'round'
        }).addTo(layers.busRoute);
    }

    const lineLabel = routeInfo?.linea || routeInfo?.lineShortName || routeInfo?.route_short_name || routeInfo?.info?.route_short_name || '';
    const headsign = routeInfo?.info?.trip_headsign || routeInfo?.trip_headsign || '';
    renderRouteStopMarkers(routeInfo?.stops, { lineLabel, headsign });
}

function renderLineSearchOverlay(lineSearchData) {
    layers.busRoute?.clearLayers();
    layers.busStops?.clearLayers();

    const recorridos = Array.isArray(lineSearchData?.recorridos) ? lineSearchData.recorridos : [];
    const renderedStopKeys = new Set();

    recorridos.forEach((recorrido, index) => {
        const coords = getShapePointsFromRecorrido(recorrido);
        if (coords.length < 2) return;

        const hue = (index * 67) % 360;
        const color = `hsl(${hue}, 85%, 48%)`;

        L.polyline(coords, {
            color,
            weight: 4,
            opacity: 0.78,
            lineCap: 'round',
            lineJoin: 'round'
        }).addTo(layers.busRoute);

        const lineLabel = recorrido?.linea || recorrido?.route_short_name || lineSearchData?.linea || '';
        const headsign = recorrido?.trip_headsign || '';
        const stops = Array.isArray(recorrido?.stops)
            ? recorrido.stops
            : (Array.isArray(recorrido?.paradas) ? recorrido.paradas : []);
        renderRouteStopMarkers(stops, { lineLabel, headsign, renderedStopKeys, includeDirInKey: true });
    });
}

function getRouteAnchorCoordinates(selectedVehicle) {
    return getVehicleCoordinates(selectedVehicle);
}

function canUseRouteForSelection(routeData, selectedVehicle) {
    const anchorCoordinates = getRouteAnchorCoordinates(selectedVehicle);
    return hasValidRouteShape(routeData, anchorCoordinates);
}

function getSelectedRouteState(selectedVehicle, selectedContext) {
    const anchorCoordinates = getRouteAnchorCoordinates(selectedVehicle);
    return {
        routeKey: buildSelectedRouteKey(selectedContext),
        anchorCoordinates
    };
}

function shouldSkipSelectedRoute(routeState) {
    const hasRenderedRoute = (layers.busRoute?.getLayers()?.length || 0) > 0;
    if (routeState.routeKey === globalThis.markerState.currentBusRouteKey && hasRenderedRoute) return true;
    if (isBusRouteRecentlyMissed(routeState.routeKey)) return true;
    return false;
}

function handleRouteNotFound(routeState) {
    markBusRouteMiss(routeState.routeKey);
    clearBusRouteLayers();
}

function handleRouteFound(routeInfo, routeState) {
    renderBusRouteInfo(routeInfo);
    clearBusRouteMiss(routeState.routeKey);
    globalThis.markerState.currentBusRouteKey = routeState.routeKey;
    globalThis.markerState.currentLineOverlayQuery = '';
}

function isRouteInfoUsable(routeInfo, selectedVehicle) {
    if (!routeInfo) return false;
    if (!hasRenderableRouteShape(routeInfo)) return false;

    const source = (routeInfo?.info?.source || '').toString().trim();
    if (source === 'buscar-linea') return canUseRouteForSelection(routeInfo, selectedVehicle);

    return true;
}

async function fetchPrimaryRouteInfo(selectedContext, requestBudget, anchorCoordinates) {
    return fetchRouteInfo(
        selectedContext.routeId,
        selectedContext.lineShortName,
        selectedContext.tripCandidates,
        selectedContext.direction,
        requestBudget,
        anchorCoordinates
    );
}

async function fetchFallbackRouteInfo(selectedVehicle, cfg, requestBudget, anchorCoordinates) {
    if (requestBudget.remaining <= 0) return null;

    const fallbackVehicles = getVehiclesBySameRoute(selectedVehicle, globalThis.cache.bus)
        .slice(0, cfg.maxFallbackVehicles);

    for (const fallbackVehicle of fallbackVehicles) {
        if (requestBudget.remaining <= 0) break;
        const fallbackContext = getVehicleRouteContext(fallbackVehicle);
        const routeInfo = await fetchRouteInfo(
            fallbackContext.routeId,
            fallbackContext.lineShortName,
            fallbackContext.tripCandidates,
            fallbackContext.direction,
            requestBudget,
            anchorCoordinates
        );
        if (routeInfo) return routeInfo;
    }

    return null;
}

async function resolveRouteInfoWithFallback(selectedVehicle, selectedContext, cfg, requestBudget, anchorCoordinates) {
    let routeInfo = await fetchPrimaryRouteInfo(selectedContext, requestBudget, anchorCoordinates);
    if (routeInfo) return routeInfo;

    routeInfo = await fetchFallbackRouteInfo(selectedVehicle, cfg, requestBudget, anchorCoordinates);
    if (routeInfo) return routeInfo;

    routeInfo = await fetchRouteInfoFromLineSearch(selectedVehicle, requestBudget, anchorCoordinates);
    return routeInfo;
}

async function updateSelectedBusOverlay(selectedVehicle) {
    if (!isFeatureEnabled('busRouteOverlay')) {
        clearBusRouteLayers();
        return;
    }

    const selectedContext = getVehicleRouteContext(selectedVehicle);
    const { routeId, lineShortName, tripCandidates } = selectedContext;

    if (!routeId && !lineShortName && tripCandidates.length === 0) {
        clearBusRouteLayers();
        return;
    }

    const routeState = getSelectedRouteState(selectedVehicle, selectedContext);
    if (shouldSkipSelectedRoute(routeState)) return;

    const requestToken = ++globalThis.markerState.busRouteRequestToken;
    try {
        const cfg = getBusRouteConfig();
        const requestBudget = { remaining: cfg.maxCallsPerSelection };
        const routeInfo = await resolveRouteInfoWithFallback(
            selectedVehicle,
            selectedContext,
            cfg,
            requestBudget,
            routeState.anchorCoordinates
        );

        if (requestToken !== globalThis.markerState.busRouteRequestToken) return;
        if (!isRouteInfoUsable(routeInfo, selectedVehicle)) {
            handleRouteNotFound(routeState);
            return;
        }

        handleRouteFound(routeInfo, routeState);
    } catch {
        if (requestToken !== globalThis.markerState.busRouteRequestToken) return;
        clearBusRouteLayers();
    }
}

async function updateLineSearchOverlay(rawQuery) {
    if (!isFeatureEnabled('busLineSearchOverlay')) {
        clearBusRouteLayers();
        return;
    }

    const query = normalizeText(rawQuery);
    if (!query) {
        clearBusRouteLayers();
        return;
    }

    if (query === globalThis.markerState.currentLineOverlayQuery && (layers.busRoute?.getLayers()?.length || 0) > 0) return;

    const requestToken = ++globalThis.markerState.busLineRequestToken;
    try {
        const lineInfo = await fetchLineSearchInfo(rawQuery);
        if (requestToken !== globalThis.markerState.busLineRequestToken) return;
        if (!lineInfo || !Array.isArray(lineInfo.recorridos) || lineInfo.recorridos.length === 0) {
            clearBusRouteLayers();
            return;
        }

        renderLineSearchOverlay(lineInfo);
        globalThis.markerState.currentLineOverlayQuery = query;
        globalThis.markerState.currentBusRouteKey = '';
    } catch {
        if (requestToken !== globalThis.markerState.busLineRequestToken) return;
        clearBusRouteLayers();
    }
}

async function updateBusRouteOverlay(filterQuery) {
    const routeOverlayEnabled = isFeatureEnabled('busRouteOverlay');
    const lineSearchEnabled = isFeatureEnabled('busLineSearchOverlay');

    const busContextActive = activeTypes.bus || !!globalThis.nearbyState?.active;

    if (!busContextActive || (!routeOverlayEnabled && !lineSearchEnabled)) {
        globalThis.markerState.selectedBusVehicleKey = '';
        clearBusRouteLayers();
        return;
    }

    const normalizedQuery = normalizeText(filterQuery);
    if (normalizedQuery) {
        const searchedVehicle = routeOverlayEnabled
            ? findVehicleForBusSearch(filterQuery, globalThis.cache.bus)
            : null;
        if (searchedVehicle) {
            globalThis.markerState.selectedBusVehicleKey = getVehicleUniqueKey(searchedVehicle);
            await updateSelectedBusOverlay(searchedVehicle);
            return;
        }

        globalThis.markerState.selectedBusVehicleKey = '';
        if (!lineSearchEnabled) {
            clearBusRouteLayers();
            return;
        }
        await updateLineSearchOverlay(filterQuery);
        return;
    }

    // Sin búsqueda, el recorrido de un colectivo solo se muestra mientras su popup está abierto.
    const selectedKey = globalThis.markerState.selectedBusVehicleKey;
    const selectedVehicle = selectedKey && selectedKey === globalThis.markerState.openBusPopupKey
        ? findVehicleByKey(selectedKey, globalThis.cache.bus)
        : null;
    if (selectedVehicle && routeOverlayEnabled) {
        await updateSelectedBusOverlay(selectedVehicle);
        return;
    }

    globalThis.markerState.selectedBusVehicleKey = '';
    if (!lineSearchEnabled) {
        clearBusRouteLayers();
        return;
    }
    await updateLineSearchOverlay(filterQuery);
}

Object.assign(globalThis, { clearBusRouteLayers, handleBusPopupClosed, getVehicleRouteId, getVehicleTripId, getVehicleTripCandidates, getVehicleUniqueKey, getVehicleRouteShortNameForSearch, buildBusSearchText, getVehicleCoordinates, getVehicleBearing, findVehicleByKey, getVehiclesBySameRoute, findVehicleForBusSearch, getVehicleRouteContext, buildSelectedRouteKey, renderRouteStopMarkers, renderBusRouteInfo, renderLineSearchOverlay, getRouteAnchorCoordinates, canUseRouteForSelection, getSelectedRouteState, shouldSkipSelectedRoute, handleRouteNotFound, handleRouteFound, isRouteInfoUsable, fetchPrimaryRouteInfo, fetchFallbackRouteInfo, resolveRouteInfoWithFallback, updateSelectedBusOverlay, updateLineSearchOverlay, updateBusRouteOverlay });
export { clearBusRouteLayers, handleBusPopupClosed, getVehicleRouteId, getVehicleTripId, getVehicleTripCandidates, getVehicleUniqueKey, getVehicleRouteShortNameForSearch, buildBusSearchText, getVehicleCoordinates, getVehicleBearing, findVehicleByKey, getVehiclesBySameRoute, findVehicleForBusSearch, getVehicleRouteContext, buildSelectedRouteKey, renderRouteStopMarkers, renderBusRouteInfo, renderLineSearchOverlay, getRouteAnchorCoordinates, canUseRouteForSelection, getSelectedRouteState, shouldSkipSelectedRoute, handleRouteNotFound, handleRouteFound, isRouteInfoUsable, fetchPrimaryRouteInfo, fetchFallbackRouteInfo, resolveRouteInfoWithFallback, updateSelectedBusOverlay, updateLineSearchOverlay, updateBusRouteOverlay };
