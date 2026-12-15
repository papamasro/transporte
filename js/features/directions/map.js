// Dibujo en Leaflet de rutas, pines arrastrables A/B, línea de aproximación y enfoque al colectivo.
function createDraggableDirectionsPin(lat, lon, role, label) {
    const isOrigin = role === 'origin';
    const letter = isOrigin ? 'A' : 'B';
    const cls = isOrigin ? 'is-origin' : 'is-dest';
    const pinCls = isOrigin ? 'directions-pin-origin' : 'directions-pin-dest';
    const canDrag = directionsState.step === 'origin' || directionsState.step === 'destination';
    const marker = L.marker([lat, lon], {
        draggable: canDrag,
        zIndexOffset: isOrigin ? 400 : 420,
        icon: L.divIcon({
            className: pinCls,
            html: `<div class="dir-map-pin ${cls}"><span class="dir-map-pin-pulse"></span><span>${letter}</span></div>`,
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        })
    });
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    marker.bindTooltip(`<b>${isOrigin ? 'Salida' : 'Destino'}:</b> ${safeHtml(label || (isOrigin ? 'Punto A' : 'Punto B'))}`, {
        direction: 'top',
        offset: [0, -16]
    });

    if (canDrag && typeof marker.on === 'function') {
        marker.on('dragstart', () => {
            if (isOrigin) cancelOriginGpsLocate();
        });
        marker.on('dragend', () => {
            const pos = marker.getLatLng?.();
            if (!pos) return;
            applyMapPickedPoint(role, pos.lat, pos.lng, { fromDrag: true });
        });
    }

    return marker;
}

function drawDirectionsPreviewMarkers({ fitBounds = false } = {}) {
    // En pasos 1, 2 y 3 no filtramos ni volcamos colectivos/subte/tren sobre el mapa.
    globalThis._directionsActiveTransit = null;
    if (typeof scheduleRenderMarkers === 'function') {
        scheduleRenderMarkers(50, { force: true });
    }

    const layer = getDirectionsLayer();
    if (!layer) return;
    layer.clearLayers();

    const points = [];
    const { origin, destination } = directionsState;

    if (origin && destination && typeof L?.polyline === 'function') {
        L.polyline([[origin.lat, origin.lon], [destination.lat, destination.lon]], {
            color: '#818cf8',
            weight: 3,
            dashArray: '6, 8',
            opacity: 0.7
        }).addTo(layer);
    }

    if (origin && typeof L?.marker === 'function') {
        points.push([origin.lat, origin.lon]);
        if (Number.isFinite(origin.accuracy) && origin.accuracy > 180 && origin.accuracy <= 5000 && typeof L?.circle === 'function') {
            L.circle([origin.lat, origin.lon], {
                radius: origin.accuracy,
                interactive: false,
                color: '#6366f1',
                weight: 1.5,
                dashArray: '6, 6',
                opacity: 0.65,
                fillColor: '#6366f1',
                fillOpacity: 0.1
            }).addTo(layer);
        }
        createDraggableDirectionsPin(origin.lat, origin.lon, 'origin', origin.label).addTo(layer);
    }

    if (destination && typeof L?.marker === 'function') {
        points.push([destination.lat, destination.lon]);
        createDraggableDirectionsPin(destination.lat, destination.lon, 'destination', destination.label).addTo(layer);
    }

    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (fitBounds && mapInstance && points.length >= 2 && typeof L?.latLngBounds === 'function') {
        try {
            mapInstance.fitBounds(L.latLngBounds(points), getMapFitPadding());
        } catch {}
    }
}


function drawDirectionsApproxArea(lat, lon, accuracy) {
    const layer = getDirectionsLayer();
    if (!layer || !Number.isFinite(lat) || !Number.isFinite(lon) || typeof L?.circle !== 'function') return;
    const radius = Math.min(5000, Math.max(250, Number(accuracy) || 1000));
    layer.clearLayers();
    L.circle([lat, lon], {
        radius,
        interactive: false,
        color: '#f59e0b',
        weight: 1.5,
        dashArray: '6, 6',
        opacity: 0.75,
        fillColor: '#f59e0b',
        fillOpacity: 0.08
    }).addTo(layer);
}

function applyMapPickedPoint(field, lat, lon, { fromDrag = false } = {}) {
    if (typeof clearDirectionsAutoAdvance === 'function') clearDirectionsAutoAdvance();
    const defaultLabel = field === 'origin'
        ? `Salida marcada (${lat.toFixed(4)}, ${lon.toFixed(4)})`
        : `Destino marcado (${lat.toFixed(4)}, ${lon.toFixed(4)})`;

    if (field === 'origin') {
        cancelOriginGpsLocate();
        directionsState.originManualEdited = true;
        directionsState.origin = { lat, lon, label: defaultLabel, isUserLocation: false };
        setFieldStatus('origin', fromDrag ? 'Punto ajustado' : 'Punto elegido', 'success');
        // Guardar como ubicación conocida para conveniencia
        try {
            if (globalThis.cache) {
                globalThis.cache.userLocation = { lat, lon, timestamp: Date.now() };
            }
            if (typeof persistUserLocation === 'function') {
                persistUserLocation({ lat, lon, timestamp: Date.now() });
            }
        } catch {}
    } else {
        directionsState.destination = { lat, lon, label: defaultLabel };
        setFieldStatus('destination', fromDrag ? 'Punto ajustado' : 'Punto elegido', 'success');
    }

    renderDirectionsInputs();
    drawDirectionsPreviewMarkers();
    syncDirectionsStepperUI();
    reverseGeocodePoint(lat, lon, field);
}

function attachInteractiveMapPick(field) {
    stopDirectionsMapPick();
    if (!directionsState.isOpen) return;
    if (field !== 'origin' && field !== 'destination') return;

    directionsState.mapPickField = field;
    document.body?.classList?.add('is-picking-directions');
    updateDirectionsMapBanner();

    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!mapInstance || typeof mapInstance.on !== 'function') return;

    directionsState.mapPickHandler = (e) => {
        if (!directionsState.isOpen) return;
        if (directionsState.step !== field) return;
        if (!e?.latlng) return;
        applyMapPickedPoint(field, e.latlng.lat, e.latlng.lng);
    };

    mapInstance.on('click', directionsState.mapPickHandler);
}


// ─── Selección de punto en el mapa ───────────────────────────────────────────

function startDirectionsMapPick(field = 'destination') {
    if (typeof clearDirectionsAutoAdvance === 'function') clearDirectionsAutoAdvance();
    directionsState.mapPickExplicit = true;
    if (directionsState.step !== field && (field === 'origin' || (field === 'destination' && directionsState.origin))) {
        directionsState.step = field;
    }
    attachInteractiveMapPick(field);
    syncDirectionsStepperUI();

    // En mobile, contraer la hoja para dejar ver el mapa al elegir el punto.
    if (isMobileSheetViewport() && typeof setSheetState === 'function') {
        setSheetState('peek', { silent: true });
        updateDirectionsMapBanner();
    }
}

function stopDirectionsMapPick() {
    if (directionsState.mapPickHandler && typeof map !== 'undefined' && map && typeof map.off === 'function') {
        map.off('click', directionsState.mapPickHandler);
    }
    directionsState.mapPickHandler = null;
    directionsState.mapPickField = null;
    document.body?.classList?.remove('is-picking-directions');
}


// ─── Dibujo en el mapa con Leaflet ──────────────────────────────────────────

// Extrae los identificadores de líneas de la ruta activa para filtrar el mapa en tiempo real.
// Devuelve { busLines, busLineDirections, busLinesWithoutDirection, subteLines, trainLines, hasBike, ... }
function getActiveRouteTransitIds(route, allRoutes) {
    const busLines = new Set();
    const busLineDirections = new Map();
    const busLinesWithoutDirection = new Set();
    const busLineBranches = new Map();
    const subteLines = new Set();
    const trainLines = new Set();
    const bikeStationIds = new Set();
    const bikeRouteCoords = [];
    let hasBike = false;
    const hideSubteLayers = route?.type === 'subte';
    const hideTrainLayers = route?.type === 'train';

    // Si se seleccionó una ruta específica con transporte, priorizar esa ruta; si es caminata, mostrar todos los transportes sugeridos
    const targetRoutes = (route && route.type !== 'walk') ? [route] : (allRoutes || [route]).filter(Boolean);
    for (const r of targetRoutes) {
        if (r.type === 'bike') hasBike = true;
        for (const leg of (r.legs || [])) {
            if (leg.mode === 'bike') {
                if (Array.isArray(leg.coords)) bikeRouteCoords.push(leg.coords);
                (leg.stops || []).forEach(stop => {
                    if (stop.id !== undefined && stop.id !== null) bikeStationIds.add(String(stop.id));
                });
            } else if (leg.mode === 'bus' && leg.lineName) {
                const short = leg.lineName.replace(/Línea\s*/i, '').trim();
                const parts = typeof parseBusLineParts === 'function'
                    ? parseBusLineParts(short)
                    : { base: short.replace(/[^0-9]/g, '') || short, branch: short.replace(/^[0-9]+/, '').trim().toUpperCase() };
                const base = parts.base || short.replace(/[^0-9]/g, '') || short;
                busLines.add(base);
                busLines.add(short);
                if (parts.branch) {
                    if (!busLineBranches.has(base)) busLineBranches.set(base, new Set());
                    busLineBranches.get(base).add(parts.branch);
                }
                const rawDir = leg.directionId;
                const hasDir = rawDir !== null && rawDir !== undefined && rawDir !== '' && Number.isFinite(Number(rawDir));
                if (hasDir) {
                    const dirNum = Number(rawDir);
                    for (const key of [base, short]) {
                        if (!busLineDirections.has(key)) busLineDirections.set(key, new Set());
                        busLineDirections.get(key).add(dirNum);
                    }
                } else {
                    busLinesWithoutDirection.add(base);
                    busLinesWithoutDirection.add(short);
                }
            } else if (leg.mode === 'subte' && leg.lineName) {
                const sShort = leg.lineName.replace(/Línea\s*/i, '').trim();
                subteLines.add(sShort);
                subteLines.add(`Linea${sShort}`);
            } else if (leg.mode === 'train' && leg.lineName) {
                const tName = leg.lineName.trim();
                trainLines.add(tName);
                if (leg.lineId) trainLines.add(String(leg.lineId));
                const clean = tName.toLowerCase().replace(/^tren\s*/, '');
                trainLines.add(clean);
            }
        }
    }
    return {
        busLines,
        busLineDirections,
        busLinesWithoutDirection,
        busLineBranches,
        subteLines,
        trainLines,
        hasBike,
        bikeStationIds,
        bikeRouteCoords,
        hideSubteLayers,
        hideTrainLayers
    };
}

// Construye el HTML del horario en tiempo real para una estación de subte/tren.
function buildStationScheduleHtml(mode, stationName, stationId, lineId) {
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    let rows = [];

    if (mode === 'subte') {
        const byBaseStop = globalThis.cache?.subteForecastByBaseStop || {};
        const byName = globalThis.cache?.subteForecastByName || {};
        const baseId = stationId ? String(stationId).replace(/-[^-]*$/, '') : null;
        const arrivals = (baseId && byBaseStop[baseId]) || byName[typeof normalizeText === 'function' ? normalizeText(stationName) : stationName.toLowerCase()] || [];
        const nowTs = Math.floor(Date.now() / 1000);
        rows = arrivals
            .filter(a => !lineId || a.routeId?.includes(lineId) || a.routeShort?.includes(lineId))
            .slice(0, 5)
            .map(a => {
                const eta = a.arrivalTime - nowTs;
                const etaText = eta <= 0 ? 'Ahora' : eta < 60 ? `${eta}s` : `${Math.round(eta / 60)} min`;
                return `<div style="display:flex;justify-content:space-between;gap:12px;font-size:11px;padding:2px 0">
                    <span style="color:#cbd5e1">${safeHtml(a.destination || '-')}</span>
                    <span style="color:#fbbf24;font-weight:700">${etaText}</span>
                </div>`;
            });
    } else if (mode === 'train') {
        const arrivalsByStation = globalThis.cache?.trainArrivalsByStation || {};
        const normName = typeof normalizeText === 'function' ? normalizeText(stationName) : stationName.toLowerCase();
        let data = (stationId && arrivalsByStation[stationId]?.data) || arrivalsByStation[stationName]?.data;
        if (!data) {
            for (const [k, v] of Object.entries(arrivalsByStation)) {
                if (typeof normalizeText === 'function' && normalizeText(k).includes(normName)) {
                    data = v.data;
                    break;
                }
            }
        }
        const arrivals = Array.isArray(data?.arrivals) ? data.arrivals : [];
        const nowTs = Math.floor(Date.now() / 1000);
        rows = arrivals.slice(0, 5).map(a => {
            const estimatedTs = Number(a.estimatedArrivalTs);
            const eta = Number.isFinite(estimatedTs) && estimatedTs > 0
                ? estimatedTs - nowTs
                : Number(a.etaSeconds);
            const etaText = !Number.isFinite(eta) || eta < 0 ? '-'
                : eta <= 0 ? 'Ahora' : eta < 60 ? `${eta}s` : `${Math.round(eta / 60)} min`;
            return `<div style="display:flex;justify-content:space-between;gap:12px;font-size:11px;padding:2px 0">
                <span style="color:#cbd5e1">${safeHtml(a.destino || '-')}</span>
                <span style="color:#fbbf24;font-weight:700">${etaText}</span>
            </div>`;
        });
    }

    const scheduleSection = rows.length > 0
        ? `<div style="margin-top:6px;border-top:1px solid rgba(255,255,255,0.12);padding-top:5px">${rows.join('')}</div>`
        : `<div style="margin-top:5px;font-size:10px;color:#94a3b8">Sin arribos en tiempo real en este momento</div>`;

    return `
        <div style="font-size:12px;font-weight:700;color:#f1f5f9;margin-bottom:2px">${safeHtml(stationName)}</div>
        ${scheduleSection}
    `;
}

function getPolylineMidpoint(coords) {
    if (!Array.isArray(coords) || coords.length === 0) return null;
    if (coords.length === 1) return coords[0];
    let total = 0;
    const segs = [];
    for (let i = 1; i < coords.length; i += 1) {
        const d = haversineMeters(Number(coords[i - 1][0]), Number(coords[i - 1][1]), Number(coords[i][0]), Number(coords[i][1]));
        segs.push(d);
        total += d;
    }
    if (total <= 0) return coords[Math.floor(coords.length / 2)];
    let target = total / 2;
    for (let i = 0; i < segs.length; i += 1) {
        if (target <= segs[i] && segs[i] > 0) {
            const frac = target / segs[i];
            return [
                Number(coords[i][0]) + (Number(coords[i + 1][0]) - Number(coords[i][0])) * frac,
                Number(coords[i][1]) + (Number(coords[i + 1][1]) - Number(coords[i][1])) * frac
            ];
        }
        target -= segs[i];
    }
    return coords[Math.floor(coords.length / 2)];
}

function getDirectionsLiveOverlayLayer() {
    const baseLayer = getDirectionsLayer();
    if (!baseLayer) return null;
    if (typeof L?.layerGroup === 'function') {
        if (!directionsState.liveOverlayLayer) {
            directionsState.liveOverlayLayer = L.layerGroup().addTo(baseLayer);
        } else if (typeof baseLayer.hasLayer === 'function' && !baseLayer.hasLayer(directionsState.liveOverlayLayer)) {
            directionsState.liveOverlayLayer.addTo(baseLayer);
        }
        return directionsState.liveOverlayLayer;
    }
    return baseLayer;
}

// Actualiza solo los elementos en tiempo real sobre el mapa (línea bondi-vos + distancia, pulso y ETA vivo de subte/tren).
function renderDirectionsLiveOverlay(route) {
    const liveLayer = getDirectionsLiveOverlayLayer();
    if (!liveLayer) return;
    if (liveLayer !== getDirectionsLayer() && typeof liveLayer.clearLayers === 'function') {
        liveLayer.clearLayers();
    }
    if (!route || !Array.isArray(route.legs)) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fmtDist = typeof formatDistanceText === 'function'
        ? formatDistanceText
        : m => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
    const routeTiming = computeRouteDepartureTiming(route, Date.now());
    route._timing = routeTiming;

    const firstBusLeg = route.legs.find(leg => leg && leg.mode === 'bus');
    const tv = routeTiming?.trackedVehicle;
    const origin = directionsState.origin;

    // Colectivo en vivo: recorrido de aproximación + línea directa entre vos y el bondi + distancia/ETA
    if (firstBusLeg && tv && Number.isFinite(tv.lat) && Number.isFinite(tv.lon)) {
        const busColor = firstBusLeg.color || '#f59e0b';
        if (typeof L?.polyline === 'function') {
            let approachSegment = null;
            if (Array.isArray(firstBusLeg.approachCoords) && firstBusLeg.approachCoords.length >= 2) {
                let bestIdx = 0;
                let bestDist = Infinity;
                for (let i = 0; i < firstBusLeg.approachCoords.length; i += 1) {
                    const pt = firstBusLeg.approachCoords[i];
                    const d = haversineMeters(tv.lat, tv.lon, Number(pt[0]), Number(pt[1]));
                    if (d < bestDist) {
                        bestDist = d;
                        bestIdx = i;
                    }
                }
                approachSegment = [[tv.lat, tv.lon], ...firstBusLeg.approachCoords.slice(bestIdx)];
            } else if (Number.isFinite(tv.boardLat) && Number.isFinite(tv.boardLon)) {
                approachSegment = [[tv.lat, tv.lon], [tv.boardLat, tv.boardLon]];
            }
            if (approachSegment && approachSegment.length >= 2) {
                L.polyline(approachSegment, {
                    color: busColor,
                    weight: 4.5,
                    dashArray: '5, 7',
                    lineCap: 'round',
                    opacity: 0.85,
                    interactive: false
                }).addTo(liveLayer);
            }

            if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lon)) {
                const busUserCoords = [[origin.lat, origin.lon], [tv.lat, tv.lon]];
                L.polyline(busUserCoords, {
                    color: '#4f46e5',
                    weight: 3,
                    dashArray: '6, 6',
                    lineCap: 'round',
                    opacity: 0.85,
                    interactive: false,
                    className: 'dir-bus-user-line'
                }).addTo(liveLayer);

                if (typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                    const distToUser = Math.round(haversineMeters(origin.lat, origin.lon, tv.lat, tv.lon));
                    const distAlong = Number.isFinite(tv.remainingMeters) ? tv.remainingMeters : distToUser;
                    const etaShort = Number.isFinite(tv.etaMin)
                        ? (tv.etaMin <= 0 ? 'Llegando' : `~${tv.etaMin} min`)
                        : '';
                    const mid = [(origin.lat + tv.lat) / 2, (origin.lon + tv.lon) / 2];
                    const labelParts = [`A ${fmtDist(distAlong)}`];
                    if (etaShort) labelParts.push(etaShort);
                    L.marker(mid, {
                        interactive: false,
                        zIndexOffset: 520,
                        icon: L.divIcon({
                            className: 'dir-live-pill-wrap',
                            html: `<div class="dir-live-pill dir-live-pill-bus"><span class="dir-live-dot" aria-hidden="true"></span><span>🚌 ${safeHtml(labelParts.join(' · '))}</span></div>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, 0]
                        })
                    }).addTo(liveLayer);
                }
            }
        }

        // Pulso sobre el colectivo seguido para identificarlo al instante
        if (typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            L.marker([tv.lat, tv.lon], {
                interactive: false,
                zIndexOffset: 490,
                icon: L.divIcon({
                    className: 'dir-bus-target-wrap',
                    html: `<span class="dir-bus-target-pulse" style="--bus-pulse-color:${safeHtml(busColor)}"></span>`,
                    iconSize: [44, 44],
                    iconAnchor: [22, 22]
                })
            }).addTo(liveLayer);
        }
    }

    // Subte o Tren en vivo: etiqueta permanente sobre la estación donde subís mostrando cuándo viene
    const firstRailLeg = route.legs.find(leg => leg && (leg.mode === 'subte' || leg.mode === 'train'));
    if (firstRailLeg && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
        const boardStop = firstRailLeg.stops?.find(s => s.role === 'board') || firstRailLeg.stops?.[0];
        if (boardStop && Number.isFinite(boardStop.lat) && Number.isFinite(boardStop.lon)
            && routeTiming?.source === 'live' && routeTiming?.nextLabel) {
            const railIcon = firstRailLeg.mode === 'subte' ? '🚇' : '🚆';
            const etaText = routeTiming.nextLabel.toLowerCase() === 'ahora'
                ? 'Llegando ahora'
                : `Viene en ${routeTiming.nextLabel}`;
            L.marker([boardStop.lat, boardStop.lon], {
                interactive: false,
                zIndexOffset: 540,
                icon: L.divIcon({
                    className: 'dir-live-pill-wrap',
                    html: `<div class="dir-live-pill dir-live-pill-eta"><span class="dir-live-dot" aria-hidden="true"></span><span>${railIcon} ${safeHtml(etaText)}</span></div>`,
                    iconSize: [0, 0],
                    iconAnchor: [0, 34]
                })
            }).addTo(liveLayer);
        }
    }

    return routeTiming;
}

function drawDirectionsRoute(route, { fitBounds = true } = {}) {
    const layer = getDirectionsLayer();
    if (!layer) return;
    directionsState.liveOverlayLayer = null;
    layer.clearLayers();

    if (!route || !Array.isArray(route.legs)) {
        // Sin ruta activa: restaurar renderizado completo del mapa
        globalThis._directionsActiveTransit = null;
        if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });
        return;
    }

    // Guardar los identificadores de la ruta activa para que renderMarkers pueda filtrar
    globalThis._directionsActiveTransit = getActiveRouteTransitIds(route, directionsState.routes);
    if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fmtDist = typeof formatDistanceText === 'function'
        ? formatDistanceText
        : m => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
    const allLatLngs = [];

    // 1. Dibujar piernas de ruta
    route.legs.forEach(leg => {
        const coords = leg.coords || [];
        if (coords.length < 2) return;

        coords.forEach(pt => allLatLngs.push(pt));

        if (leg.mode === 'walk') {
            L.polyline(coords, {
                color: '#64748b',
                weight: 4,
                dashArray: '6, 8',
                lineJoin: 'round',
                lineCap: 'round',
                opacity: 0.9
            }).addTo(layer);
        } else {
            // Transit leg (subte, train, bus, bike)
            const color = leg.color || '#4f46e5';

            // Colectivo: dibujar también el recorrido previo hacia tu parada para ver de dónde viene el bondi
            if (leg.mode === 'bus' && Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2) {
                L.polyline(leg.approachCoords, {
                    color,
                    weight: 3.5,
                    dashArray: '4, 7',
                    lineCap: 'round',
                    opacity: 0.35,
                    interactive: false
                }).addTo(layer);
            }

            // Ecobici: resaltar el camino sobre la bicisenda con halo de contraste + etiqueta
            if (leg.mode === 'bike') {
                L.polyline(coords, {
                    color: '#ffffff',
                    weight: 10,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.9,
                    interactive: false
                }).addTo(layer);
                L.polyline(coords, {
                    color: '#10b981',
                    weight: 6,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.98
                }).addTo(layer);
                const mid = getPolylineMidpoint(coords);
                if (mid && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                    const distLabel = Number.isFinite(leg.distanceMeters) ? ` · ${fmtDist(leg.distanceMeters)}` : '';
                    L.marker(mid, {
                        interactive: false,
                        zIndexOffset: 480,
                        icon: L.divIcon({
                            className: 'dir-live-pill-wrap',
                            html: `<div class="dir-live-pill dir-live-pill-bike"><span>🚲 Bicisenda${safeHtml(distLabel)}</span></div>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, 0]
                        })
                    }).addTo(layer);
                }
            } else {
                L.polyline(coords, {
                    color,
                    weight: 6,
                    opacity: 0.95
                }).addTo(layer);
            }

            // Paradas de colectivo o estaciones Ecobici
            if (Array.isArray(leg.stops) && leg.mode !== 'subte' && leg.mode !== 'train') {
                leg.stops.forEach(st => {
                    const isBoard = st.role === 'board';
                    const isAlight = st.role === 'alight';
                    const isEndpoint = isBoard || isAlight;
                    const isWaypoint = st.role === 'waypoint';
                    const marker = L.circleMarker([st.lat, st.lon], {
                        radius: isEndpoint ? 7 : (isWaypoint ? 4 : 4.5),
                        fillColor: isEndpoint ? '#ffffff' : (isWaypoint ? color : '#ffffff'),
                        color,
                        weight: isEndpoint ? 3 : (isWaypoint ? 1.5 : 2),
                        fillOpacity: isWaypoint ? 0.7 : 1,
                        opacity: isWaypoint ? 0.8 : 1
                    }).addTo(layer);
                    let label;
                    if (leg.mode === 'bus') {
                        label = isBoard
                            ? `<b>Subís acá:</b> ${safeHtml(st.name)}`
                            : (isAlight ? `<b>Bajás acá:</b> ${safeHtml(st.name)}` : `<b>Parada:</b> ${safeHtml(st.name)}`);
                    } else if (leg.mode === 'bike') {
                        label = isBoard
                            ? `<b>Retirás bici:</b> ${safeHtml(st.name)}`
                            : (isAlight ? `<b>Devolvés bici:</b> ${safeHtml(st.name)}` : `Estación Ecobici ${safeHtml(st.name)}`);
                    } else {
                        label = `<b>Estación ${safeHtml(st.name)}</b>`;
                    }
                    marker.bindTooltip(label, { direction: 'top', offset: [0, -6] });
                });
            }

            // ── Estaciones de subte/tren con horarios en tiempo real ────────────────
            if ((leg.mode === 'subte' || leg.mode === 'train') && Array.isArray(leg.stops)) {
                const useCompactWaypoints = leg.stops.length > 5 && typeof L?.circleMarker === 'function';
                leg.stops.forEach(st => {
                    const lineId = leg.mode === 'subte'
                        ? (leg.lineName || '').replace(/Línea\s*/i, '').trim()
                        : null;
                    const isEndpoint = st.role === 'board' || st.role === 'alight';
                    if (useCompactWaypoints && !isEndpoint) {
                        const dotMarker = L.circleMarker([st.lat, st.lon], {
                            radius: 4.5,
                            fillColor: '#ffffff',
                            color,
                            weight: 2.5,
                            fillOpacity: 1,
                            opacity: 0.95
                        }).addTo(layer);
                        dotMarker.bindTooltip(
                            () => buildStationScheduleHtml(leg.mode, st.name, st.id, lineId),
                            { className: 'tooltip-dark directions-station-tooltip', direction: 'top', offset: [0, -8], sticky: false }
                        );
                        return;
                    }
                    const baseIconSpec = typeof getMarkerIconSpec === 'function'
                        ? getMarkerIconSpec(leg.mode, st.name, color, st)
                        : null;
                    const stationIcon = baseIconSpec && typeof buildMarkerIcon === 'function'
                        ? buildMarkerIcon(leg.mode, st.name, color, { ...baseIconSpec, dot: false })
                        : L.divIcon({
                            className: '',
                            html: `<div class="marker-container"><div class="vehicle-label">${safeHtml(st.name)}</div></div>`,
                            iconSize: [36, 24],
                            iconAnchor: [18, 12]
                        });
                    const stationMarker = L.marker([st.lat, st.lon], {
                        icon: stationIcon,
                        zIndexOffset: isEndpoint ? 140 : 100
                    }).addTo(layer);
                    stationMarker.bindTooltip(
                        () => buildStationScheduleHtml(leg.mode, st.name, st.id, lineId),
                        { className: 'tooltip-dark directions-station-tooltip', direction: 'top', offset: [0, -12], sticky: false }
                    );
                });
            }
        }
    });

    // 2. Marcador Origen ("Vos")
    const origin = directionsState.origin;
    if (origin) {
        allLatLngs.push([origin.lat, origin.lon]);
        const originMarker = L.marker([origin.lat, origin.lon], {
            zIndexOffset: 500,
            icon: L.divIcon({
                className: 'directions-pin-origin',
                html: '<div style="background:#10b981; color:#fff; font-weight:800; font-size:12px; width:28px; height:28px; border-radius:50%; display:grid; place-items:center; box-shadow:0 2px 8px rgba(16,185,129,0.45); border:2.5px solid #fff;">A</div>',
                iconSize: [28, 28],
                iconAnchor: [14, 14]
            })
        }).addTo(layer);
        originMarker.bindTooltip(`<b>Vos:</b> ${safeHtml(origin.label || 'Tu ubicación')}`, { direction: 'top', offset: [0, -14] });
    }

    // 3. Marcador Destino (B)
    const dest = directionsState.destination;
    if (dest) {
        allLatLngs.push([dest.lat, dest.lon]);
        const destMarker = L.marker([dest.lat, dest.lon], {
            zIndexOffset: 500,
            icon: L.divIcon({
                className: 'directions-pin-dest',
                html: '<div style="background:#e11d48; color:#fff; font-weight:800; font-size:12px; width:28px; height:28px; border-radius:50%; display:grid; place-items:center; box-shadow:0 2px 8px rgba(225,29,72,0.4); border:2.5px solid #fff;">B</div>',
                iconSize: [28, 28],
                iconAnchor: [14, 14]
            })
        }).addTo(layer);
        destMarker.bindTooltip(`<b>Destino:</b> ${safeHtml(dest.label || 'Llegada')}`, { direction: 'top', offset: [0, -14] });
    }

    // 3b. Capa en vivo (línea bondi-vos + distancia + aproximación / ETA en estación de subte o tren)
    const routeTiming = renderDirectionsLiveOverlay(route);

    // 4. Ajustar vista del mapa: si viene un colectivo cerca, enfocamos colectivo + parada + origen;
    // si no, encuadramos todo el trayecto A -> B.
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (fitBounds && mapInstance && allLatLngs.length > 0) {
        const focusPoints = getBusApproachFocusPoints(route, routeTiming);
        try {
            if (focusPoints && isTrackedBusNearForFocus(routeTiming)) {
                const bounds = L.latLngBounds(focusPoints);
                mapInstance.fitBounds(bounds, { ...getMapFitPadding(), maxZoom: 16 });
            } else {
                const bounds = L.latLngBounds(allLatLngs);
                mapInstance.fitBounds(bounds, getMapFitPadding());
            }
        } catch {}
    }
}

function getBusApproachFocusPoints(route, timing) {
    const tv = timing?.trackedVehicle;
    if (!tv || !Number.isFinite(tv.lat) || !Number.isFinite(tv.lon)) return null;
    const points = [[tv.lat, tv.lon]];
    if (directionsState.origin && Number.isFinite(directionsState.origin.lat) && Number.isFinite(directionsState.origin.lon)) {
        points.push([directionsState.origin.lat, directionsState.origin.lon]);
    }
    if (Number.isFinite(tv.boardLat) && Number.isFinite(tv.boardLon)) {
        points.push([tv.boardLat, tv.boardLon]);
    }
    return points.length >= 2 ? points : null;
}

function focusDirectionsBusAndOrigin(routeIndex) {
    const idx = Number.isInteger(routeIndex) ? routeIndex : directionsState.selectedRouteIndex;
    const route = Number.isInteger(idx) ? directionsState.routes[idx] : null;
    if (!route) return false;
    if (directionsState.selectedRouteIndex !== idx || directionsState.step !== 'route') {
        selectDirectionsRoute(idx);
    }
    const timing = computeRouteDepartureTiming(route, Date.now());
    route._timing = timing;
    const points = getBusApproachFocusPoints(route, timing);
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!points || !mapInstance) return false;
    if (typeof setSheetState === 'function' && window.innerWidth < 768) {
        setSheetState('peek');
    }
    try {
        const bounds = L.latLngBounds(points);
        mapInstance.fitBounds(bounds, { ...getMapFitPadding(), maxZoom: 16 });
        return true;
    } catch {
        return false;
    }
}

function focusDirectionsFullRoute() {
    const route = Number.isInteger(directionsState.selectedRouteIndex)
        ? directionsState.routes[directionsState.selectedRouteIndex]
        : null;
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!route || !mapInstance) return false;
    const pts = [];
    for (const leg of (route.legs || [])) {
        for (const pt of (leg.coords || [])) pts.push(pt);
    }
    if (directionsState.origin) pts.push([directionsState.origin.lat, directionsState.origin.lon]);
    if (directionsState.destination) pts.push([directionsState.destination.lat, directionsState.destination.lon]);
    if (pts.length === 0) return false;
    if (typeof setSheetState === 'function' && window.innerWidth < 768) {
        setSheetState('peek');
    }
    try {
        mapInstance.fitBounds(L.latLngBounds(pts), getMapFitPadding());
        return true;
    } catch {
        return false;
    }
}

Object.assign(globalThis, { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute });
export { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute };
