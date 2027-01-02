// Overlay en vivo de colectivos, subtes y trenes sobre el viaje activo en Cómo llegar.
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

Object.assign(globalThis, { getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, getDirectionsLiveOverlayLayer, buildBusApproachSegment, getSecondaryBusPillAnchor, renderDirectionsLiveOverlay });
export { getActiveRouteTransitIds, buildStationScheduleHtml, getPolylineMidpoint, getDirectionsLiveOverlayLayer, buildBusApproachSegment, getSecondaryBusPillAnchor, renderDirectionsLiveOverlay };
