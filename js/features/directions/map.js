// Dibujo en Leaflet de rutas, pines arrastrables A/B, línea de aproximación y enfoque al colectivo.
function createDraggableDirectionsPin(lat, lon, role, label, { alwaysDraggable = false } = {}) {
    const isOrigin = role === 'origin';
    const letter = isOrigin ? 'A' : 'B';
    const cls = isOrigin ? 'is-origin' : 'is-dest';
    const pinCls = isOrigin ? 'directions-pin-origin' : 'directions-pin-dest';
    const canDrag = alwaysDraggable
        || directionsState.step === 'origin'
        || directionsState.step === 'destination'
        || directionsState.step === 'options'
        || directionsState.step === 'route';
    const marker = L.marker([lat, lon], {
        draggable: canDrag,
        zIndexOffset: isOrigin ? 540 : 510,
        icon: L.divIcon({
            className: pinCls,
            html: `<div class="dir-map-pin ${cls}"><span class="dir-map-pin-pulse"></span><span>${letter}</span></div>`,
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        })
    });
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    marker.bindTooltip(`<b>${isOrigin ? 'Salida' : 'Destino'}:</b> ${safeHtml(label || (isOrigin ? 'Punto A' : 'Punto B'))} <span style="opacity:0.75;font-weight:500">(arrastrá para mover)</span>`, {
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
            if (directionsState.origin && directionsState.destination && typeof calculateDirectionsRoutes === 'function') {
                calculateDirectionsRoutes();
            }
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
        directionsState.mapPickExplicit = false;
        if (directionsState.origin && directionsState.destination && typeof calculateDirectionsRoutes === 'function') {
            stopDirectionsMapPick();
            calculateDirectionsRoutes();
        } else if (!directionsState.origin) {
            directionsState.step = 'origin';
            attachInteractiveMapPick('origin');
            if (typeof syncDirectionsStepperUI === 'function') syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
        } else if (!directionsState.destination) {
            directionsState.step = 'destination';
            attachInteractiveMapPick('destination');
            if (typeof syncDirectionsStepperUI === 'function') syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
        } else {
            stopDirectionsMapPick();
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
    const exactBranchOnlyLines = new Set();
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
                const selectedBranchRaw = String(leg.selectedBranch || '').trim();
                const selectedBranchParsed = selectedBranchRaw
                    ? (typeof parseBusLineParts === 'function'
                        ? parseBusLineParts(selectedBranchRaw)
                        : { base, branch: selectedBranchRaw.replace(/^[0-9]+/, '').trim().toUpperCase() })
                    : null;
                const selectedBranchCode = selectedBranchParsed?.branch || '';
                const expectedForMismatch = new Set();
                if (selectedBranchCode) expectedForMismatch.add(selectedBranchCode);
                if (parts.branch) expectedForMismatch.add(parts.branch);
                const knownList = Array.isArray(leg._allBranches) ? leg._allBranches : (Array.isArray(leg.validBranches) ? leg.validBranches : []);
                for (const item of knownList) {
                    const rawLine = typeof item === 'string' ? item : String(item?.line || '').trim();
                    const p = typeof parseBusLineParts === 'function' ? parseBusLineParts(rawLine) : { branch: String(item?.branch || '').trim().toUpperCase() };
                    const c = p.branch || (typeof item === 'object' ? String(item?.branch || '').trim().toUpperCase() : '');
                    if (c) expectedForMismatch.add(c);
                }
                const liveVehicles = Array.isArray(globalThis.cache?.bus) ? globalThis.cache.bus : [];
                const branchSchemaMismatch = typeof detectLiveBusBranchSchemaMismatch === 'function'
                    && detectLiveBusBranchSchemaMismatch(liveVehicles, base, expectedForMismatch);

                if (selectedBranchCode) {
                    busLines.add(selectedBranchRaw);
                    busLineBranches.set(base, new Set([selectedBranchCode]));
                    strictBranchLines.add(base);
                    exactBranchOnlyLines.add(base);
                } else if (!branchSchemaMismatch) {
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
        exactBranchOnlyLines,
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
                    : `~${Math.max(1, walkMin)} min`;
                const walkMid = getPolylineMidpoint(walkCoords) || [(origin.lat + boardLat) / 2, (origin.lon + boardLon) / 2];
                // Anti-colisión en espacio de pantalla: evitar que la píldora de caminata tape el pin A o la etiqueta de la parada
                let walkPillCoords = walkMid;
                let walkAnchorX = 0;
                let walkAnchorY = 24;
                const mapInstance = typeof map !== 'undefined' ? map : null;
                if (mapInstance && typeof mapInstance.latLngToContainerPoint === 'function') {
                    try {
                        const ptO = mapInstance.latLngToContainerPoint([origin.lat, origin.lon]);
                        const ptB = mapInstance.latLngToContainerPoint([boardLat, boardLon]);
                        const dx = ptB.x - ptO.x;
                        const dy = ptB.y - ptO.y;
                        const distPx = Math.hypot(dx, dy);
                        if (distPx < 72) {
                            // A y la parada están muy juntos en este zoom: anclar fuera de A en sentido opuesto a la parada
                            walkPillCoords = [origin.lat, origin.lon];
                            walkAnchorX = 0;
                            walkAnchorY = dy >= 0 ? 34 : -32;
                        } else {
                            // Desplazar perpendicularmente al sendero a pie para no pisar ni la calle ni los pines
                            const nx = -dy / distPx;
                            const ny = dx / distPx;
                            walkAnchorX = Math.round(nx * -22);
                            walkAnchorY = Math.round(ny * -22) || 22;
                        }
                    } catch {}
                } else {
                    const firstTv = trackedList[0];
                    if (firstTv && Number.isFinite(firstTv.lat) && Number.isFinite(firstTv.lon)) {
                        const firstSeg = buildBusApproachSegment(
                            firstBusLeg.approachCoords,
                            firstTv.lat, firstTv.lon,
                            Number.isFinite(firstTv.boardLat) ? firstTv.boardLat : boardLat,
                            Number.isFinite(firstTv.boardLon) ? firstTv.boardLon : boardLon
                        );
                        const bus1Mid = getPolylineMidpoint(firstSeg) || [firstTv.lat, firstTv.lon];
                        walkAnchorY = walkMid[0] >= bus1Mid[0] ? 26 : -26;
                    }
                }

                // El tiempo de caminata ahora va unificado dentro del cartel único de la parada (sin píldora violeta suelta).
            }
        }

        // 2b. Cartel único unificado en la parada de subida (SUBÍS + nombre + caminata + horario/GPS en un solo cartel limpio)
        if (hasBoardStop && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            const rawStopName = firstBusLeg.stops?.find(s => s.role === 'board')?.name || firstBusLeg.fromName || '';
            const shortName = shortenStopLabelForMap(rawStopName);
            const walkMin = Number.isFinite(Number(routeTiming?.walkToStopMin))
                ? Math.round(Number(routeTiming.walkToStopMin))
                : (accessWalkMeters >= 30 ? Math.max(1, Math.round(accessWalkMeters / 80)) : 0);
            const metaParts = [];
            if (walkMin > 0) {
                metaParts.push(`<span class="dir-stop-callout-walk">🚶 ${walkMin} min</span>`);
            }
            if (trackedList.length > 0) {
                const eta = Number(trackedList[0]?.etaMin);
                if (Number.isFinite(eta)) {
                    const etaTxt = eta <= 0 ? 'ahora' : `en ${eta} min`;
                    metaParts.push(`<span class="dir-stop-callout-live">● ${safeHtml(etaTxt)}</span>`);
                }
            } else if (routeTiming?.source === 'scheduled') {
                const schedClock = routeTiming.scheduledClockText || routeTiming.arrivals?.[0]?.clockText || '';
                if (schedClock) {
                    metaParts.push(`<span class="dir-stop-callout-sched">🕒 ${safeHtml(schedClock)}</span>`);
                }
            }
            const metaHtml = metaParts.length > 0
                ? `<div class="dir-stop-callout-meta">${metaParts.join('<span class="dir-stop-callout-sep" aria-hidden="true">·</span>')}</div>`
                : '';
            const calloutAnchor = computeStopCalloutAnchor(boardLat, boardLon, true);
            L.marker([boardLat, boardLon], {
                interactive: false,
                zIndexOffset: 525,
                icon: L.divIcon({
                    className: 'dir-stop-callout-wrap',
                    html: `<div class="dir-stop-callout is-board is-unified" style="--stop-color:${safeHtml(busColor)}"><div class="dir-stop-callout-top"><span class="dir-stop-callout-tag">Subís</span>${shortName ? `<span class="dir-stop-callout-name">${safeHtml(shortName)}</span>` : ''}</div>${metaHtml}</div>`,
                    iconSize: [0, 0],
                    iconAnchor: calloutAnchor
                })
            }).addTo(liveLayer);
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
                const etaShort = Number.isFinite(tv.etaMin)
                    ? (tv.etaMin <= 0 ? 'Llegando' : `~${tv.etaMin} min`)
                    : '';
                const labelParts = [];
                if (showRank && !isPrimary) labelParts.push(`${idx + 1}º`);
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

    // Dibujar SOLO los recorridos fijados explícitamente por el usuario (sin líneas grises fantasma que no se puedan sacar)
    const pinnedList = [];
    for (const idx of comparedSet) {
        if (idx === activeIdx) continue;
        const r = allRoutes[idx];
        if (r && r !== activeRoute) pinnedList.push({ route: r, index: idx });
    }
    if (pinnedList.length === 0) return;

    const drawAlt = ({ route: altRoute, index: altIdx }, pinnedOrdinal) => {
        const pinColor = COMPARE_ROUTE_PALETTE[pinnedOrdinal % COMPARE_ROUTE_PALETTE.length];
        for (const leg of (altRoute.legs || [])) {
            const coords = leg?.coords;
            if (!Array.isArray(coords) || coords.length < 2) continue;
            coords.forEach(pt => allLatLngs.push(pt));
            const isWalk = leg.mode === 'walk';
            if (!isWalk) {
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
                weight: isWalk ? 3 : 5,
                dashArray: isWalk ? '5, 7' : undefined,
                opacity: isWalk ? 0.65 : 0.9,
                interactive: true,
                className: 'dir-alt-route-line is-compared'
            }).addTo(layer);
            if (typeof poly.on === 'function') {
                poly.on('click', () => {
                    if (typeof selectDirectionsRoute === 'function') selectDirectionsRoute(altIdx, { fitBounds: false });
                });
            }
        }
        const anchor = getRouteLabelAnchor(altRoute, pinnedOrdinal + 1);
        const chipText = buildRouteMapChipText(altRoute);
        if (anchor && chipText && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            const labelMarker = L.marker(anchor, {
                zIndexOffset: 465,
                icon: L.divIcon({
                    className: 'dir-alt-pill-wrap',
                    html: `<button type="button" class="dir-alt-route-pill is-compared" style="--alt-color:${safeHtml(pinColor)}">${safeHtml(chipText)}</button>`,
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

    pinnedList.forEach((entry, i) => drawAlt(entry, i));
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
                            html: `<div class="dir-live-pill dir-live-pill-bike"><span>🚲 ${leg.usesBikeLane === false ? 'En bici' : 'Bicisenda'}${safeHtml(distLabel)}</span></div>`,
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
                drawTransitDirectionArrows(layer, coords, color);
            }

            // Paradas de colectivo o estaciones Ecobici
            if (Array.isArray(leg.stops) && leg.mode !== 'subte' && leg.mode !== 'train') {
                const isFirstTransitLeg = leg === route.legs.find(l => l && l.mode !== 'walk');
                const isLastTransitLeg = leg === [...route.legs].reverse().find(l => l && l.mode !== 'walk');
                leg.stops.forEach(st => {
                    const isBoard = st.role === 'board';
                    const isAlight = st.role === 'alight';
                    const isEndpoint = isBoard || isAlight;
                    const isWaypoint = st.role === 'waypoint';
                    const marker = L.circleMarker([st.lat, st.lon], {
                        radius: isBoard ? 8 : (isAlight ? 7.5 : (isWaypoint ? 3.5 : 3)),
                        fillColor: isEndpoint ? '#ffffff' : (isWaypoint ? color : '#ffffff'),
                        color,
                        weight: isEndpoint ? 3.5 : 1.5,
                        fillOpacity: isEndpoint ? 1 : 0.65,
                        opacity: isEndpoint ? 1 : 0.55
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

                    // Etiqueta permanente en el mapa para la esquina de subida y la de bajada
                    // (en colectivo, la parada de subida usa el cartel único unificado de renderDirectionsLiveOverlay)
                    const skipStaticBoardForBus = isBoard && isFirstTransitLeg && leg.mode === 'bus';
                    if (!skipStaticBoardForBus && typeof L?.marker === 'function' && typeof L?.divIcon === 'function'
                        && ((isBoard && isFirstTransitLeg) || (isAlight && isLastTransitLeg))) {
                        const shortName = shortenStopLabelForMap(st.name);
                        const roleTag = isBoard
                            ? (leg.mode === 'bike' ? 'Retirás bici' : 'Subís')
                            : (leg.mode === 'bike' ? 'Devolvés' : 'Bajás');
                        const calloutAnchor = computeStopCalloutAnchor(st.lat, st.lon, isBoard);
                        L.marker([st.lat, st.lon], {
                            interactive: false,
                            zIndexOffset: isBoard ? 520 : 498,
                            icon: L.divIcon({
                                className: 'dir-stop-callout-wrap',
                                html: `<div class="dir-stop-callout ${isBoard ? 'is-board' : 'is-alight'}" style="--stop-color:${safeHtml(color)}"><span class="dir-stop-callout-tag">${safeHtml(roleTag)}</span>${shortName ? `<span class="dir-stop-callout-name">${safeHtml(shortName)}</span>` : ''}</div>`,
                                iconSize: [0, 0],
                                iconAnchor: calloutAnchor
                            })
                        }).addTo(layer);
                    }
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

    // 2. Marcador Origen ("A") siempre arrastrable para ajustar esquina en vivo
    const origin = directionsState.origin;
    if (origin) {
        allLatLngs.push([origin.lat, origin.lon]);
        createDraggableDirectionsPin(origin.lat, origin.lon, 'origin', origin.label, { alwaysDraggable: true }).addTo(layer);
    }

    // 3. Marcador Destino ("B") siempre arrastrable
    const dest = directionsState.destination;
    if (dest) {
        allLatLngs.push([dest.lat, dest.lon]);
        createDraggableDirectionsPin(dest.lat, dest.lon, 'destination', dest.label, { alwaysDraggable: true }).addTo(layer);
    }

    // 3b. Capa en vivo (persona -> parada + 2 próximos colectivos -> parada / ETA en estación de subte o tren)
    const routeTiming = renderDirectionsLiveOverlay(route, precomputedTiming);
    syncDirectionsCameraBar();
    bindDirectionsCameraUserGuard();

    // 4. Cámara inteligente: por defecto acerca a dónde estás + la esquina donde subís (+ próximo bondi si ya viene cerca),
    // en vez de alejar el mapa a toda la ciudad.
    if (fitBounds && allLatLngs.length > 0) {
        applyDirectionsCameraFocus(route, {
            mode: directionsState.cameraMode || 'boarding',
            routeTiming,
            allLatLngs
        });
        // La hoja inferior (mobile) termina de acomodarse después: re-encuadrar con el padding final si el usuario no movió el mapa.
        for (const delay of (typeof setTimeout === 'function' ? [350, 1100] : [])) {
            setTimeout(() => {
                if (!directionsState.isOpen || directionsState.userMovedCamera) return;
                if (directionsState.routes?.[directionsState.selectedRouteIndex] !== route) return;
                applyDirectionsCameraFocus(route, { mode: directionsState.cameraMode || 'boarding' });
            }, delay);
        }
    }
}

function shortenStopLabelForMap(rawName) {
    let text = String(rawName || '').trim();
    if (!text) return '';
    if (typeof formatBusStopName === 'function') {
        text = formatBusStopName(text);
    }
    text = text.replace(/^(?:Parada|Estación|Est\.)\s+/i, '').replace(/^\d+\s*[-–:]\s*/, '').trim();
    if (text.length > 26) {
        text = `${text.slice(0, 25).trim()}…`;
    }
    return text;
}

function computeStopCalloutAnchor(stopLat, stopLon, isBoard) {
    const mapInstance = typeof map !== 'undefined' ? map : null;
    const refPoint = isBoard ? directionsState.origin : directionsState.destination;
    if (mapInstance && refPoint && typeof mapInstance.latLngToContainerPoint === 'function') {
        try {
            const ptRef = mapInstance.latLngToContainerPoint([refPoint.lat, refPoint.lon]);
            const ptStop = mapInstance.latLngToContainerPoint([stopLat, stopLon]);
            const dy = ptStop.y - ptRef.y;
            // Si la parada está más abajo que A en pantalla, mostrar la etiqueta debajo de la parada; si está más arriba, encima.
            return [0, dy >= 0 ? -18 : 24];
        } catch {}
    }
    return [0, isBoard ? -18 : 24];
}

function drawTransitDirectionArrows(layer, coords, color) {
    if (!Array.isArray(coords) || coords.length < 2 || typeof L?.marker !== 'function' || typeof L?.divIcon !== 'function') {
        return;
    }
    const calcBearing = typeof computeBearingDeg === 'function' ? computeBearingDeg : globalThis.computeBearingDeg;
    if (typeof calcBearing !== 'function') return;

    const segLengths = [];
    let totalMeters = 0;
    for (let i = 1; i < coords.length; i += 1) {
        const d = haversineMeters(Number(coords[i - 1][0]), Number(coords[i - 1][1]), Number(coords[i][0]), Number(coords[i][1]));
        segLengths.push(d);
        totalMeters += d;
    }
    if (totalMeters < 450) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fractions = totalMeters >= 2400 ? [0.22, 0.5, 0.78] : [0.32, 0.68];
    for (const frac of fractions) {
        let target = totalMeters * frac;
        for (let i = 0; i < segLengths.length; i += 1) {
            const segLen = segLengths[i];
            if (target <= segLen && segLen > 5) {
                const t = target / segLen;
                const p0 = coords[i];
                const p1 = coords[i + 1];
                const lat = Number(p0[0]) + (Number(p1[0]) - Number(p0[0])) * t;
                const lon = Number(p0[1]) + (Number(p1[1]) - Number(p0[1])) * t;
                const bearing = calcBearing(Number(p0[0]), Number(p0[1]), Number(p1[0]), Number(p1[1]));
                if (Number.isFinite(bearing)) {
                    L.marker([lat, lon], {
                        interactive: false,
                        zIndexOffset: 440,
                        icon: L.divIcon({
                            className: 'dir-route-arrow-wrap',
                            html: `<span class="dir-route-arrow" style="--arrow-color:${safeHtml(color)};transform:translate(-50%,-50%) rotate(${Math.round(bearing)}deg)">▲</span>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, 0]
                        })
                    }).addTo(layer);
                }
                break;
            }
            target -= segLen;
        }
    }
}

function bindDirectionsCameraUserGuard() {
    if (directionsState.cameraGuardBound) return;
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!mapInstance || typeof mapInstance.on !== 'function') return;
    directionsState.cameraGuardBound = true;
    const onUserMove = () => {
        if (!directionsState.isOpen) return;
        if (Date.now() <= Number(directionsState.programmaticMoveUntil || 0)) return;
        directionsState.userMovedCamera = true;
    };
    mapInstance.on('dragstart', onUserMove);
    mapInstance.on('zoomstart', onUserMove);
}

function fitDirectionsBoundsProgrammatic(points, maxZoom = 16) {
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!mapInstance || !Array.isArray(points) || points.length === 0 || typeof L?.latLngBounds !== 'function') return false;
    try {
        directionsState.programmaticMoveUntil = Date.now() + 1100;
        mapInstance.fitBounds(L.latLngBounds(points), getMapFitPadding({ maxZoom }));
        return true;
    } catch {
        return false;
    }
}

function collectAllRouteLatLngs(route) {
    const pts = [];
    for (const leg of (route?.legs || [])) {
        for (const pt of (leg?.coords || [])) pts.push(pt);
    }
    if (directionsState.origin) pts.push([directionsState.origin.lat, directionsState.origin.lon]);
    if (directionsState.destination) pts.push([directionsState.destination.lat, directionsState.destination.lon]);
    return pts;
}

function collectDownstreamSlice(coords, maxMeters = 220) {
    if (!Array.isArray(coords) || coords.length === 0) return [];
    const out = [coords[0]];
    let acc = 0;
    for (let i = 1; i < coords.length; i += 1) {
        const prev = coords[i - 1];
        const cur = coords[i];
        const step = haversineMeters(Number(prev[0]), Number(prev[1]), Number(cur[0]), Number(cur[1]));
        if (acc + step > maxMeters && step > 0) {
            const t = Math.max(0, (maxMeters - acc) / step);
            out.push([
                Number(prev[0]) + (Number(cur[0]) - Number(prev[0])) * t,
                Number(prev[1]) + (Number(cur[1]) - Number(prev[1])) * t
            ]);
            break;
        }
        out.push(cur);
        acc += step;
        if (acc >= maxMeters) break;
    }
    return out;
}

function collectUpstreamSlice(coords, maxMeters = 180) {
    if (!Array.isArray(coords) || coords.length === 0) return [];
    const out = [coords[coords.length - 1]];
    let acc = 0;
    for (let i = coords.length - 2; i >= 0; i -= 1) {
        const next = coords[i + 1];
        const cur = coords[i];
        const step = haversineMeters(Number(cur[0]), Number(cur[1]), Number(next[0]), Number(next[1]));
        if (acc + step > maxMeters && step > 0) {
            const t = Math.max(0, (maxMeters - acc) / step);
            out.push([
                Number(next[0]) + (Number(cur[0]) - Number(next[0])) * t,
                Number(next[1]) + (Number(cur[1]) - Number(next[1])) * t
            ]);
            break;
        }
        out.push(cur);
        acc += step;
        if (acc >= maxMeters) break;
    }
    return out.reverse();
}

function readMapDirectionsNum(key, fallback, min = 0) {
    const raw = globalThis.APP_CONFIG?.DIRECTIONS?.[key];
    const num = Number(raw);
    return Number.isFinite(num) && num >= min ? num : fallback;
}

function getBoardingCameraSpec(route, routeTiming, allLatLngs = null) {
    const boardingMaxZoom = readMapDirectionsNum('boardingMaxZoom', 15, 10);
    const fullRouteMaxZoom = readMapDirectionsNum('fullRouteMaxZoom', 16, 10);
    const busNearFocusDistM = readMapDirectionsNum('busNearFocusDistanceM', 4500, 200);
    const upstreamMeters = readMapDirectionsNum('boardingUpstreamMeters', 600, 0);
    const downstreamMeters = readMapDirectionsNum('boardingDownstreamMeters', 400, 0);

    const fullPts = allLatLngs && allLatLngs.length > 0 ? allLatLngs : collectAllRouteLatLngs(route);
    if (!route || route.type === 'walk') {
        return { points: fullPts, maxZoom: fullRouteMaxZoom };
    }

    const timing = routeTiming || route._timing || null;
    if (route.type === 'bus') {
        const focusPoints = getBusApproachFocusPoints(route, timing);
        if (focusPoints && typeof isTrackedBusNearForFocus === 'function' && isTrackedBusNearForFocus(timing)) {
            const orig = directionsState.origin;
            const busDistFromOrigin = (orig && Number.isFinite(orig.lat) && focusPoints[0])
                ? haversineMeters(orig.lat, orig.lon, Number(focusPoints[0][0]), Number(focusPoints[0][1]))
                : 0;
            if (busDistFromOrigin <= busNearFocusDistM) {
                return { points: focusPoints, maxZoom: boardingMaxZoom };
            }
        }
    }

    const orig = directionsState.origin;
    const dest = directionsState.destination;
    if (orig && dest && haversineMeters(orig.lat, orig.lon, dest.lat, dest.lon) <= 1100 && fullPts.length >= 2) {
        return { points: fullPts, maxZoom: boardingMaxZoom };
    }

    const legs = Array.isArray(route.legs) ? route.legs : [];
    const firstTransitIdx = legs.findIndex(l => l && l.mode !== 'walk');
    if (firstTransitIdx < 0) return { points: fullPts, maxZoom: boardingMaxZoom };

    const firstTransit = legs[firstTransitIdx];
    const pts = [];
    if (orig && Number.isFinite(orig.lat) && Number.isFinite(orig.lon)) {
        pts.push([orig.lat, orig.lon]);
    }
    for (let i = 0; i < firstTransitIdx; i += 1) {
        const wLeg = legs[i];
        if (Array.isArray(wLeg?.coords)) {
            for (const c of wLeg.coords) pts.push(c);
        }
    }
    const boardStop = firstTransit.stops?.find(s => s.role === 'board') || firstTransit.stops?.[0];
    if (boardStop && Number.isFinite(Number(boardStop.lat)) && Number.isFinite(Number(boardStop.lon))) {
        pts.push([Number(boardStop.lat), Number(boardStop.lon)]);
    }
    if (upstreamMeters > 0 && Array.isArray(firstTransit.approachCoords) && firstTransit.approachCoords.length >= 2) {
        for (const c of collectUpstreamSlice(firstTransit.approachCoords, upstreamMeters)) {
            pts.push(c);
        }
    }
    if (downstreamMeters > 0) {
        for (const c of collectDownstreamSlice(firstTransit.coords, downstreamMeters)) {
            pts.push(c);
        }
    }

    return pts.length >= 2 ? { points: pts, maxZoom: boardingMaxZoom } : { points: fullPts, maxZoom: boardingMaxZoom };
}

function getAlightingCameraSpec(route) {
    const alightingMaxZoom = readMapDirectionsNum('alightingMaxZoom', 17, 10);
    const fullRouteMaxZoom = readMapDirectionsNum('fullRouteMaxZoom', 16, 10);
    const fullPts = collectAllRouteLatLngs(route);
    const legs = Array.isArray(route?.legs) ? route.legs : [];
    let lastTransitIdx = -1;
    for (let i = legs.length - 1; i >= 0; i -= 1) {
        if (legs[i] && legs[i].mode !== 'walk') {
            lastTransitIdx = i;
            break;
        }
    }
    if (lastTransitIdx < 0) return { points: fullPts, maxZoom: fullRouteMaxZoom };

    const lastTransit = legs[lastTransitIdx];
    const pts = [];
    for (const c of collectUpstreamSlice(lastTransit.coords, 180)) {
        pts.push(c);
    }
    const alightStop = [...(lastTransit.stops || [])].reverse().find(s => s.role === 'alight') || (lastTransit.stops || []).at(-1);
    if (alightStop && Number.isFinite(Number(alightStop.lat)) && Number.isFinite(Number(alightStop.lon))) {
        pts.push([Number(alightStop.lat), Number(alightStop.lon)]);
    }
    for (let i = lastTransitIdx + 1; i < legs.length; i += 1) {
        const wLeg = legs[i];
        if (Array.isArray(wLeg?.coords)) {
            for (const c of wLeg.coords) pts.push(c);
        }
    }
    const dest = directionsState.destination;
    if (dest && Number.isFinite(dest.lat) && Number.isFinite(dest.lon)) {
        pts.push([dest.lat, dest.lon]);
    }
    return pts.length >= 2 ? { points: pts, maxZoom: alightingMaxZoom } : { points: fullPts, maxZoom: fullRouteMaxZoom };
}

function applyDirectionsCameraFocus(route, options = {}) {
    if (!route) return false;
    const mode = options.mode || directionsState.cameraMode || 'boarding';
    const timing = options.routeTiming || route._timing || computeRouteDepartureTiming(route, Date.now());
    route._timing = timing;

    if (mode === 'buses') {
        const busPts = getBusApproachFocusPoints(route, timing);
        if (busPts) return fitDirectionsBoundsProgrammatic(busPts, readMapDirectionsNum('busesFocusMaxZoom', 16, 10));
    }
    if (mode === 'full') {
        const fullPts = options.allLatLngs?.length ? options.allLatLngs : collectAllRouteLatLngs(route);
        return fitDirectionsBoundsProgrammatic(fullPts, readMapDirectionsNum('fullRouteMaxZoom', 16, 10));
    }
    if (mode === 'alighting') {
        const spec = getAlightingCameraSpec(route);
        return fitDirectionsBoundsProgrammatic(spec.points, spec.maxZoom);
    }
    const spec = getBoardingCameraSpec(route, timing, options.allLatLngs || null);
    return fitDirectionsBoundsProgrammatic(spec.points, spec.maxZoom);
}

function syncDirectionsCameraBar() {
    const bar = typeof document !== 'undefined' ? document.getElementById?.('directions-camera-bar') : null;
    if (!bar) return;
    const activeRoute = (directionsState.isOpen && Number.isInteger(directionsState.selectedRouteIndex))
        ? directionsState.routes?.[directionsState.selectedRouteIndex]
        : null;
    if (!activeRoute) {
        bar.hidden = true;
        return;
    }

    const timing = activeRoute._timing || null;
    const trackedList = Array.isArray(timing?.trackedVehicles) ? timing.trackedVehicles : (timing?.trackedVehicle ? [timing.trackedVehicle] : []);
    const hasTrackedBuses = trackedList.length > 0;
    const isWalkOnly = activeRoute.type === 'walk';

    const busesBtn = document.getElementById('directions-camera-buses');
    const busesLabel = document.getElementById('directions-camera-buses-label');
    if (busesBtn) {
        busesBtn.hidden = !hasTrackedBuses;
        if (hasTrackedBuses && busesLabel) {
            const firstEta = Number(trackedList[0]?.etaMin);
            const etaTag = Number.isFinite(firstEta) ? (firstEta <= 0 ? 'ahora' : `~${firstEta}'`) : '';
            busesLabel.textContent = trackedList.length >= 2
                ? `Bondis (${trackedList.length})${etaTag ? ` · ${etaTag}` : ''}`
                : `Ver bondi${etaTag ? ` · ${etaTag}` : ''}`;
        }
    }

    const alightBtn = document.getElementById('directions-camera-alighting');
    if (alightBtn) {
        alightBtn.hidden = isWalkOnly;
    }

    let mode = directionsState.cameraMode || 'boarding';
    if (mode === 'buses' && !hasTrackedBuses) mode = 'boarding';
    if (isWalkOnly) mode = 'full';

    if (typeof bar.querySelectorAll === 'function') {
        bar.querySelectorAll('[data-action="directions-camera"]').forEach(btn => {
            const btnMode = btn.dataset?.actionArg || btn.getAttribute?.('data-action-arg');
            const isActive = btnMode === mode;
            btn.classList?.toggle('is-active', isActive);
            btn.setAttribute?.('aria-pressed', String(isActive));
        });
    }
    bar.hidden = false;
}

function setDirectionsCameraMode(mode, { collapseMobileSheet = true } = {}) {
    const allowed = ['boarding', 'buses', 'full', 'alighting'];
    const nextMode = allowed.includes(mode) ? mode : 'boarding';
    const route = Number.isInteger(directionsState.selectedRouteIndex)
        ? directionsState.routes?.[directionsState.selectedRouteIndex]
        : null;
    if (!route) return false;

    directionsState.cameraMode = nextMode;
    directionsState.userMovedCamera = false;
    syncDirectionsCameraBar();
    if (collapseMobileSheet && isMobileSheetViewport() && typeof setSheetState === 'function') {
        setSheetState('peek');
    }
    return applyDirectionsCameraFocus(route, { mode: nextMode });
}

function focusDirectionsStepOnMap(routeIndex, stepIndex = 0) {
    const idx = Number.isInteger(routeIndex) ? routeIndex : directionsState.selectedRouteIndex;
    const route = Number.isInteger(idx) ? directionsState.routes?.[idx] : null;
    if (!route) return false;
    if (directionsState.selectedRouteIndex !== idx) {
        selectDirectionsRoute(idx, { fitBounds: false });
    }
    const steps = Array.isArray(route.steps) ? route.steps : [];
    const legs = Array.isArray(route.legs) ? route.legs : [];
    const safeStepIdx = Math.max(0, Math.min(steps.length - 1, Number(stepIndex) || 0));

    if (isMobileSheetViewport() && typeof setSheetState === 'function') {
        setSheetState('peek');
    }
    directionsState.userMovedCamera = false;

    // Primer paso (caminar a la parada o subir en origen)
    if (safeStepIdx === 0) {
        directionsState.cameraMode = 'boarding';
        syncDirectionsCameraBar();
        const spec = getBoardingCameraSpec(route, route._timing);
        return fitDirectionsBoundsProgrammatic(spec.points, 17);
    }
    // Último paso (bajar y caminar al destino)
    if (safeStepIdx === steps.length - 1 && steps.length >= 2) {
        directionsState.cameraMode = 'alighting';
        syncDirectionsCameraBar();
        const spec = getAlightingCameraSpec(route);
        return fitDirectionsBoundsProgrammatic(spec.points, 17);
    }

    // Paso intermedio (viaje en transporte o combinación entre tramos)
    const transitLegs = legs.filter(l => l && l.mode !== 'walk');
    const stepText = String(steps[safeStepIdx]?.text || '');
    const isTransferStep = /combinar|transbordo/i.test(stepText) || steps[safeStepIdx]?.icon === '🔄' || steps[safeStepIdx]?.icon === '🔁';
    if ((isTransferStep || safeStepIdx >= 2) && transitLegs.length >= 2) {
        const leg1End = [...(transitLegs[0].stops || [])].reverse().find(s => s.role === 'alight') || (transitLegs[0].coords || []).at(-1);
        const leg2Start = (transitLegs[1].stops || []).find(s => s.role === 'board') || (transitLegs[1].coords || [])[0];
        const transferPts = [];
        if (leg1End) transferPts.push(Array.isArray(leg1End) ? leg1End : [leg1End.lat, leg1End.lon]);
        if (leg2Start) transferPts.push(Array.isArray(leg2Start) ? leg2Start : [leg2Start.lat, leg2Start.lon]);
        for (const c of collectDownstreamSlice(transitLegs[1].coords, 220)) transferPts.push(c);
        if (transferPts.length >= 2) {
            return fitDirectionsBoundsProgrammatic(transferPts, 17);
        }
    }

    if (transitLegs[0]) {
        const boardPts = [];
        const boardStop = transitLegs[0].stops?.find(s => s.role === 'board') || transitLegs[0].stops?.[0];
        if (boardStop) boardPts.push([boardStop.lat, boardStop.lon]);
        for (const c of collectDownstreamSlice(transitLegs[0].coords, 380)) boardPts.push(c);
        if (boardPts.length >= 2) {
            directionsState.cameraMode = 'boarding';
            syncDirectionsCameraBar();
            return fitDirectionsBoundsProgrammatic(boardPts, 17);
        }
    }

    return applyDirectionsCameraFocus(route, { mode: 'boarding' });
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
        selectDirectionsRoute(idx, { fitBounds: false });
    }
    const timing = computeRouteDepartureTiming(route, Date.now());
    route._timing = timing;
    const points = getBusApproachFocusPoints(route, timing);
    if (!points) return false;
    directionsState.cameraMode = 'buses';
    directionsState.userMovedCamera = false;
    syncDirectionsCameraBar();
    if (typeof setSheetState === 'function' && globalThis.innerWidth < 768) {
        setSheetState('peek');
    }
    return fitDirectionsBoundsProgrammatic(points, 16);
}

function focusDirectionsFullRoute() {
    const route = Number.isInteger(directionsState.selectedRouteIndex)
        ? directionsState.routes[directionsState.selectedRouteIndex]
        : null;
    if (!route) return false;
    const pts = collectAllRouteLatLngs(route);
    if (pts.length === 0) return false;
    directionsState.cameraMode = 'full';
    directionsState.userMovedCamera = false;
    syncDirectionsCameraBar();
    if (typeof setSheetState === 'function' && globalThis.innerWidth < 768) {
        setSheetState('peek');
    }
    return fitDirectionsBoundsProgrammatic(pts, 16);
}

Object.assign(globalThis, { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, buildBusApproachSegment, getSecondaryBusPillAnchor, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, shortenStopLabelForMap, computeStopCalloutAnchor, drawTransitDirectionArrows, bindDirectionsCameraUserGuard, fitDirectionsBoundsProgrammatic, collectAllRouteLatLngs, getBoardingCameraSpec, getAlightingCameraSpec, applyDirectionsCameraFocus, syncDirectionsCameraBar, setDirectionsCameraMode, focusDirectionsStepOnMap, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute });
export { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, buildBusApproachSegment, getSecondaryBusPillAnchor, getDirectionsLiveOverlayLayer, renderDirectionsLiveOverlay, drawDirectionsRoute, shortenStopLabelForMap, computeStopCalloutAnchor, drawTransitDirectionArrows, bindDirectionsCameraUserGuard, fitDirectionsBoundsProgrammatic, collectAllRouteLatLngs, getBoardingCameraSpec, getAlightingCameraSpec, applyDirectionsCameraFocus, syncDirectionsCameraBar, setDirectionsCameraMode, focusDirectionsStepOnMap, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute };
