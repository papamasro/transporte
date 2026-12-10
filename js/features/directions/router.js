// Motor de cálculo multimodal (caminata, subte, tren, Ecobici y colectivos D1).
import { haversineMeters } from '../../shared/geo.js';
import { formatDistanceText } from '../../shared/format.js';
import { normalizeText } from '../../shared/utils.js';
import {
    directionsState,
    getMaxWalkRadiusMeters,
    getMaxWalkPathMeters,
    getRouteTotalWalkMeters,
    SUBTE_FALLBACK_COLORS,
    TRAIN_FALLBACK_COLORS,
    SUBTE_TRANSFER_HUBS,
    isMobileSheetViewport
} from './state.js';
import {
    getRouteBusLinesKey,
    colorBusLegs,
    getNearbySingleBusRoute,
    compareDirectionsRoutes,
    selectTopDirectionsRoutes
} from './scoring.js';
import { findBikeRoute } from './bike-router.js';

// ─── Cálculo y Enrutamiento Multimodal ────────────────────────────────────────

async function calculateDirectionsRoutes() {
    const { origin, destination } = directionsState;
    if (!origin || !destination) return;
    if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lon) ||
        !Number.isFinite(destination.lat) || !Number.isFinite(destination.lon)) {
        return;
    }

    const routingId = (directionsState.routingRequestId || 0) + 1;
    directionsState.routingRequestId = routingId;
    directionsState.isRouting = true;
    directionsState.step = 'options';
    directionsState.selectedRouteIndex = null;
    stopDirectionsMapPick();
    drawDirectionsPreviewMarkers({ fitBounds: true });
    syncDirectionsStepperUI();
    renderDirectionsLoading();
    if (isMobileSheetViewport() && typeof setSheetState === 'function') {
        setSheetState('half', { silent: true });
    }

    try {
        // Asegurar datos estáticos y en tiempo real de subte, tren y ecobici cargados
        const loadPromises = [];
        if (!globalThis.cache?.subteStatic?.lines && typeof loadSubteStaticFromKV === 'function') {
            loadPromises.push(loadSubteStaticFromKV().catch(() => {}));
        }
        if (!globalThis.cache?.trainStatic?.lines && typeof loadTrainStaticFromKV === 'function') {
            loadPromises.push(loadTrainStaticFromKV().catch(() => {}));
        }
        // Cargar estaciones de Ecobici para que siempre pueda recomendar bici
        if ((!globalThis.cache?.bike || globalThis.cache.bike.length === 0) && typeof refreshBikeNow === 'function') {
            loadPromises.push(refreshBikeNow({ force: true }).catch(() => {}));
        }
        if (!globalThis.cache?.bikeRoutes && typeof refreshBikeRoutesNow === 'function') {
            loadPromises.push(Promise.resolve(refreshBikeRoutesNow()).catch(() => {}));
        }
        // Cargar horarios de subte en tiempo real
        if (typeof refreshSubteNow === 'function') {
            loadPromises.push(refreshSubteNow({ force: true }).catch(() => {}));
        }
        // Cargar posiciones en vivo de colectivos para estimar en cuánto viene el próximo
        const busCacheAgeMs = Date.now() - Number(globalThis.cache?.busFetchedAt || 0);
        const needsBusSnapshot = !Array.isArray(globalThis.cache?.bus)
            || globalThis.cache.bus.length === 0
            || busCacheAgeMs > 30000;
        let busFetchPromise = null;
        if (needsBusSnapshot && typeof fetchBusSnapshot === 'function' && typeof updateBusCache === 'function') {
            busFetchPromise = fetchBusSnapshot().then(snapshot => {
                if (snapshot) updateBusCache(snapshot);
                if (directionsState.isOpen && directionsState.routingRequestId === routingId && directionsState.routes.length > 0) {
                    refreshDirectionsTimings();
                }
            }).catch(() => {});
            // Esperar hasta 1.5 s para no demorar resultados si GCBA está lento;
            // si llega después, actualiza las tarjetas en vivo automáticamente.
            loadPromises.push(Promise.race([
                busFetchPromise,
                new Promise(resolve => setTimeout(resolve, 1500))
            ]));
        }
        if (loadPromises.length > 0) {
            await Promise.all(loadPromises);
        }
        if (directionsState.routingRequestId !== routingId) return;

        const routes = await computeRoutes(origin, destination);
        if (directionsState.routingRequestId !== routingId) return;

        // Cargar arribos en tiempo real solo para las líneas de tren efectivamente recomendadas
        const recommendedTrainLegs = routes
            .filter(r => r.type === 'train')
            .map(r => r.legs?.find(l => l.mode === 'train'))
            .filter(Boolean);
        if (recommendedTrainLegs.length > 0) {
            if (typeof fetchAPI === 'function' && typeof getAppPath === 'function') {
                const trainPath = getAppPath('trainLineArrivals', '/trenes/arribosLinea');
                const trainLineIds = Array.from(new Set(recommendedTrainLegs.map(l => l.lineId).filter(Boolean)));
                if (trainLineIds.length > 0) {
                    await Promise.all(trainLineIds.map(l => fetchAPI(`${trainPath}?linea=${encodeURIComponent(l)}`)))
                        .then(responses => {
                            responses.forEach(res => {
                                if (res?.success && typeof storeTrainLineArrivals === 'function') {
                                    storeTrainLineArrivals(res.data);
                                }
                            });
                        }).catch(() => {});
                    if (directionsState.routingRequestId !== routingId) return;
                }
            }
            if (typeof getTrainArrivalsForStation === 'function') {
                const missingTrainStations = recommendedTrainLegs
                    .filter(leg => leg.boardStopId && !globalThis.cache?.trainArrivalsByStation?.[leg.boardStopId]?.data)
                    .slice(0, 2);
                if (missingTrainStations.length > 0) {
                    await Promise.all(missingTrainStations.map(leg => {
                        const st = globalThis.cache?.trainStatic?.stations?.[leg.boardStopId];
                        if (!st) return Promise.resolve();
                        return getTrainArrivalsForStation({ ...st, id: leg.boardStopId, lineId: leg.lineId }).catch(() => {});
                    }));
                    if (directionsState.routingRequestId !== routingId) return;
                }
            }
        }

        if (routes.length > 0) {
            await enrichRouteWalkingLegs(routes[0]);
            if (directionsState.routingRequestId !== routingId) return;
        }

        directionsState.routes = routes;
        directionsState.selectedRouteIndex = null;
        directionsState.isRouting = false;
        directionsState.step = 'options';

        syncDirectionsStepperUI();
        renderDirectionsResults();
        if (directionsState.isOpen && routes.length > 0) {
            startDirectionsTimingLoop();
            if (typeof scheduleNextRefresh === 'function') scheduleNextRefresh();
        }

        // Enriquecer en segundo plano la caminata a la parada de las demás opciones visibles
        if (routes.length > 1) {
            enrichAccessWalkingLegsForRoutes(routes.slice(1, 5), routingId);
        }

        // En el paso 3 mostramos los puntos A y B limpios; el recorrido se dibuja cuando el usuario elige una opción.
        if (routes.length > 0) {
            drawDirectionsPreviewMarkers({ fitBounds: true });
        } else {
            clearDirectionsMapOverlay();
        }
    } catch (err) {
        console.warn('Directions routing error:', err);
        if (directionsState.routingRequestId !== routingId) return;
        directionsState.routes = [];
        directionsState.isRouting = false;
        const resultsEl = document.getElementById('directions-results');
        if (resultsEl) {
            resultsEl.innerHTML = '<p class="directions-empty">No pudimos calcular el recorrido. Probá de nuevo en unos segundos.</p>';
        }
    } finally {
        if (directionsState.routingRequestId === routingId) {
            directionsState.isRouting = false;
        }
    }
}

async function computeRoutes(origin, destination) {
    const distDirect = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon);

    const routes = [];

    // 1. Opción Caminando
    const walkDist = Math.round(distDirect * 1.25);
    const walkDurationMin = Math.max(1, Math.round(walkDist / 80));
    routes.push({
        id: 'walk',
        type: 'walk',
        title: 'Caminando',
        durationMin: walkDurationMin,
        distanceMeters: walkDist,
        summaryPills: [
            { icon: '🚶', text: `${walkDurationMin} min`, color: '#64748b' }
        ],
        legs: [
            {
                mode: 'walk',
                distanceMeters: walkDist,
                durationMin: walkDurationMin,
                fromName: origin.label || 'Origen',
                toName: destination.label || 'Destino',
                coords: [[origin.lat, origin.lon], [destination.lat, destination.lon]]
            }
        ],
        steps: [
            { icon: '🚶', text: `Caminar ${formatDistanceText(walkDist)} directo hasta destino (~${walkDurationMin} min)` }
        ]
    });

    // 2. Opción Subte Directo
    const subteDirectRoutes = findSubteDirectRoutes(origin, destination);
    subteDirectRoutes.forEach(r => routes.push(r));

    // 3. Opción Subte con Transbordo (si la distancia es relevante)
    if (subteDirectRoutes.length === 0 || distDirect > 3000) {
        const subteTransferRoutes = findSubteTransferRoutes(origin, destination);
        subteTransferRoutes.forEach(r => routes.push(r));
    }

    // 4. Opción Tren
    const trainRoutes = findTrainDirectRoutes(origin, destination);
    trainRoutes.forEach(r => routes.push(r));

    // 5. Opción Ecobici (si hay estaciones cargadas en cache)
    const bikeRoute = findBikeRoute(origin, destination, distDirect);
    if (bikeRoute) routes.push(bikeRoute);

    // 6. Opción Colectivo (con recorridos reales del GTFS si están disponibles)
    if (distDirect > Math.min(1200, getMaxWalkRadiusMeters())) {
        const maxTotalWalkPath = getMaxWalkPathMeters();
        const busOptionsFn = typeof findBusRouteOptions === 'function' ? findBusRouteOptions : globalThis.findBusRouteOptions;
        const busRoutes = (typeof busOptionsFn === 'function' ? await busOptionsFn(origin, destination) : [])
            .map(colorBusLegs)
            .filter(route => getRouteTotalWalkMeters(route) <= maxTotalWalkPath);
        const nearbySingleBusRoutes = busRoutes
            .map(route => getNearbySingleBusRoute(route, destination))
            .filter(Boolean)
            .sort(compareDirectionsRoutes);
        const busRoutesToShow = nearbySingleBusRoutes.length > 0
            ? nearbySingleBusRoutes.slice(0, 4)
            : busRoutes;
        // Deduplicar ramales que usan las mismas líneas base (ej: 114A+19 vs 114B+19 → solo el mejor)
        const seenBusBases = new Map();
        for (const r of busRoutesToShow) {
            const key = getRouteBusLinesKey(r);
            const existing = seenBusBases.get(key);
            if (!existing || compareDirectionsRoutes(r, existing) < 0) {
                seenBusBases.set(key, r);
            }
        }
        seenBusBases.forEach(r => routes.push(r));
    }

    return selectTopDirectionsRoutes(routes, 3);
}

function collectLineDirectionStops(stationIds, stations, fromIdx, toIdx) {
    const step = toIdx > fromIdx ? 1 : -1;
    const downstreamStopNames = [];
    const upstreamStopNames = [];
    for (let i = fromIdx + step; i >= 0 && i < stationIds.length; i += step) {
        const name = stations[stationIds[i]]?.name;
        if (name) downstreamStopNames.push(name);
    }
    for (let i = fromIdx - step; i >= 0 && i < stationIds.length; i -= step) {
        const name = stations[stationIds[i]]?.name;
        if (name) upstreamStopNames.push(name);
    }
    const terminalId = step > 0 ? stationIds[stationIds.length - 1] : stationIds[0];
    const headsign = stations[terminalId]?.name || 'Cabecera';
    return { headsign, downstreamStopNames, upstreamStopNames };
}

function findSubteDirectRoutes(origin, destination) {
    const subteStatic = globalThis.cache?.subteStatic;
    const lines = subteStatic?.lines || {};
    const stations = subteStatic?.stations || {};
    if (!lines || Object.keys(lines).length === 0) return [];

    const candidates = [];

    for (const [lineId, line] of Object.entries(lines)) {
        const stationIds = line.stations || line.stationIds || [];
        if (!Array.isArray(stationIds) || stationIds.length < 2) continue;

        const stationsWithDist = stationIds.map((id, idx) => {
            const st = stations[id];
            if (!st || !Number.isFinite(st.lat) || !Number.isFinite(st.lon)) return null;
            const dO = haversineMeters(origin.lat, origin.lon, st.lat, st.lon);
            const dD = haversineMeters(destination.lat, destination.lon, st.lat, st.lon);
            return { id, idx, name: st.name, lat: st.lat, lon: st.lon, dO, dD };
        }).filter(Boolean);

        // Estación de subida/bajada cuya caminata total (origen + destino) no supere las cuadras elegidas
        const maxWalkRadius = getMaxWalkRadiusMeters();
        const nearOrigin = stationsWithDist.filter(s => s.dO <= maxWalkRadius).sort((a, b) => a.dO - b.dO);
        const nearDest = stationsWithDist.filter(s => s.dD <= maxWalkRadius).sort((a, b) => a.dD - b.dD);

        if (nearOrigin.length === 0 || nearDest.length === 0) continue;

        const origSt = nearOrigin[0];
        const destSt = nearDest[0];

        if (origSt.id === destSt.id) continue;
        if (origSt.dO + destSt.dD > maxWalkRadius) continue;

        const stationsCount = Math.abs(destSt.idx - origSt.idx);
        if (stationsCount === 0) continue;

        const walk1Dist = Math.round(origSt.dO * 1.25);
        const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
        const subteMin = Math.round(stationsCount * 2.2);
        const walk2Dist = Math.round(destSt.dD * 1.25);
        const walk2Min = Math.max(1, Math.round(walk2Dist / 80));
        const totalDurationMin = walk1Min + 3 + subteMin + walk2Min; // 3 min espera promedio

        const lineShort = line.short || lineId.replace('Linea', '');
        const lineColor = line.color || SUBTE_FALLBACK_COLORS[lineId] || '#008033';

        // Coordenadas y paradas del tramo en subte
        const startIdx = Math.min(origSt.idx, destSt.idx);
        const endIdx = Math.max(origSt.idx, destSt.idx);
        const subteCoords = [];
        const subteStops = [];
        for (let i = startIdx; i <= endIdx; i++) {
            const sId = stationIds[i];
            const s = stations[sId];
            if (s) {
                subteCoords.push([s.lat, s.lon]);
                const role = (sId === origSt.id) ? 'board' : (sId === destSt.id) ? 'alight' : 'waypoint';
                subteStops.push({ id: sId, name: s.name, lat: s.lat, lon: s.lon, role });
            }
        }
        if (origSt.idx > destSt.idx) {
            subteCoords.reverse();
            subteStops.reverse();
        }

        // Cabecera y estaciones en el sentido de viaje para filtrar arribos en vivo
        const { headsign, downstreamStopNames, upstreamStopNames } = collectLineDirectionStops(
            stationIds, stations, origSt.idx, destSt.idx
        );

        candidates.push({
            id: `subte-direct-${lineId}`,
            type: 'subte',
            title: `Subte Línea ${lineShort}`,
            durationMin: totalDurationMin,
            distanceMeters: walk1Dist + walk2Dist + Math.round(stationsCount * 800),
            summaryPills: [
                { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                { icon: '🚇', text: `Línea ${lineShort} (${stationsCount} est.)`, color: lineColor },
                { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
            ],
            legs: [
                {
                    mode: 'walk',
                    distanceMeters: walk1Dist,
                    durationMin: walk1Min,
                    fromName: origin.label || 'Origen',
                    toName: `Estación ${origSt.name}`,
                    coords: [[origin.lat, origin.lon], [origSt.lat, origSt.lon]]
                },
                {
                    mode: 'subte',
                    lineId,
                    lineName: `Línea ${lineShort}`,
                    color: lineColor,
                    stationsCount,
                    boardStopId: origSt.id,
                    boardStopName: origSt.name,
                    fromName: `Estación ${origSt.name}`,
                    toName: `Estación ${destSt.name}`,
                    headsign,
                    downstreamStopNames,
                    upstreamStopNames,
                    durationMin: subteMin,
                    coords: subteCoords,
                    stops: subteStops
                },
                {
                    mode: 'walk',
                    distanceMeters: walk2Dist,
                    durationMin: walk2Min,
                    fromName: `Estación ${destSt.name}`,
                    toName: destination.label || 'Destino',
                    coords: [[destSt.lat, destSt.lon], [destination.lat, destination.lon]]
                }
            ],
            steps: [
                { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} hasta Estación ${origSt.name} (~${walk1Min} min)` },
                { icon: '🚇', text: `Tomar Subte Línea ${lineShort} hacia ${headsign} (${stationsCount} estaciones, ~${subteMin} min)` },
                { icon: '🚶', text: `Bajar en Estación ${destSt.name} y caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
            ]
        });
    }

    candidates.sort((a, b) => a.durationMin - b.durationMin);
    return candidates.slice(0, 2);
}

function buildSubteLegSegment(stationIds, fromStation, toStation, stations) {
    const fromIndex = stationIds.indexOf(fromStation.id);
    const toIndex = stationIds.indexOf(toStation.id);
    if (fromIndex < 0 || toIndex < 0) return null;

    const step = fromIndex <= toIndex ? 1 : -1;
    const stops = [];
    for (let index = fromIndex; ; index += step) {
        const id = stationIds[index];
        const station = stations[id];
        if (station && Number.isFinite(station.lat) && Number.isFinite(station.lon)) {
            stops.push({
                id,
                name: station.name,
                lat: station.lat,
                lon: station.lon,
                role: id === fromStation.id ? 'board' : id === toStation.id ? 'alight' : 'waypoint'
            });
        }
        if (index === toIndex) break;
    }
    if (stops.length < 2) return null;
    return {
        coords: stops.map(stop => [stop.lat, stop.lon]),
        stops,
        stationsCount: stops.length - 1
    };
}

function findSubteTransferRoutes(origin, destination) {
    const subteStatic = globalThis.cache?.subteStatic;
    const lines = subteStatic?.lines || {};
    const stations = subteStatic?.stations || {};
    if (!lines || Object.keys(lines).length === 0) return [];

    const routes = [];
    const maxWalkRadius = getMaxWalkRadiusMeters();
    const getNearestStations = (stationIds, point) => stationIds
        .map(id => {
            const station = stations[id];
            if (!station || !Number.isFinite(station.lat) || !Number.isFinite(station.lon)) return null;
            return {
                ...station,
                id,
                distance: haversineMeters(point.lat, point.lon, station.lat, station.lon)
            };
        })
        .filter(station => station && station.distance <= maxWalkRadius)
        .sort((a, b) => a.distance - b.distance);

    // Buscar estación 1 cerca de origen y estación 2 cerca de destino en diferentes líneas
    for (const [line1Id, line1] of Object.entries(lines)) {
        const stIds1 = line1.stations || line1.stationIds || [];
        const near1 = getNearestStations(stIds1, origin);
        if (near1.length === 0) continue;
        const startSt = near1[0];

        for (const [line2Id, line2] of Object.entries(lines)) {
            if (line1Id === line2Id) continue;
            const stIds2 = line2.stations || line2.stationIds || [];
            const near2 = getNearestStations(stIds2, destination);
            if (near2.length === 0) continue;
            const endSt = near2[0];
            if (startSt.distance + endSt.distance > maxWalkRadius) continue;

            // Buscar un nodo de combinación común
            for (const hub of SUBTE_TRANSFER_HUBS) {
                const findHubStation = stationIds => stationIds
                    .map(id => ({ ...stations[id], id }))
                    .find(station => station && hub.matchNames.some(match =>
                        normalizeText(station.name).includes(normalizeText(match))
                    ));
                const hubStationL1 = findHubStation(stIds1);
                const hubStationL2 = findHubStation(stIds2);

                if (hubStationL1 && hubStationL2 && hubStationL1.name !== startSt.name && hubStationL2.name !== endSt.name) {
                    const firstSegment = buildSubteLegSegment(stIds1, startSt, hubStationL1, stations);
                    const secondSegment = buildSubteLegSegment(stIds2, hubStationL2, endSt, stations);
                    if (!firstSegment || !secondSegment) continue;

                    const walk1Dist = Math.round(startSt.distance * 1.25);
                    const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
                    const walk2Dist = Math.round(endSt.distance * 1.25);
                    const walk2Min = Math.max(1, Math.round(walk2Dist / 80));

                    const l1Short = line1.short || line1Id.replace('Linea', '');
                    const l2Short = line2.short || line2Id.replace('Linea', '');
                    const l1Color = line1.color || SUBTE_FALLBACK_COLORS[line1Id] || '#0072ce';
                    const l2Color = line2.color || SUBTE_FALLBACK_COLORS[line2Id] || '#eb1923';
                    const firstRideMin = Math.max(2, Math.round(firstSegment.stationsCount * 2.2));
                    const secondRideMin = Math.max(2, Math.round(secondSegment.stationsCount * 2.2));

                    const durationMin = walk1Min + 3 + firstRideMin + 4 + secondRideMin + walk2Min;
                    const firstDir = collectLineDirectionStops(
                        stIds1, stations, stIds1.indexOf(startSt.id), stIds1.indexOf(hubStationL1.id)
                    );
                    const secondDir = collectLineDirectionStops(
                        stIds2, stations, stIds2.indexOf(hubStationL2.id), stIds2.indexOf(endSt.id)
                    );

                    routes.push({
                        id: `subte-transfer-${line1Id}-${line2Id}`,
                        type: 'subte',
                        title: `Subte Líneas ${l1Short} y ${l2Short}`,
                        durationMin,
                        distanceMeters: walk1Dist + walk2Dist
                            + (firstSegment.stationsCount + secondSegment.stationsCount) * 800,
                        summaryPills: [
                            { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                            { icon: '🚇', text: `Línea ${l1Short}`, color: l1Color },
                            { icon: '🔄', text: 'Comb.', color: '#475569' },
                            { icon: '🚇', text: `Línea ${l2Short}`, color: l2Color },
                            { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
                        ],
                        legs: [
                            {
                                mode: 'walk',
                                distanceMeters: walk1Dist,
                                durationMin: walk1Min,
                                fromName: origin.label || 'Origen',
                                toName: `Estación ${startSt.name}`,
                                coords: [[origin.lat, origin.lon], [startSt.lat, startSt.lon]]
                            },
                            {
                                mode: 'subte',
                                lineId: line1Id,
                                lineName: `Línea ${l1Short}`,
                                color: l1Color,
                                stationsCount: firstSegment.stationsCount,
                                boardStopId: startSt.id,
                                boardStopName: startSt.name,
                                fromName: `Estación ${startSt.name}`,
                                toName: `Estación ${hubStationL1.name}`,
                                headsign: firstDir.headsign,
                                downstreamStopNames: firstDir.downstreamStopNames,
                                upstreamStopNames: firstDir.upstreamStopNames,
                                durationMin: firstRideMin,
                                coords: firstSegment.coords,
                                stops: firstSegment.stops
                            },
                            {
                                mode: 'subte',
                                isTransfer: true,
                                lineId: line2Id,
                                lineName: `Línea ${l2Short}`,
                                color: l2Color,
                                stationsCount: secondSegment.stationsCount,
                                boardStopId: hubStationL2.id,
                                boardStopName: hubStationL2.name,
                                fromName: `Estación ${hubStationL2.name}`,
                                toName: `Estación ${endSt.name}`,
                                headsign: secondDir.headsign,
                                downstreamStopNames: secondDir.downstreamStopNames,
                                upstreamStopNames: secondDir.upstreamStopNames,
                                durationMin: secondRideMin,
                                coords: secondSegment.coords,
                                stops: secondSegment.stops
                            },
                            {
                                mode: 'walk',
                                distanceMeters: walk2Dist,
                                durationMin: walk2Min,
                                fromName: `Estación ${endSt.name}`,
                                toName: destination.label || 'Destino',
                                coords: [[endSt.lat, endSt.lon], [destination.lat, destination.lon]]
                            }
                        ],
                        steps: [
                            { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} hasta Estación ${startSt.name}` },
                            { icon: '🚇', text: `Tomar Subte Línea ${l1Short} hasta combinación en ${hub.name}` },
                            { icon: '🔄', text: `Combinar con Subte Línea ${l2Short} (~4 min)` },
                            { icon: '🚇', text: `Viajar en Línea ${l2Short} hasta Estación ${endSt.name}` },
                            { icon: '🚶', text: `Caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
                        ]
                    });
                    break;
                }
            }
        }
    }

    routes.sort((a, b) => a.durationMin - b.durationMin);
    return routes.slice(0, 1);
}

function findTrainDirectRoutes(origin, destination) {
    const trainStatic = globalThis.cache?.trainStatic;
    const lines = trainStatic?.lines || {};
    const stations = trainStatic?.stations || {};
    if (!lines || Object.keys(lines).length === 0) return [];

    const routes = [];

    for (const [lineKey, line] of Object.entries(lines)) {
        const stIds = line.stations || line.stationIds || [];
        if (!Array.isArray(stIds) || stIds.length < 2) continue;

        const stWithDist = stIds.map((id, idx) => {
            const s = stations[id];
            if (!s || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) return null;
            const dO = haversineMeters(origin.lat, origin.lon, s.lat, s.lon);
            const dD = haversineMeters(destination.lat, destination.lon, s.lat, s.lon);
            return { id, idx, name: s.name, lat: s.lat, lon: s.lon, dO, dD };
        }).filter(Boolean);

        const maxWalkRadius = getMaxWalkRadiusMeters();
        const nearO = stWithDist.filter(s => s.dO <= maxWalkRadius).sort((a, b) => a.dO - b.dO);
        const nearD = stWithDist.filter(s => s.dD <= maxWalkRadius).sort((a, b) => a.dD - b.dD);

        if (nearO.length === 0 || nearD.length === 0) continue;
        const origSt = nearO[0];
        const destSt = nearD[0];
        if (origSt.id === destSt.id) continue;
        if (origSt.dO + destSt.dD > maxWalkRadius) continue;

        const stationsCount = Math.abs(destSt.idx - origSt.idx);
        if (stationsCount === 0) continue;

        const walk1Dist = Math.round(origSt.dO * 1.25);
        const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
        const trainMin = Math.round(stationsCount * 2.8);
        const walk2Dist = Math.round(destSt.dD * 1.25);
        const walk2Min = Math.max(1, Math.round(walk2Dist / 80));
        const totalDurationMin = walk1Min + 6 + trainMin + walk2Min; // 6 min espera promedio tren

        const trainName = line.name || `Tren ${line.short || lineKey}`;
        const lineColor = line.color || TRAIN_FALLBACK_COLORS[lineKey] || '#0080c8';

        const startIdx = Math.min(origSt.idx, destSt.idx);
        const endIdx = Math.max(origSt.idx, destSt.idx);
        const trainCoords = [];
        const trainStops = [];
        for (let i = startIdx; i <= endIdx; i++) {
            const sId = stIds[i];
            const s = stations[sId];
            if (s) {
                trainCoords.push([s.lat, s.lon]);
                const role = (sId === origSt.id) ? 'board' : (sId === destSt.id) ? 'alight' : 'waypoint';
                trainStops.push({ id: sId, name: s.name, lat: s.lat, lon: s.lon, role });
            }
        }
        if (origSt.idx > destSt.idx) {
            trainCoords.reverse();
            trainStops.reverse();
        }

        const trainDir = collectLineDirectionStops(stIds, stations, origSt.idx, destSt.idx);

        routes.push({
            id: `train-${lineKey}`,
            type: 'train',
            title: trainName,
            durationMin: totalDurationMin,
            distanceMeters: walk1Dist + walk2Dist + Math.round(stationsCount * 1400),
            summaryPills: [
                { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                { icon: '🚆', text: `${trainName} (${stationsCount} est.)`, color: lineColor },
                { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
            ],
            legs: [
                {
                    mode: 'walk',
                    distanceMeters: walk1Dist,
                    durationMin: walk1Min,
                    fromName: origin.label || 'Origen',
                    toName: `Estación ${origSt.name}`,
                    coords: [[origin.lat, origin.lon], [origSt.lat, origSt.lon]]
                },
                {
                    mode: 'train',
                    lineId: lineKey,
                    lineName: trainName,
                    color: lineColor,
                    stationsCount,
                    boardStopId: origSt.id,
                    boardStopName: origSt.name,
                    fromName: `Estación ${origSt.name}`,
                    toName: `Estación ${destSt.name}`,
                    headsign: trainDir.headsign,
                    downstreamStopNames: trainDir.downstreamStopNames,
                    upstreamStopNames: trainDir.upstreamStopNames,
                    durationMin: trainMin,
                    coords: trainCoords,
                    stops: trainStops
                },
                {
                    mode: 'walk',
                    distanceMeters: walk2Dist,
                    durationMin: walk2Min,
                    fromName: `Estación ${destSt.name}`,
                    toName: destination.label || 'Destino',
                    coords: [[destSt.lat, destSt.lon], [destination.lat, destination.lon]]
                }
            ],
            steps: [
                { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} hasta Estación ${origSt.name} (~${walk1Min} min)` },
                { icon: '🚆', text: `Tomar ${trainName} hasta Estación ${destSt.name} (${stationsCount} estaciones, ~${trainMin} min)` },
                { icon: '🚶', text: `Caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
            ]
        });
    }

    routes.sort((a, b) => a.durationMin - b.durationMin);
    return routes.slice(0, 1);
}

Object.assign(globalThis, { calculateDirectionsRoutes, computeRoutes, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, findTrainDirectRoutes });
export { calculateDirectionsRoutes, computeRoutes, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, findTrainDirectRoutes };
