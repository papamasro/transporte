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

function getBusClusterConfig() {
    const cfg = globalThis.APP_CONFIG?.BUS_CLUSTER || {};
    const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    return {
        enabled: cfg.enabled !== false,
        chipsFromZoom: num(cfg.chipsFromZoom, 15),
        cellSizePx: Math.max(16, num(cfg.cellSizePx, 64)),
        minClusterSize: Math.max(2, num(cfg.minClusterSize, 2)),
        filterCellSizePx: Math.max(16, num(cfg.filterCellSizePx, 44)),
        filterMinClusterSize: Math.max(2, num(cfg.filterMinClusterSize, 8)),
        chipAreaPx: Math.max(0, num(cfg.chipAreaPx, 2000)),
        denseMaxZoom: num(cfg.denseMaxZoom, 17)
    };
}

// Tope de chips para el tamaño del mapa: por encima, aunque el zoom alcance se sigue agrupando.
// count incluye el margen de renderMarkers (bounds.pad(0.1)): el área se agranda igual.
function isBusChipDensityTooHigh(cfg, count, zoom) {
    if (!cfg.chipAreaPx || zoom >= cfg.denseMaxZoom) return false;
    const size = map.getSize();
    return count > Math.floor((size.x * 1.2 * size.y * 1.2) / cfg.chipAreaPx);
}

// null = todos los colectivos como chip (zoom suficiente o agrupado apagado).
function getBusClusterGrid(filter, zoom, count) {
    const cfg = getBusClusterConfig();
    if (!cfg.enabled) return null;
    if (zoom >= cfg.chipsFromZoom && !isBusChipDensityTooHigh(cfg, count, zoom)) return null;
    const maxZoom = Math.max(cfg.chipsFromZoom, Math.min(cfg.denseMaxZoom, Math.floor(zoom) + 2));
    return filter
        ? { cellSizePx: cfg.filterCellSizePx, minSize: cfg.filterMinClusterSize, maxZoom }
        : { cellSizePx: cfg.cellSizePx, minSize: cfg.minClusterSize, maxZoom };
}

function getBusClusterLayer() {
    if (!layers.busClusters && map) layers.busClusters = L.layerGroup().addTo(map);
    return layers.busClusters;
}

function getBusClusterSize(count) {
    if (count < 10) return 30;
    if (count < 50) return 36;
    if (count < 200) return 42;
    return 50;
}

function formatBusClusterCount(count) {
    if (count < 1000) return String(count);
    return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace('.', ',')}k`;
}

function buildBusClusterIcon(count) {
    const size = getBusClusterSize(count);
    return L.divIcon({
        className: 'bus-cluster-icon',
        html: `<div class="bus-cluster" style="width:${size}px;height:${size}px">${formatBusClusterCount(count)}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
    });
}

// El icono se recrea al cambiar el total: role/aria-label van en cada elemento nuevo.
function applyBusClusterA11y(marker) {
    const element = marker.getElement();
    if (!element) return;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', `${marker._clusterCount} colectivos. Acercar el mapa`);
}

function zoomToBusCluster(marker) {
    const bounds = marker._clusterBounds;
    if (!map || !bounds?.isValid()) return;
    const insets = typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets() : { top: 0, bottom: 0 };
    const maxZoom = Math.max(marker._clusterMaxZoom || 15, Math.floor(map.getZoom()) + 1);
    map.fitBounds(bounds, {
        paddingTopLeft: [48, 48 + (insets.top || 0)],
        paddingBottomRight: [48, 48 + (insets.bottom || 0)],
        maxZoom,
        animate: !prefersReducedMotion()
    });
}

function upsertBusClusterMarker(key, members, maxZoom) {
    const store = markerStores.busClusters;
    let latSum = 0;
    let lonSum = 0;
    const latLngs = members.map(item => {
        latSum += item.lat;
        lonSum += item.lon;
        return [item.lat, item.lon];
    });
    const lat = latSum / members.length;
    const lon = lonSum / members.length;
    const count = members.length;

    let marker = store.get(key);
    if (marker) {
        const current = marker.getLatLng();
        if (current.lat !== lat || current.lng !== lon) marker.setLatLng([lat, lon]);
        if (marker._clusterCount !== count) {
            marker._clusterCount = count;
            marker.setIcon(buildBusClusterIcon(count));
            applyBusClusterA11y(marker);
        }
    } else {
        marker = L.marker([lat, lon], { icon: buildBusClusterIcon(count), title: `${count} colectivos`, riseOnHover: true });
        marker._clusterCount = count;
        marker.on('add', () => applyBusClusterA11y(marker));
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            zoomToBusCluster(marker);
        });
        store.set(key, marker);
    }
    marker._clusterBounds = L.latLngBounds(latLngs);
    marker._clusterMaxZoom = maxZoom;
    const layer = getBusClusterLayer();
    if (layer && !layer.hasLayer(marker)) layer.addLayer(marker);
}

// Grilla en píxeles del mundo (map.project): las celdas no cambian al desplazar el mapa, solo con el
// zoom, así que en cada refresh se reutilizan las mismas burbujas (sin parpadeo). El colectivo con
// popup/tooltip abierto o seleccionado nunca se agrupa. Devuelve los que van como chip individual.
function clusterBusItems(items, grid, seenClusterKeys) {
    const store = markerStores.bus;
    const zoom = map.getZoom();
    const zoomKey = Math.round(zoom * 100);
    const pinnedKeys = new Set([globalThis.markerState?.openBusPopupKey, globalThis.markerState?.selectedBusVehicleKey].filter(Boolean));
    const cells = new Map();
    const individual = [];

    for (const item of items) {
        const existing = store.get(item.key);
        if (pinnedKeys.has(item.key) || (existing && layers.bus.hasLayer(existing) && isLayerOverlayOpen(existing))) {
            individual.push(item);
            continue;
        }
        const point = map.project([item.lat, item.lon], zoom);
        const cellKey = `${zoomKey}:${Math.floor(point.x / grid.cellSizePx)}:${Math.floor(point.y / grid.cellSizePx)}`;
        const cell = cells.get(cellKey);
        if (cell) cell.push(item);
        else cells.set(cellKey, [item]);
    }

    cells.forEach((members, cellKey) => {
        if (members.length < grid.minSize) {
            individual.push(...members);
            return;
        }
        seenClusterKeys.add(cellKey);
        upsertBusClusterMarker(cellKey, members, grid.maxZoom);
        members.forEach(item => {
            const marker = store.get(item.key);
            if (!marker || !layers.bus.hasLayer(marker)) return;
            layers.bus.removeLayer(marker);
            busAnimForget(marker);
        });
    });

    return individual;
}

function matchesDirectionsActiveBus(vehicle, activeTransit) {
    if (!activeTransit?.busLines?.size) return false;
    const line = getBusDisplayLine(vehicle);
    const lineBase = line.replace(/[^0-9]/g, '') || line;
    const routeShort = getVehicleRouteShortNameForSearch(vehicle);
    const routeBase = routeShort.replace(/[^0-9]/g, '') || routeShort;
    const candidateKeys = [line, lineBase, routeShort, routeBase].filter(Boolean);
    const matchedKeys = candidateKeys.filter(key => activeTransit.busLines.has(key));
    if (matchedKeys.length === 0) return false;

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
                const rawDir = vehicle?.direction;
                if (rawDir !== null && rawDir !== undefined && rawDir !== '' && Number.isFinite(Number(rawDir))) {
                    if (!allowedDirs.has(Number(rawDir))) return false;
                }
            }
        }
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
    } else if (shouldRenderBuses) {
        const filterToken = filter ? normalizeLineToken(filter) : '';
        const vehicles = Array.isArray(globalThis.cache.bus) ? globalThis.cache.bus : [];
        const items = [];

        for (let index = 0; index < vehicles.length; index++) {
            const vehicle = vehicles[index];

            if (hasDirectionsTransit) {
                if (!matchesDirectionsActiveBus(vehicle, globalThis._directionsActiveTransit)) continue;
            } else if (filter && (!filterToken || !matchesBusLineFilter(vehicle, filterToken))) {
                continue;
            }

            const coords = getVehicleCoordinates(vehicle);
            if (!coords) continue;
            if (!filter && !hasDirectionsTransit && !bounds.contains([coords.lat, coords.lon])) continue;

            const key = getVehicleUniqueKey(vehicle) || `idx:${index}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            items.push({ key, vehicle, lat: coords.lat, lon: coords.lon });
        }

        visibleCount = items.length;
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
    const bikeRoutes = (featureEnabled && activeTypes.bike) ? globalThis.cache.bikeRoutes : null;
    const state = bikeRoutesRenderState;

    if (!bikeRoutes?.features?.length) {
        layers.bikeRoutes.clearLayers();
        state.source = null;
        state.layer = null;
        return;
    }

    // El GeoJSON es estático: solo se reconstruye si cambia la fuente o se limpió la capa.
    if (state.source === bikeRoutes && state.layer && layers.bikeRoutes.hasLayer(state.layer)) return;

    layers.bikeRoutes.clearLayers();
    state.source = bikeRoutes;
    state.layer = L.geoJSON(bikeRoutes, {
        style: () => ({
            color: '#22c55e',
            weight: 2.5,
            opacity: 0.6,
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

const LIVE_TRAIN_MAX_ETA_SEC = 360;
const LIVE_TRAIN_DEFAULT_SEGMENT_SEC = 240;
const LIVE_TRAIN_TICK_MS = 5000;
let liveTrainTickTimer = null;

function formatShortTrainDestination(destino) {
    const raw = (destino || '').toString().trim();
    if (!raw || normalizeText(raw) === 'sin destino') return '';
    const compact = raw
        .replace(/^estaci[oó]n\s+/i, '')
        .replace(/^plaza\s+constituci[oó]n$/i, 'Constitución')
        .replace(/^jos[eé]\s+le[oó]n\s+su[aá]rez$/i, 'J. L. Suárez')
        .replace(/^doctor\s+/i, 'Dr. ')
        .replace(/^general\s+/i, 'Gral. ')
        .replace(/^presidente\s+/i, 'Pte. ')
        .trim();
    return compact.length > 13 ? `${compact.slice(0, 12).trim()}…` : compact;
}

function computeGeoBearing(from, to) {
    if (typeof busAnimComputeBearing === 'function') return busAnimComputeBearing(from, to);
    const rad = Math.PI / 180;
    const dLon = (to.lon - from.lon) * rad;
    const lat1 = from.lat * rad;
    const lat2 = to.lat * rad;
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    return (Math.atan2(y, x) / rad + 360) % 360;
}

function findTrainStationIndexByName(stationItems, targetName) {
    const target = normalizeText(targetName || '');
    if (!target) return -1;
    let bestIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < stationItems.length; index += 1) {
        const name = normalizeText(stationItems[index]?.name || '');
        if (!name) continue;
        if (name === target) return index;
        if (name.includes(target) || target.includes(name)) {
            const score = Math.min(name.length, target.length) / Math.max(name.length, target.length);
            if (score > bestScore) {
                bestScore = score;
                bestIndex = index;
            }
        }
    }
    return bestScore >= 0.45 ? bestIndex : -1;
}

function inferTrainDirectionFromDestination(destino, stationItems, currentIndex) {
    const destIndex = findTrainStationIndexByName(stationItems, destino);
    if (destIndex >= 0 && destIndex !== currentIndex) {
        return Math.sign(destIndex - currentIndex);
    }
    // Si el destino no está en el tramo visible (ej. cabecera lejana), usar cabeceras porteñas como pista.
    const hubNames = ['retiro', 'constitucion', 'plaza constitucion', 'once', 'federico lacroze', 'saenz'];
    const destNorm = normalizeText(destino || '');
    const firstNorm = normalizeText(stationItems[0]?.name || '');
    const lastNorm = normalizeText(stationItems.at(-1)?.name || '');
    const firstIsHub = hubNames.some(hub => firstNorm.includes(hub));
    const lastIsHub = hubNames.some(hub => lastNorm.includes(hub));
    const destIsHub = hubNames.some(hub => destNorm.includes(hub));
    if (firstIsHub && !lastIsHub) return destIsHub ? -1 : 1;
    if (lastIsHub && !firstIsHub) return destIsHub ? 1 : -1;
    return 0;
}

function buildLiveTrainSvg(color) {
    const fill = safeCssColor(color, '#0284c7');
    return `
        <svg class="train-mini-svg" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <rect x="4" y="3" width="16" height="15" rx="4" fill="${fill}" stroke="rgba(255,255,255,0.9)" stroke-width="1.5"/>
            <rect x="6.5" y="6" width="11" height="5.5" rx="1.5" fill="#0f172a" fill-opacity="0.85"/>
            <circle cx="8.2" cy="14.6" r="1.3" fill="#fef08a"/>
            <circle cx="15.8" cy="14.6" r="1.3" fill="#fef08a"/>
            <path d="M8 18.5L6.2 21.2M16 18.5L17.8 21.2" stroke="rgba(255,255,255,0.85)" stroke-width="1.6" stroke-linecap="round"/>
        </svg>`;
}

function buildLiveTrainIcon(info) {
    const safeColor = safeCssColor(info.color, '#0284c7');
    const shortDest = info.shortDest ? `<span class="train-badge-dest">${escapeHtml(info.shortDest)}</span><span class="train-badge-sep">·</span>` : '';
    const arrowHtml = Number.isFinite(info.bearing)
        ? `<div class="train-dir-arrow" style="border-bottom-color:${safeColor};transform:translate(-50%,-50%) rotate(${Math.round(info.bearing)}deg) translateY(-17px)"></div>`
        : '';
    return L.divIcon({
        className: 'train-vehicle-marker',
        html: `
            <div class="train-vehicle-wrap">
                ${arrowHtml}
                <div class="train-moving-badge" style="border-color: ${safeColor};">
                    ${buildLiveTrainSvg(safeColor)}
                    <span class="train-badge-text">${shortDest}<span class="train-badge-eta">${escapeHtml(info.shortEta)}</span></span>
                </div>
            </div>
        `,
        iconSize: [120, 28],
        iconAnchor: [60, 14]
    });
}

function buildLiveTrainCompactTooltip(info) {
    const dest = info.destino && normalizeText(info.destino) !== 'sin destino'
        ? `Hacia ${escapeHtml(info.destino)}`
        : escapeHtml(info.lineLabel || 'Tren');
    return `
        <div class="tooltip-dark px-2.5 py-1.5 rounded-xl shadow-lg" style="border-left: 3px solid ${safeCssColor(info.color, '#0284c7')}; min-width: 150px;">
            <div class="text-[10px] font-black text-white leading-tight">${dest}</div>
            <div class="text-[8px] font-bold text-cyan-400 mt-0.5">Próx: ${escapeHtml(info.stationName)} · ${escapeHtml(info.etaText)}</div>
        </div>
    `;
}

function buildLiveTrainPopup(info) {
    const safeColor = safeCssColor(info.color, '#0284c7');
    const ramal = info.ramal && info.ramal !== '-' ? ` · Ramal ${escapeHtml(info.ramal)}` : '';
    const numero = info.numero ? `<div class="flex-1 bg-slate-800/60 p-1.5 rounded-lg border border-slate-600/40 text-center"><span class="block text-[7px] font-bold text-slate-500 uppercase">Formación</span><span class="text-[10px] font-black text-slate-200">#${escapeHtml(info.numero)}</span></div>` : '';
    const arrivalClock = info.estimatedArrivalTs ? ` (${formatTimestamp(info.estimatedArrivalTs)})` : '';
    return `
        <div class="tooltip-dark p-3 rounded-2xl shadow-xl min-w-[220px]">
            <div class="flex items-center gap-2 mb-2">
                <div class="w-7 h-7 rounded-lg flex items-center justify-center text-white" style="background: ${safeColor}">
                    ${buildLiveTrainSvg(safeColor)}
                </div>
                <div class="min-w-0">
                    <h4 class="text-[11px] font-black text-slate-100 leading-tight truncate">Tren ${escapeHtml(info.lineLabel)}</h4>
                    <span class="text-[8px] font-bold text-slate-400 block truncate">${escapeHtml(info.lineName || info.lineLabel)}${ramal}</span>
                </div>
            </div>
            <div class="space-y-1.5">
                <div class="bg-slate-800/60 p-2 rounded-lg border border-slate-600/40">
                    <span class="block text-[8px] font-bold text-slate-400 mb-0.5 uppercase tracking-tighter">Hacia</span>
                    <span class="text-[11px] font-black text-cyan-400 leading-tight block">${escapeHtml(info.destino || 'Sin destino')}</span>
                </div>
                <div class="bg-slate-800/60 p-2 rounded-lg border border-slate-600/40">
                    <span class="block text-[8px] font-bold text-slate-400 mb-0.5 uppercase tracking-tighter">Próxima estación</span>
                    <span class="text-[10px] font-black text-slate-200 block">${escapeHtml(info.stationName)}</span>
                    <span class="text-[9px] font-bold text-indigo-300">${escapeHtml(info.etaText)}${arrivalClock}</span>
                </div>
                <div class="flex gap-1.5">
                    <div class="flex-1 bg-slate-800/60 p-1.5 rounded-lg border border-slate-600/40 text-center">
                        <span class="block text-[7px] font-bold text-slate-500 uppercase">Andén</span>
                        <span class="text-[10px] font-black text-slate-200">${escapeHtml(info.plataforma || '-')}</span>
                    </div>
                    ${numero}
                </div>
                <div class="text-[8px] text-slate-400">Ubicación estimada según arribos SOFSE</div>
            </div>
        </div>
    `;
}

function upsertLiveTrainMarker(key, lat, lon, info) {
    const store = markerStores.trainVehicles;
    const bearingBucket = Number.isFinite(info.bearing) ? Math.round(info.bearing / 10) * 10 : '';
    const signature = `${info.color}|${info.shortDest}|${info.shortEta}|${bearingBucket}`;
    let marker = store.get(key);

    if (marker) {
        marker._liveTrain = info;
        const current = marker.getLatLng();
        if (current.lat !== lat || current.lng !== lon) {
            withoutPopupAutoPan(marker, () => marker.setLatLng([lat, lon]));
        }
        if (marker._transitSignature !== signature) {
            marker._transitSignature = signature;
            marker.setIcon(buildLiveTrainIcon(info));
        }
        refreshOpenMarkerOverlays(marker);
    } else {
        marker = L.marker([lat, lon], { icon: buildLiveTrainIcon(info), zIndexOffset: 250 });
        marker._liveTrain = info;
        marker._transitSignature = signature;
        marker.bindTooltip(layer => buildLiveTrainCompactTooltip(layer._liveTrain), {
            className: 'custom-tooltip',
            direction: 'top',
            offset: [0, -14],
            opacity: 1
        });
        marker.bindPopup(layer => buildLiveTrainPopup(layer._liveTrain), {
            className: 'custom-popup',
            closeButton: true,
            autoClose: true,
            closeOnClick: false,
            maxWidth: 280,
            offset: [0, -12]
        });
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            marker.closeTooltip();
            marker.openPopup();
        });
        store.set(key, marker);
    }

    if (!layers.trainVehicles.hasLayer(marker)) layers.trainVehicles.addLayer(marker);
}

// Agrupa los arribos de una línea en formaciones únicas ubicadas justo antes de su próxima estación.
function computeLiveTrainsForLine(lineId, line, stationItems, arrivalsByStation, nowTs) {
    const byNumero = new Map();
    const withoutNumero = [];

    for (let index = 0; index < stationItems.length; index += 1) {
        const station = stationItems[index];
        const stationKey = station.id || station.stationId || station.name;
        const arrivalData = arrivalsByStation[stationKey]?.data;
        const arrivals = Array.isArray(arrivalData?.arrivals) ? arrivalData.arrivals : [];

        arrivals.forEach(arr => {
            const estimatedTs = Number(arr.estimatedArrivalTs);
            const eta = Number.isFinite(estimatedTs) && estimatedTs > 0
                ? estimatedTs - nowTs
                : Number(arr.etaSeconds);
            if (!Number.isFinite(eta) || eta < -20 || eta > 1800) return;

            const obs = { stationIndex: index, station, arr, eta, estimatedTs: Number.isFinite(estimatedTs) ? estimatedTs : null };
            const numero = arr.numero !== null && arr.numero !== undefined ? String(arr.numero).trim() : '';
            if (numero) {
                if (!byNumero.has(numero)) byNumero.set(numero, []);
                byNumero.get(numero).push(obs);
            } else if (eta <= LIVE_TRAIN_MAX_ETA_SEC) {
                withoutNumero.push(obs);
            }
        });
    }

    const candidates = [];

    byNumero.forEach((observations, numero) => {
        observations.sort((left, right) => left.eta - right.eta);
        const nextObs = observations[0];
        if (!nextObs || nextObs.eta > LIVE_TRAIN_MAX_ETA_SEC) return;

        let dir = 0;
        let segmentSec = LIVE_TRAIN_DEFAULT_SEGMENT_SEC;
        const followingObs = observations.find(obs => obs.stationIndex !== nextObs.stationIndex && obs.eta > nextObs.eta);
        if (followingObs) {
            dir = Math.sign(followingObs.stationIndex - nextObs.stationIndex);
            const stopSpan = Math.abs(followingObs.stationIndex - nextObs.stationIndex);
            if (stopSpan > 0) {
                segmentSec = Math.min(480, Math.max(90, (followingObs.eta - nextObs.eta) / stopSpan));
            }
        }
        if (dir === 0) {
            dir = inferTrainDirectionFromDestination(nextObs.arr.destino, stationItems, nextObs.stationIndex);
        }

        candidates.push({
            key: `${lineId}::num:${numero}`,
            nextObs,
            dir,
            segmentSec
        });
    });

    // Fallback sin número de formación: deduplicar arribos al mismo destino en estaciones contiguas.
    withoutNumero.sort((left, right) => left.eta - right.eta);
    const claimedNoNum = [];
    withoutNumero.forEach(obs => {
        const destNorm = normalizeText(obs.arr.destino || '');
        const dir = inferTrainDirectionFromDestination(obs.arr.destino, stationItems, obs.stationIndex);
        const isDuplicate = claimedNoNum.some(other => {
            if (other.destNorm !== destNorm) return false;
            const indexDiff = Math.abs(other.stationIndex - obs.stationIndex);
            const etaDiff = Math.abs(other.eta - obs.eta);
            return indexDiff <= 2 && etaDiff <= 360;
        });
        if (isDuplicate) return;

        claimedNoNum.push({ destNorm, stationIndex: obs.stationIndex, eta: obs.eta });
        candidates.push({
            key: `${lineId}::dest:${destNorm || 'sin'}::${obs.stationIndex}`,
            nextObs: obs,
            dir,
            segmentSec: LIVE_TRAIN_DEFAULT_SEGMENT_SEC
        });
    });

    return candidates.map(({ key, nextObs, dir, segmentSec }) => {
        const { stationIndex, station, arr, eta, estimatedTs } = nextObs;
        let lat = station.lat;
        let lon = station.lon;
        let bearing = null;

        const prevIndex = dir !== 0 ? stationIndex - dir : -1;
        const nextAlongIndex = dir !== 0 ? stationIndex + dir : -1;
        const prevStation = (prevIndex >= 0 && prevIndex < stationItems.length) ? stationItems[prevIndex] : null;
        const nextAlongStation = (nextAlongIndex >= 0 && nextAlongIndex < stationItems.length) ? stationItems[nextAlongIndex] : null;

        if (prevStation && eta > 20) {
            const progress = Math.min(0.94, Math.max(0.12, 1 - (eta / segmentSec)));
            lat = prevStation.lat + (station.lat - prevStation.lat) * progress;
            lon = prevStation.lon + (station.lon - prevStation.lon) * progress;
            bearing = computeGeoBearing(prevStation, station);
        } else if (prevStation) {
            bearing = computeGeoBearing(prevStation, station);
        } else if (nextAlongStation) {
            bearing = computeGeoBearing(station, nextAlongStation);
        }

        const minutes = Math.round(Math.max(0, eta) / 60);
        return {
            key,
            lat,
            lon,
            info: {
                color: line.color,
                etaText: minutes <= 0 ? 'Ahora' : `En ${minutes} min`,
                shortEta: minutes <= 0 ? 'Ya' : `${minutes}m`,
                shortDest: formatShortTrainDestination(arr.destino),
                lineLabel: line.short || line.name || '',
                lineName: line.name || line.short || '',
                destino: arr.destino,
                ramal: arr.ramal,
                plataforma: arr.plataforma,
                numero: arr.numero,
                stationName: station.name,
                estimatedArrivalTs: estimatedTs,
                bearing
            }
        };
    });
}

function stopLiveTrainTicker() {
    if (liveTrainTickTimer) {
        clearInterval(liveTrainTickTimer);
        liveTrainTickTimer = null;
    }
}

function ensureLiveTrainTicker(hasActiveTrains) {
    if (!hasActiveTrains) {
        stopLiveTrainTicker();
        return;
    }
    if (liveTrainTickTimer) return;
    liveTrainTickTimer = setInterval(() => {
        if (document.hidden || !map || !layers.trainVehicles || markerStores.trainVehicles.size === 0) {
            if (!activeTypes?.train && !globalThis.directionsState?.isOpen) stopLiveTrainTicker();
            return;
        }
        const trainStatic = globalThis.cache.trainStatic || {};
        if (!trainStatic.lines || !trainStatic.stations) return;
        const seenKeys = new Set();
        const count = renderTrainVehicles(trainStatic.lines, trainStatic.stations, map.getBounds().pad(0.15), seenKeys);
        pruneKeyedLayers(layers.trainVehicles, markerStores.trainVehicles, seenKeys);
        if (count === 0) stopLiveTrainTicker();
    }, LIVE_TRAIN_TICK_MS);
}

function renderTrainVehicles(trainLines, trainStations, bounds, seenKeys) {
    if (!layers.trainVehicles) return 0;
    let visibleCount = 0;

    // Render de formaciones de trenes estimadas a partir de arribos SOFSE
    const arrivalsByStation = globalThis.cache.trainArrivalsByStation || {};
    const nowTs = Math.floor(Date.now() / 1000);

    Object.entries(trainLines).forEach(([lineId, line]) => {
        const stationItems = (line.stations || [])
            .map(stopId => {
                const station = trainStations[stopId];
                if (!station) return null;
                return { ...station, id: station.id || stopId };
            })
            .filter(Boolean);
        if (stationItems.length < 2) return;

        const trains = computeLiveTrainsForLine(lineId, line, stationItems, arrivalsByStation, nowTs);
        trains.forEach(train => {
            if (!bounds.contains([train.lat, train.lon])) return;
            seenKeys.add(train.key);
            upsertLiveTrainMarker(train.key, train.lat, train.lon, train.info);
            visibleCount += 1;
        });
    });

    ensureLiveTrainTicker(visibleCount > 0);
    return visibleCount;
}

function renderTrainLayer(filter, bounds) {
    const stationStore = markerStores.trainStations;
    const lineStore = markerStores.trainLines;
    const seenStationKeys = new Set();
    const seenLineKeys = new Set();
    const seenVehicleKeys = new Set();
    let visibleCount = 0;

    if (globalThis._directionsActiveTransit?.hideTrainLayers) {
        pruneKeyedLayers(layers.trainLines, lineStore, seenLineKeys);
        pruneKeyedLayers(layers.trainStations, stationStore, seenStationKeys);
        pruneKeyedLayers(layers.trainVehicles, markerStores.trainVehicles, seenVehicleKeys);
        stopLiveTrainTicker();
        return 0;
    }

    const hasDirectionsTransit = !!(globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit);
    const shouldRenderTrain = (isTransportTypeEnabled('train') && activeTypes.train) ||
        (hasDirectionsTransit && globalThis._directionsActiveTransit.trainLines?.size > 0);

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
