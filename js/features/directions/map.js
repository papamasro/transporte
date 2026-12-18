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
        if (directionsState.mapPickField !== field) return;
        if (!e?.latlng) return;
        applyMapPickedPoint(field, e.latlng.lat, e.latlng.lng);
        stopDirectionsMapPick();
        directionsState.mapPickExplicit = false;
        if (directionsState.origin && directionsState.destination && typeof calculateDirectionsRoutes === 'function') {
            calculateDirectionsRoutes();
        }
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
// Incluye dirección, ramal, contexto geométrico de cada tramo y las unidades próximas verificadas.
function getActiveRouteTransitIds(route, allRoutes, routeTiming = null) {
    const busLines = new Set();
    const busLineDirections = new Map();
    const busLinesWithoutDirection = new Set();
    const busLineBranches = new Map();
    const strictBranchLines = new Set();
    const busLegContexts = [];
    const trackedBusKeys = new Set(
        (Array.isArray(routeTiming?.trackedVehicles) ? routeTiming.trackedVehicles : [])
            .map(v => v?.vehicleKey)
            .filter(Boolean)
    );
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
                if (Array.isArray(leg.validBranches) && leg.validBranches.length > 0) {
                    if (!busLineBranches.has(base)) busLineBranches.set(base, new Set());
                    for (const item of leg.validBranches) {
                        const rawLine = typeof item === 'string' ? item : String(item?.line || '').trim();
                        const parsedBranch = typeof parseBusLineParts === 'function'
                            ? parseBusLineParts(rawLine)
                            : { base, branch: String(item?.branch || '').trim().toUpperCase() };
                        const branchCode = parsedBranch.branch || (typeof item === 'object' ? String(item?.branch || '').trim().toUpperCase() : '');
                        if (rawLine) busLines.add(rawLine);
                        if (branchCode) {
                            busLineBranches.get(base).add(branchCode);
                            strictBranchLines.add(base);
                        }
                    }
                }
                const rawDir = leg.directionId;
                const hasDir = rawDir !== null && rawDir !== undefined && rawDir !== '' && Number.isFinite(Number(rawDir));
                const dirNum = hasDir ? Number(rawDir) : null;
                if (hasDir) {
                    for (const key of [base, short]) {
                        if (!busLineDirections.has(key)) busLineDirections.set(key, new Set());
                        busLineDirections.get(key).add(dirNum);
                    }
                } else {
                    busLinesWithoutDirection.add(base);
                    busLinesWithoutDirection.add(short);
                }

                const corridorCoords = [];
                if (Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2) {
                    for (const pt of leg.approachCoords) corridorCoords.push(pt);
                }
                if (Array.isArray(leg.coords) && leg.coords.length >= 2) {
                    for (const pt of leg.coords) {
                        const prev = corridorCoords[corridorCoords.length - 1];
                        if (!prev || haversineMeters(Number(prev[0]), Number(prev[1]), Number(pt[0]), Number(pt[1])) >= 2) {
                            corridorCoords.push(pt);
                        }
                    }
                }
                const boardStop = leg.stops?.find(s => s.role === 'board') || leg.stops?.[0];
                const boardLat = Number(boardStop?.lat ?? leg.coords?.[0]?.[0]);
                const boardLon = Number(boardStop?.lon ?? leg.coords?.[0]?.[1]);
                busLegContexts.push({
                    base,
                    short,
                    branch: parts.branch || '',
                    directionId: dirNum,
                    headsign: leg.headsign || '',
                    boardLat: Number.isFinite(boardLat) ? boardLat : null,
                    boardLon: Number.isFinite(boardLon) ? boardLon : null,
                    corridorCoords: corridorCoords.length >= 2 ? corridorCoords : null
                });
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
        strictBranchLines,
        busLegContexts,
        trackedBusKeys,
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

function buildBusApproachSegment(approachCoords, tvLat, tvLon, boardLat, boardLon) {
    if (Array.isArray(approachCoords) && approachCoords.length >= 2) {
        let seg = null;
        if (typeof projectPointOntoPolyline === 'function') {
            const proj = projectPointOntoPolyline(approachCoords, tvLat, tvLon);
            if (proj && Number.isInteger(proj.segmentIndex)
                && Number.isFinite(proj.projLat) && Number.isFinite(proj.projLon)) {
                seg = [[tvLat, tvLon]];
                if (haversineMeters(tvLat, tvLon, proj.projLat, proj.projLon) > 8) {
                    seg.push([proj.projLat, proj.projLon]);
                }
                for (let i = proj.segmentIndex + 1; i < approachCoords.length; i += 1) {
                    const pt = approachCoords[i];
                    const prev = seg[seg.length - 1];
                    if (haversineMeters(Number(prev[0]), Number(prev[1]), Number(pt[0]), Number(pt[1])) >= 2) {
                        seg.push(pt);
                    }
                }
            }
        }
        if (!seg) {
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < approachCoords.length; i += 1) {
                const pt = approachCoords[i];
                const d = haversineMeters(tvLat, tvLon, Number(pt[0]), Number(pt[1]));
                if (d < bestDist) {
                    bestDist = d;
                    bestIdx = i;
                }
            }
            let startIdx = bestIdx;
            if (startIdx + 1 < approachCoords.length) {
                const curPt = approachCoords[startIdx];
                const nextPt = approachCoords[startIdx + 1];
                const dBusToNext = haversineMeters(tvLat, tvLon, Number(nextPt[0]), Number(nextPt[1]));
                const dCurToNext = haversineMeters(Number(curPt[0]), Number(curPt[1]), Number(nextPt[0]), Number(nextPt[1]));
                if (dBusToNext < dCurToNext) startIdx += 1;
            }
            seg = [[tvLat, tvLon], ...approachCoords.slice(startIdx)];
        }
        const last = seg[seg.length - 1];
        if (Number.isFinite(boardLat) && Number.isFinite(boardLon)
            && haversineMeters(Number(last[0]), Number(last[1]), boardLat, boardLon) > 10) {
            seg.push([boardLat, boardLon]);
        }
        return seg;
    }
    if (Number.isFinite(boardLat) && Number.isFinite(boardLon)) {
        return [[tvLat, tvLon], [boardLat, boardLon]];
    }
    return null;
}

function getSecondaryBusPillAnchor(seg2, tv2, tv1) {
    if (!tv1 || !Number.isFinite(tv1.lat) || !Number.isFinite(tv1.lon)) {
        return { coords: getPolylineMidpoint(seg2) || [tv2.lat, tv2.lon], anchor: [0, 0] };
    }
    const gapBetweenBuses = haversineMeters(tv2.lat, tv2.lon, tv1.lat, tv1.lon);
    if (gapBetweenBuses < 140) {
        return { coords: [tv2.lat, tv2.lon], anchor: [0, 28] };
    }
    if (Array.isArray(seg2) && seg2.length >= 2) {
        let bestIdx = seg2.length - 1;
        let bestDist = Infinity;
        for (let i = 1; i < seg2.length; i += 1) {
            const d = haversineMeters(Number(seg2[i][0]), Number(seg2[i][1]), tv1.lat, tv1.lon);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        const beforeFirst = [...seg2.slice(0, bestIdx), [tv1.lat, tv1.lon]];
        const mid = getPolylineMidpoint(beforeFirst);
        if (mid) return { coords: mid, anchor: [0, 0] };
    }
    return { coords: [(tv2.lat + tv1.lat) / 2, (tv2.lon + tv1.lon) / 2], anchor: [0, 0] };
}

// Actualiza los elementos en tiempo real sobre el mapa:
// - Persona -> parada de subida (línea + distancia y tiempo caminando)
// - Los 2 próximos colectivos -> parada de subida (tramo de aproximación + pulso + distancia y ETA)
// - ETA en vivo sobre estación de subte/tren
function renderDirectionsLiveOverlay(route, precomputedTiming = null) {
    const liveLayer = getDirectionsLiveOverlayLayer();
    if (!liveLayer) return null;
    if (liveLayer !== getDirectionsLayer() && typeof liveLayer.clearLayers === 'function') {
        liveLayer.clearLayers();
    }
    if (!route || !Array.isArray(route.legs)) return null;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fmtDist = typeof formatDistanceText === 'function'
        ? formatDistanceText
        : m => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
    const routeTiming = precomputedTiming || computeRouteDepartureTiming(route, Date.now());
    route._timing = routeTiming;

    // Sincronizar las unidades próximas verificadas con el filtro del mapa cuando refresca el polling
    const trackedList = Array.isArray(routeTiming?.trackedVehicles) && routeTiming.trackedVehicles.length > 0
        ? routeTiming.trackedVehicles.slice(0, 2)
        : (routeTiming?.trackedVehicle ? [routeTiming.trackedVehicle] : []);
    if (globalThis._directionsActiveTransit) {
        const prevKeys = globalThis._directionsActiveTransit.trackedBusKeys;
        const nextKeys = new Set(trackedList.map(v => v?.vehicleKey).filter(Boolean));
        const changed = !prevKeys
            || prevKeys.size !== nextKeys.size
            || [...nextKeys].some(k => !prevKeys.has(k));
        globalThis._directionsActiveTransit.trackedBusKeys = nextKeys;
        if (changed && !precomputedTiming && typeof scheduleRenderMarkers === 'function') {
            scheduleRenderMarkers(50, { force: true });
        }
    }

    const firstBusIdx = route.legs.findIndex(leg => leg && leg.mode === 'bus');
    const firstBusLeg = firstBusIdx >= 0 ? route.legs[firstBusIdx] : null;
    const origin = directionsState.origin;

    if (firstBusLeg) {
        const busColor = firstBusLeg.color || '#f59e0b';
        const boardStop = firstBusLeg.stops?.find(s => s.role === 'board') || firstBusLeg.stops?.[0];
        const boardLat = Number(boardStop?.lat ?? firstBusLeg.coords?.[0]?.[0]);
        const boardLon = Number(boardStop?.lon ?? firstBusLeg.coords?.[0]?.[1]);
        const hasBoardStop = Number.isFinite(boardLat) && Number.isFinite(boardLon);

        // 1. Aro de convergencia en la parada donde subís
        if (hasBoardStop && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            L.marker([boardLat, boardLon], {
                interactive: false,
                zIndexOffset: 470,
                icon: L.divIcon({
                    className: 'dir-board-stop-wrap',
                    html: '<span class="dir-board-stop-ring"></span>',
                    iconSize: [28, 28],
                    iconAnchor: [14, 14]
                })
            }).addTo(liveLayer);
        }

        // 2. Persona -> parada de subida: camino destacado + distancia y tiempo aproximado a pie
        if (hasBoardStop && origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lon)) {
            const accessWalkLeg = firstBusIdx > 0
                ? route.legs.slice(0, firstBusIdx).find(l => l && l.mode === 'walk')
                : null;
            const walkCoords = (Array.isArray(accessWalkLeg?.coords) && accessWalkLeg.coords.length >= 2)
                ? accessWalkLeg.coords
                : [[origin.lat, origin.lon], [boardLat, boardLon]];

            if (typeof L?.polyline === 'function') {
                L.polyline(walkCoords, {
                    color: '#ffffff',
                    weight: 7.5,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.78,
                    interactive: false,
                    className: 'dir-person-stop-halo'
                }).addTo(liveLayer);
                L.polyline(walkCoords, {
                    color: '#4f46e5',
                    weight: 4.5,
                    dashArray: '6, 8',
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.95,
                    interactive: false,
                    className: 'dir-person-stop-line'
                }).addTo(liveLayer);
            }

            if (typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                const directWalkM = Math.round(haversineMeters(origin.lat, origin.lon, boardLat, boardLon));
                const walkMeters = Number(routeTiming?.walkToStopMeters) > 0
                    ? Math.round(Number(routeTiming.walkToStopMeters))
                    : (directWalkM > 0 ? Math.round(directWalkM * 1.25) : 0);
                const walkMin = Number(routeTiming?.walkToStopMin) > 0
                    ? Math.round(Number(routeTiming.walkToStopMin))
                    : (walkMeters < 30 ? 0 : Math.max(1, Math.round(walkMeters / 80)));
                const walkLabel = (walkMin === 0 && walkMeters < 30)
                    ? 'En la parada'
                    : `${fmtDist(walkMeters)} · ~${Math.max(1, walkMin)} min`;
                const walkMid = getPolylineMidpoint(walkCoords) || [(origin.lat + boardLat) / 2, (origin.lon + boardLon) / 2];
                // Separar verticalmente la píldora de caminata respecto del 1º colectivo y del pin A
                let walkAnchorY = 22;
                const firstTv = trackedList[0];
                if (firstTv && Number.isFinite(firstTv.lat) && Number.isFinite(firstTv.lon)) {
                    const firstSeg = buildBusApproachSegment(
                        firstBusLeg.approachCoords,
                        firstTv.lat, firstTv.lon,
                        Number.isFinite(firstTv.boardLat) ? firstTv.boardLat : boardLat,
                        Number.isFinite(firstTv.boardLon) ? firstTv.boardLon : boardLon
                    );
                    const bus1Mid = getPolylineMidpoint(firstSeg) || [firstTv.lat, firstTv.lon];
                    walkAnchorY = walkMid[0] >= bus1Mid[0] ? 24 : -24;
                }

                L.marker(walkMid, {
                    interactive: false,
                    zIndexOffset: 515,
                    icon: L.divIcon({
                        className: 'dir-live-pill-wrap',
                        html: `<div class="dir-live-pill dir-live-pill-walk"><span>🚶 ${safeHtml(walkLabel)}</span></div>`,
                        iconSize: [0, 0],
                        iconAnchor: [0, walkAnchorY]
                    })
                }).addTo(liveLayer);
            }
        }

        // 3. Hasta 2 próximos colectivos -> parada de subida en líneas punteadas (2º primero para que el 1º quede por encima)
        if (trackedList.length === 0) {
            if (Array.isArray(firstBusLeg.approachCoords) && firstBusLeg.approachCoords.length >= 2 && typeof L?.polyline === 'function') {
                // Sin colectivos GPS en vivo: mostrar un anticipo suave del recorrido previo hacia tu parada
                L.polyline(firstBusLeg.approachCoords, {
                    color: busColor,
                    weight: 3.5,
                    dashArray: '4, 8',
                    lineCap: 'round',
                    opacity: 0.32,
                    interactive: false,
                    className: 'dir-bus-approach-preview'
                }).addTo(liveLayer);
            }
            if (hasBoardStop && routeTiming?.source === 'scheduled' && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                const schedClock = routeTiming.scheduledClockText || routeTiming.arrivals?.[0]?.clockText || '';
                if (schedClock) {
                    L.marker([boardLat, boardLon], {
                        interactive: false,
                        zIndexOffset: 525,
                        icon: L.divIcon({
                            className: 'dir-live-pill-wrap',
                            html: `<div class="dir-live-pill dir-live-pill-scheduled"><span>🕒 Prog. ${safeHtml(schedClock)}</span></div>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, -24]
                        })
                    }).addTo(liveLayer);
                }
            }
        }

        const showRank = trackedList.length >= 2;
        for (let idx = trackedList.length - 1; idx >= 0; idx -= 1) {
            const tv = trackedList[idx];
            if (!tv || !Number.isFinite(tv.lat) || !Number.isFinite(tv.lon)) continue;
            const isPrimary = idx === 0;
            const targetBoardLat = Number.isFinite(tv.boardLat) ? tv.boardLat : boardLat;
            const targetBoardLon = Number.isFinite(tv.boardLon) ? tv.boardLon : boardLon;
            const approachSegment = buildBusApproachSegment(
                firstBusLeg.approachCoords,
                tv.lat, tv.lon,
                targetBoardLat, targetBoardLon
            );

            if (approachSegment && approachSegment.length >= 2 && typeof L?.polyline === 'function') {
                // Halo de contraste debajo de la línea punteada para distinguir bien las calles por donde viene
                L.polyline(approachSegment, {
                    color: '#ffffff',
                    weight: isPrimary ? 9 : 7.5,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: isPrimary ? 0.85 : 0.68,
                    interactive: false,
                    className: `dir-bus-stop-halo ${isPrimary ? 'is-primary' : 'is-secondary'}`
                }).addTo(liveLayer);
                L.polyline(approachSegment, {
                    color: busColor,
                    weight: isPrimary ? 5.5 : 4.5,
                    dashArray: isPrimary ? '8, 10' : '4, 10',
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: isPrimary ? 0.98 : 0.84,
                    interactive: false,
                    className: `dir-bus-stop-line ${isPrimary ? 'is-primary' : 'is-secondary'}`
                }).addTo(liveLayer);
            }

            if (typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                const distToStop = Number.isFinite(tv.remainingMeters)
                    ? tv.remainingMeters
                    : (Number.isFinite(targetBoardLat) && Number.isFinite(targetBoardLon)
                        ? Math.round(haversineMeters(tv.lat, tv.lon, targetBoardLat, targetBoardLon))
                        : null);
                const etaShort = Number.isFinite(tv.etaMin)
                    ? (tv.etaMin <= 0 ? 'Llegando' : `~${tv.etaMin} min`)
                    : '';
                const labelParts = [];
                if (showRank) labelParts.push(`${idx + 1}º`);
                if (Number.isFinite(distToStop)) labelParts.push(fmtDist(distToStop));
                if (etaShort) labelParts.push(etaShort);

                const pillAnchor = isPrimary
                    ? { coords: getPolylineMidpoint(approachSegment) || [tv.lat, tv.lon], anchor: [0, 0] }
                    : getSecondaryBusPillAnchor(approachSegment, tv, trackedList[0]);

                if (labelParts.length > 0 && pillAnchor.coords) {
                    L.marker(pillAnchor.coords, {
                        interactive: false,
                        zIndexOffset: isPrimary ? 530 : 510,
                        icon: L.divIcon({
                            className: 'dir-live-pill-wrap',
                            html: `<div class="dir-live-pill dir-live-pill-bus ${isPrimary ? 'is-primary' : 'is-secondary'}" data-bus-rank="${idx + 1}"><span class="dir-live-dot" aria-hidden="true"></span><span>🚌 ${safeHtml(labelParts.join(' · '))}</span></div>`,
                            iconSize: [0, 0],
                            iconAnchor: pillAnchor.anchor
                        })
                    }).addTo(liveLayer);
                }

                // Pulso sobre cada colectivo seguido para identificar los 2 próximos al instante
                const pulseSize = isPrimary ? 44 : 36;
                L.marker([tv.lat, tv.lon], {
                    interactive: false,
                    zIndexOffset: isPrimary ? 495 : 485,
                    icon: L.divIcon({
                        className: 'dir-bus-target-wrap',
                        html: `<span class="dir-bus-target-pulse ${isPrimary ? 'is-primary' : 'is-secondary'}" style="--bus-pulse-color:${safeHtml(busColor)}"></span>`,
                        iconSize: [pulseSize, pulseSize],
                        iconAnchor: [pulseSize / 2, pulseSize / 2]
                    })
                }).addTo(liveLayer);
            }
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

const COMPARE_ROUTE_PALETTE = ['#2563eb', '#dc2626', '#059669', '#9333ea', '#ea580c'];

function buildRouteMapChipText(route) {
    if (!route) return '';
    const dur = Number.isFinite(Number(route.durationMin)) ? `${Math.round(Number(route.durationMin))}'` : '';
    const transitPills = (route.summaryPills || [])
        .filter(p => p && p.icon !== '🚶')
        .map(p => String(p.text || '').replace(/^Línea\s*/i, '').trim())
        .filter(Boolean);
    const shortLine = transitPills.length > 0
        ? transitPills.slice(0, 2).join('→')
        : (route.type === 'walk' ? 'A pie' : (route.type === 'bike' ? 'Bici' : ''));
    return [dur, shortLine].filter(Boolean).join(' · ');
}

function getRouteLabelAnchor(route, offsetRank = 0) {
    const transitLegs = (route?.legs || []).filter(l => l && l.mode !== 'walk' && Array.isArray(l.coords) && l.coords.length >= 2);
    const primaryLeg = transitLegs[0] || (route?.legs || []).find(l => Array.isArray(l?.coords) && l.coords.length >= 2);
    if (!primaryLeg) return null;
    const coords = primaryLeg.coords;
    // Distribuir las etiquetas a lo largo del recorrido (35%, 52%, 68%) para evitar que se tapen entre sí
    const fractions = [0.5, 0.34, 0.66, 0.24, 0.76];
    const frac = fractions[offsetRank % fractions.length];
    const idx = Math.min(coords.length - 1, Math.max(0, Math.floor((coords.length - 1) * frac)));
    return coords[idx] || getPolylineMidpoint(coords);
}

function drawAlternativeDirectionsRoutes(layer, activeRoute, safeHtml, allLatLngs) {
    const allRoutes = Array.isArray(directionsState.routes) ? directionsState.routes : [];
    if (allRoutes.length <= 1 || typeof L?.polyline !== 'function') return;

    const activeIdx = directionsState.selectedRouteIndex;
    const comparedSet = directionsState.comparedRouteIndices instanceof Set ? directionsState.comparedRouteIndices : new Set();
    const filteredEntries = typeof getFilteredDirectionsEntries === 'function'
        ? getFilteredDirectionsEntries()
        : allRoutes.map((r, i) => ({ route: r, index: i }));

    // Primero alternativas atenuadas (top 3 no activas ni fijadas), luego las fijadas en color pleno
    const mutedList = [];
    const pinnedList = [];
    for (const entry of filteredEntries) {
        if (entry.index === activeIdx || entry.route === activeRoute) continue;
        if (comparedSet.has(entry.index)) {
            pinnedList.push(entry);
        } else if (mutedList.length < 3) {
            mutedList.push(entry);
        }
    }
    // También incluir fijadas aunque no pertenezcan al filtro actual
    for (const idx of comparedSet) {
        if (idx === activeIdx || pinnedList.some(p => p.index === idx)) continue;
        const r = allRoutes[idx];
        if (r) pinnedList.push({ route: r, index: idx });
    }

    const drawAlt = ({ route: altRoute, index: altIdx }, isPinned, pinnedOrdinal, totalRank) => {
        const pinColor = isPinned
            ? COMPARE_ROUTE_PALETTE[pinnedOrdinal % COMPARE_ROUTE_PALETTE.length]
            : '#64748b';
        for (const leg of (altRoute.legs || [])) {
            const coords = leg?.coords;
            if (!Array.isArray(coords) || coords.length < 2) continue;
            if (isPinned) coords.forEach(pt => allLatLngs.push(pt));
            const isWalk = leg.mode === 'walk';
            if (isPinned && !isWalk) {
                L.polyline(coords, {
                    color: '#ffffff',
                    weight: 8,
                    opacity: 0.72,
                    interactive: false,
                    className: 'dir-alt-route-halo'
                }).addTo(layer);
            }
            const poly = L.polyline(coords, {
                color: isWalk ? '#94a3b8' : pinColor,
                weight: isWalk ? 3 : (isPinned ? 5 : 4.5),
                dashArray: isWalk ? '5, 7' : undefined,
                opacity: isWalk ? (isPinned ? 0.65 : 0.3) : (isPinned ? 0.9 : 0.42),
                interactive: true,
                className: `dir-alt-route-line${isPinned ? ' is-compared' : ''}`
            }).addTo(layer);
            if (typeof poly.on === 'function') {
                poly.on('click', () => {
                    if (typeof selectDirectionsRoute === 'function') selectDirectionsRoute(altIdx, { fitBounds: false });
                });
            }
        }
        const anchor = getRouteLabelAnchor(altRoute, totalRank + 1);
        const chipText = buildRouteMapChipText(altRoute);
        if (anchor && chipText && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            const labelMarker = L.marker(anchor, {
                zIndexOffset: isPinned ? 465 : 430,
                icon: L.divIcon({
                    className: 'dir-alt-pill-wrap',
                    html: `<button type="button" class="dir-alt-route-pill${isPinned ? ' is-compared' : ''}" style="${isPinned ? `--alt-color:${safeHtml(pinColor)}` : ''}">${safeHtml(chipText)}</button>`,
                    iconSize: [0, 0],
                    iconAnchor: [0, 0]
                })
            }).addTo(layer);
            if (typeof labelMarker.on === 'function') {
                labelMarker.on('click', () => {
                    if (typeof selectDirectionsRoute === 'function') selectDirectionsRoute(altIdx, { fitBounds: false });
                });
            }
        }
    };

    mutedList.forEach((entry, i) => drawAlt(entry, false, 0, i));
    pinnedList.forEach((entry, i) => drawAlt(entry, true, i, mutedList.length + i));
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

    // Calcular tiempos en vivo antes de filtrar marcadores para conocer las 2 próximas unidades verificadas
    const precomputedTiming = computeRouteDepartureTiming(route, Date.now());
    // Guardar los identificadores de la ruta activa para que renderMarkers pueda filtrar
    globalThis._directionsActiveTransit = getActiveRouteTransitIds(route, directionsState.routes, precomputedTiming);
    if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fmtDist = typeof formatDistanceText === 'function'
        ? formatDistanceText
        : m => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
    const allLatLngs = [];

    // 0. Dibujar alternativas atenuadas + recorridos fijados para comparar (debajo de la ruta activa)
    drawAlternativeDirectionsRoutes(layer, route, safeHtml, allLatLngs);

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

            // Colectivo (tramos de transbordo secundarios): anticipo suave del recorrido previo;
            // para el primer colectivo el tramo restante en línea punteada se dibuja en renderDirectionsLiveOverlay.
            if (leg.mode === 'bus' && leg !== route.legs.find(l => l && l.mode === 'bus')
                && Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2) {
                L.polyline(leg.approachCoords, {
                    color,
                    weight: 3.5,
                    dashArray: '4, 8',
                    lineCap: 'round',
                    opacity: 0.3,
                    interactive: false,
                    className: 'dir-bus-approach-preview'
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
                    color: '#ffffff',
                    weight: 9.5,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.82,
                    interactive: false,
                    className: 'dir-active-route-halo'
                }).addTo(layer);
                L.polyline(coords, {
                    color,
                    weight: 6,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.96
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
            zIndexOffset: 540,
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

    // 3b. Capa en vivo (persona -> parada + 2 próximos colectivos -> parada / ETA en estación de subte o tren)
    const routeTiming = renderDirectionsLiveOverlay(route, precomputedTiming);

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
    const trackedList = Array.isArray(timing?.trackedVehicles) && timing.trackedVehicles.length > 0
        ? timing.trackedVehicles.slice(0, 2)
        : (timing?.trackedVehicle ? [timing.trackedVehicle] : []);
    const tv1 = trackedList[0];
    if (!tv1 || !Number.isFinite(tv1.lat) || !Number.isFinite(tv1.lon)) return null;
    const points = [[tv1.lat, tv1.lon]];
    const tv2 = trackedList[1];
    if (tv2 && Number.isFinite(tv2.lat) && Number.isFinite(tv2.lon)) {
        const dist2 = Number(tv2.remainingMeters);
        const dist1 = Number(tv1.remainingMeters) || 0;
        const maxFrameDist = Math.max(2500, dist1 * 2.5);
        if (!Number.isFinite(dist2) || dist2 <= maxFrameDist) {
            points.push([tv2.lat, tv2.lon]);
        }
    }
    if (directionsState.origin && Number.isFinite(directionsState.origin.lat) && Number.isFinite(directionsState.origin.lon)) {
        points.push([directionsState.origin.lat, directionsState.origin.lon]);
    }
    if (Number.isFinite(tv1.boardLat) && Number.isFinite(tv1.boardLon)) {
        points.push([tv1.boardLat, tv1.boardLon]);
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

Object.assign(globalThis, { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, buildBusApproachSegment, getSecondaryBusPillAnchor, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute });
export { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, buildBusApproachSegment, getSecondaryBusPillAnchor, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute };
