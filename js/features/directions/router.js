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
    mergeSameLineBusRoutes,
    colorBusLegs,
    getNearbySingleBusRoute,
    compareDirectionsRoutes,
    selectTopDirectionsRoutes
} from './scoring.js';
import { findBikeRoute, enrichBikeRouteWithStreetOrLane } from './bike-router.js';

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
    if (typeof setFieldStatus === 'function') {
        setFieldStatus('origin', '', 'info');
        setFieldStatus('destination', '', 'info');
    }
    directionsState.expandedCardSections?.clear?.();
    if (typeof renderRecentDestinations === 'function') renderRecentDestinations();
    directionsState.isRouting = true;
    directionsState.step = 'options';
    directionsState.selectedRouteIndex = null;
    directionsState.cameraMode = 'boarding';
    directionsState.userMovedCamera = false;
    stopDirectionsMapPick();
    if (typeof syncDirectionsEmptySheetState === 'function') syncDirectionsEmptySheetState();
    if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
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
        // Cargar horarios de subte en tiempo real solo si no están frescos (ej. ya precargados al ubicar al usuario)
        const subteAgeMs = Date.now() - Number(globalThis.cache?.subteFetchedAt || 0);
        if (subteAgeMs > 25000 && typeof refreshSubteNow === 'function') {
            loadPromises.push(refreshSubteNow({ force: true }).catch(() => {}));
        }
        // Disparar /planificar-colectivo en paralelo con la carga de fuentes para no esperar a GCBA antes de consultar D1
        const preDistDirect = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon);
        const busOptionsFn = typeof findBusRouteOptions === 'function' ? findBusRouteOptions : globalThis.findBusRouteOptions;
        const prestartedBusPromise = (preDistDirect >= MIN_TRANSIT_DIRECT_METERS
            && preDistDirect > Math.min(1200, getMaxWalkRadiusMeters())
            && typeof busOptionsFn === 'function')
            ? Promise.resolve(busOptionsFn(origin, destination)).catch(() => [])
            : null;
        // Cargar posiciones en vivo de colectivos para estimar en cuánto viene el próximo
        const busCacheAgeMs = Date.now() - Number(globalThis.cache?.busFetchedAt || 0);
        const isBusCacheEmpty = !Array.isArray(globalThis.cache?.bus) || globalThis.cache.bus.length === 0;
        const needsBusSnapshot = isBusCacheEmpty || busCacheAgeMs > 30000;
        let busFetchPromise = null;
        if (needsBusSnapshot && typeof fetchBusSnapshot === 'function' && typeof updateBusCache === 'function') {
            // Si el caché está vacío usamos fastSimple (omite el doble snapshot KV) para que los bondis aparezcan en < 1 s.
            busFetchPromise = fetchBusSnapshot({ fastSimple: isBusCacheEmpty }).then(snapshot => {
                if (snapshot) updateBusCache(snapshot);
                if (directionsState.isOpen && directionsState.routingRequestId === routingId && directionsState.routes.length > 0) {
                    refreshDirectionsTimings();
                    const activeRoute = Number.isInteger(directionsState.selectedRouteIndex)
                        ? directionsState.routes[directionsState.selectedRouteIndex]
                        : null;
                    if (activeRoute && !directionsState.userMovedCamera && directionsState.cameraMode === 'boarding'
                        && typeof applyDirectionsCameraFocus === 'function') {
                        applyDirectionsCameraFocus(activeRoute, { mode: 'boarding' });
                    }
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

        const routes = await computeRoutes(origin, destination, prestartedBusPromise);
        if (directionsState.routingRequestId !== routingId) return;

        // Cargar arribos en tiempo real para las líneas de tren recomendadas sin bloquear los resultados (>1.5 s sigue en segundo plano)
        const noRealtimeLines = new Set(
            (globalThis.APP_CONFIG?.FEATURES?.trainLinesWithoutRealtime || []).map(x => String(x).toUpperCase())
        );
        const recommendedTrainLegs = routes
            .flatMap(r => (r.legs || []).filter(l => l && l.mode === 'train'))
            .filter(l => !l.lineId || !noRealtimeLines.has(String(l.lineId).toUpperCase()));
        if (recommendedTrainLegs.length > 0) {
            const trainLivePromise = (async () => {
                let updated = false;
                if (typeof fetchAPI === 'function' && typeof getAppPath === 'function') {
                    const trainPath = getAppPath('trainLineArrivals', '/trenes/arribosLinea');
                    const trainLineIds = Array.from(new Set(recommendedTrainLegs.map(l => l.lineId).filter(Boolean)));
                    if (trainLineIds.length > 0) {
                        await Promise.all(trainLineIds.map(l => fetchAPI(`${trainPath}?linea=${encodeURIComponent(l)}`)))
                            .then(responses => {
                                responses.forEach(res => {
                                    if (res?.success && typeof storeTrainLineArrivals === 'function') {
                                        storeTrainLineArrivals(res.data);
                                        updated = true;
                                    }
                                });
                            }).catch(() => {});
                    }
                }
                if (directionsState.routingRequestId !== routingId) return;
                if (typeof getTrainArrivalsForStation === 'function') {
                    const missingTrainStations = recommendedTrainLegs
                        .filter(leg => leg.boardStopId && !globalThis.cache?.trainArrivalsByStation?.[leg.boardStopId]?.data)
                        .slice(0, 2);
                    if (missingTrainStations.length > 0) {
                        await Promise.all(missingTrainStations.map(leg => {
                            const st = globalThis.cache?.trainStatic?.stations?.[leg.boardStopId];
                            if (!st) return Promise.resolve();
                            return getTrainArrivalsForStation({ ...st, id: leg.boardStopId, lineId: leg.lineId })
                                .then(data => { if (data) updated = true; })
                                .catch(() => {});
                        }));
                    }
                }
                if (updated && directionsState.isOpen && directionsState.routingRequestId === routingId && directionsState.routes.length > 0) {
                    refreshDirectionsTimings();
                }
            })().catch(() => {});

            if (typeof setTimeout === 'function') {
                await Promise.race([
                    trainLivePromise,
                    new Promise(resolve => setTimeout(resolve, 1500))
                ]);
            } else {
                await trainLivePromise;
            }
            if (directionsState.routingRequestId !== routingId) return;
        }

        if (routes.length > 0) {
            const bikeRoutesToEnrich = routes.filter(r => r && r.type === 'bike');
            await Promise.all([
                enrichRouteWalkingLegs(routes[0]),
                ...bikeRoutesToEnrich.map(r => (typeof enrichBikeRouteWithStreetOrLane === 'function' ? enrichBikeRouteWithStreetOrLane(r) : null))
            ]);
            if (directionsState.routingRequestId !== routingId) return;
        }

        const syncNowMs = Date.now();
        let finalRoutes = routes;
        if (typeof computeRouteDepartureTiming === 'function' && typeof syncRouteDurationWithTiming === 'function') {
            for (const r of routes) {
                const t = computeRouteDepartureTiming(r, syncNowMs);
                syncRouteDurationWithTiming(r, t, syncNowMs);
                r._timing = t;
            }
            if (routes.length > 1) {
                routes.forEach(r => { delete r.tag; delete r.tagClass; });
                finalRoutes = selectTopDirectionsRoutes(routes, routes.length);
            }
        }

        directionsState.routes = finalRoutes;
        directionsState.modeFilter = 'all';
        directionsState.visibleCount = 8;
        directionsState.comparedRouteIndices = new Set();
        directionsState.selectedRouteIndex = finalRoutes.length > 0 ? 0 : null;
        directionsState.cameraMode = 'boarding';
        directionsState.userMovedCamera = false;
        directionsState.isRouting = false;
        directionsState.step = finalRoutes.length > 0 ? 'route' : 'options';

        if (typeof hideSuggestions === 'function') hideSuggestions();
        const pendingBranch = directionsState.pendingPreferredBranch;
        directionsState.pendingPreferredBranch = null;
        let restoredBranchApplied = false;
        if (pendingBranch?.line && finalRoutes.length > 0) {
            const targetLineUp = String(pendingBranch.line).toUpperCase();
            const targetBase = String(pendingBranch.lineBase || targetLineUp.replace(/[^0-9]/g, '')).toUpperCase();
            let matchIdx = finalRoutes.findIndex(r => (r.legs || []).some(l => {
                if (l?.mode !== 'bus') return false;
                const branchList = Array.isArray(l._allBranches) ? l._allBranches : (Array.isArray(l.validBranches) ? l.validBranches : []);
                if (branchList.some(b => String(b?.line || '').toUpperCase() === targetLineUp)) return true;
                const cleanLine = String(l.lineName || '').replace(/^Línea\s*/i, '').trim().toUpperCase();
                return cleanLine === targetLineUp;
            }));
            if (matchIdx < 0 && targetBase) {
                matchIdx = finalRoutes.findIndex(r => (r.legs || []).some(l => {
                    if (l?.mode !== 'bus') return false;
                    const cleanBase = String(l.lineName || '').replace(/[^0-9]/g, '').toUpperCase();
                    if (cleanBase !== targetBase) return false;
                    if (pendingBranch.serviceTier && r.serviceTier && r.serviceTier !== pendingBranch.serviceTier) return false;
                    return true;
                }));
            }
            if (matchIdx >= 0) {
                // Subir el ramal guardado al principio de la lista para que se vea inmediatamente al abrir el favorito.
                if (matchIdx > 0) {
                    const [preferredRoute] = finalRoutes.splice(matchIdx, 1);
                    finalRoutes.unshift(preferredRoute);
                    matchIdx = 0;
                }
                directionsState.selectedRouteIndex = matchIdx;
                const matchedRoute = finalRoutes[matchIdx];
                const busLeg = (matchedRoute.legs || []).find(l => l?.mode === 'bus');
                const branchList = Array.isArray(busLeg?._allBranches) ? busLeg._allBranches : (Array.isArray(busLeg?.validBranches) ? busLeg.validBranches : []);
                const hasExact = branchList.some(b => String(b?.line || '').toUpperCase() === targetLineUp);
                if (hasExact && typeof selectDirectionsBusBranch === 'function') {
                    if (typeof syncDirectionsEmptySheetState === 'function') syncDirectionsEmptySheetState();
                    syncDirectionsStepperUI();
                    if (typeof renderDirectionsModeTabs === 'function') renderDirectionsModeTabs();
                    selectDirectionsBusBranch(matchIdx, pendingBranch.line);
                    restoredBranchApplied = true;
                } else if (busLeg) {
                    busLeg.selectedBranch = pendingBranch.line;
                }
            }
        }

        if (!restoredBranchApplied) {
            if (typeof syncDirectionsEmptySheetState === 'function') syncDirectionsEmptySheetState();
            syncDirectionsStepperUI();
            if (typeof renderDirectionsModeTabs === 'function') renderDirectionsModeTabs();
            renderDirectionsResults();
            if (typeof syncDirectionsSaveTripButton === 'function') syncDirectionsSaveTripButton();
        }
        const sheetBody = document.getElementById('sheet-body');
        if (sheetBody) sheetBody.scrollTop = 0;
        if (isMobileSheetViewport() && typeof remeasureSheet === 'function') {
            remeasureSheet();
        }
        if (directionsState.isOpen && finalRoutes.length > 0) {
            startDirectionsTimingLoop();
            if (typeof scheduleNextRefresh === 'function') scheduleNextRefresh();
        }

        // Enriquecer en segundo plano la caminata a la parada de las demás opciones visibles
        if (finalRoutes.length > 1) {
            enrichAccessWalkingLegsForRoutes(finalRoutes.slice(1, 4), routingId);
        }

        // Dibujar inmediatamente la ruta recomendada (o el ramal guardado) + alternativas en el mapa.
        if (!restoredBranchApplied) {
            if (finalRoutes.length > 0) {
                const drawIdx = Number.isInteger(directionsState.selectedRouteIndex) ? directionsState.selectedRouteIndex : 0;
                drawDirectionsRoute(finalRoutes[drawIdx] || finalRoutes[0], { fitBounds: true });
            } else {
                clearDirectionsMapOverlay();
            }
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

const MIN_TRANSIT_DIRECT_METERS = 400;
const MAX_WALK_OPTION_DURATION_MIN = 60;

async function computeRoutes(origin, destination, prestartedBusPromise = null) {
    const distDirect = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon);

    const routes = [];

    // 1. Opción Caminando (solo si es razonablemente caminable: <= 60 min)
    const walkDist = Math.round(distDirect * 1.25);
    const walkDurationMin = Math.max(1, Math.round(walkDist / 80));
    if (walkDurationMin <= MAX_WALK_OPTION_DURATION_MIN) {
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
    }

    // Viajes de menos de 400 m (o mismo punto): solo caminando, evitar bucles absurdos en transporte.
    if (distDirect < MIN_TRANSIT_DIRECT_METERS) {
        return selectTopDirectionsRoutes(routes, 12);
    }

    const transitCandidates = [];

    // 2. Opción Subte Directo
    const subteDirectRoutes = findSubteDirectRoutes(origin, destination);
    subteDirectRoutes.forEach(r => transitCandidates.push(r));

    // 3. Opción Subte con Transbordo (si la distancia es relevante)
    if (subteDirectRoutes.length === 0 || distDirect > 3000) {
        const subteTransferRoutes = findSubteTransferRoutes(origin, destination);
        subteTransferRoutes.forEach(r => transitCandidates.push(r));
    }

    // 4. Opción Tren (directo y entre ramales conectados de la misma línea)
    const trainRoutes = findTrainDirectRoutes(origin, destination);
    trainRoutes.forEach(r => transitCandidates.push(r));

    // 4b. Combinación intermodal Tren ↔ Subte para viajes GBA ↔ CABA sin tren ni subte directo
    if (distDirect > 2500 && trainRoutes.length === 0 && subteDirectRoutes.length === 0) {
        const intermodalRoutes = findTrainSubteIntermodalRoutes(origin, destination);
        intermodalRoutes.forEach(r => transitCandidates.push(r));
    }

    // 5. Opción Ecobici (si hay estaciones cargadas en cache)
    const bikeRoute = findBikeRoute(origin, destination, distDirect);
    if (bikeRoute) transitCandidates.push(bikeRoute);

    // 6. Opción Colectivo (con recorridos reales del GTFS si están disponibles)
    if (distDirect > Math.min(1200, getMaxWalkRadiusMeters())) {
        const maxTotalWalkPath = getMaxWalkPathMeters();
        const busOptionsFn = typeof findBusRouteOptions === 'function' ? findBusRouteOptions : globalThis.findBusRouteOptions;
        const rawBusRoutes = (prestartedBusPromise
            ? await prestartedBusPromise
            : (typeof busOptionsFn === 'function' ? await busOptionsFn(origin, destination) : []))
            .map(colorBusLegs);
        const strictBusRoutes = rawBusRoutes.filter(route => getRouteTotalWalkMeters(route) <= maxTotalWalkPath + 5);
        const hasStrictDirect = strictBusRoutes.some(r => (r.legs || []).filter(l => l.mode === 'bus').length === 1);
        const softDirectFallback = hasStrictDirect
            ? []
            : rawBusRoutes.filter(route =>
                route.softWalk
                && (route.legs || []).filter(l => l.mode === 'bus').length === 1
                && getRouteTotalWalkMeters(route) <= Math.round(maxTotalWalkPath * 1.35) + 5
            );
        const busRoutes = strictBusRoutes.length > 0 && hasStrictDirect
            ? strictBusRoutes
            : (softDirectFallback.length > 0 ? softDirectFallback : strictBusRoutes);
        const normalizedBusRoutes = busRoutes.map(route => getNearbySingleBusRoute(route, destination) || route);
        const nearbySingleBusRoutes = busRoutes
            .map(route => getNearbySingleBusRoute(route, destination))
            .filter(Boolean)
            .sort(compareDirectionsRoutes);
        const busRoutesToShow = nearbySingleBusRoutes.length >= 2
            ? nearbySingleBusRoutes.slice(0, 8)
            : normalizedBusRoutes;
        // Deduplicar ramales que usan las mismas líneas base (fusiona Común + Rápido/Expreso en una sola tarjeta)
        const seenBusBases = new Map();
        for (const r of busRoutesToShow) {
            const key = getRouteBusLinesKey(r);
            const existing = seenBusBases.get(key);
            if (!existing) {
                seenBusBases.set(key, r);
            } else if (typeof mergeSameLineBusRoutes === 'function') {
                seenBusBases.set(key, mergeSameLineBusRoutes(existing, r));
            } else if (compareDirectionsRoutes(r, existing) < 0) {
                seenBusBases.set(key, r);
            }
        }
        seenBusBases.forEach(r => transitCandidates.push(r));
    }

    // Nunca recomendar un transporte si implica caminar igual o más que ir directo a pie
    for (const candidate of transitCandidates) {
        const totalWalk = getRouteTotalWalkMeters(candidate);
        if (walkDist > 0 && totalWalk >= walkDist) continue;
        routes.push(candidate);
    }

    return selectTopDirectionsRoutes(routes, 12);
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
            if (haversineMeters(startSt.lat, startSt.lon, endSt.lat, endSt.lon) < MIN_TRANSIT_DIRECT_METERS) continue;

            // Buscar un nodo de combinación común
            for (const hub of SUBTE_TRANSFER_HUBS) {
                const findHubStation = stationIds => stationIds
                    .map(id => ({ ...stations[id], id }))
                    .find(station => station && hub.matchNames.some(match =>
                        normalizeText(station.name).includes(normalizeText(match))
                    ));
                const hubStationL1 = findHubStation(stIds1);
                const hubStationL2 = findHubStation(stIds2);

                if (hubStationL1 && hubStationL2
                    && hubStationL1.id !== startSt.id && hubStationL2.id !== endSt.id
                    && normalizeText(hubStationL1.name) !== normalizeText(startSt.name)
                    && normalizeText(hubStationL2.name) !== normalizeText(endSt.name)) {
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

// Empalmes físicos entre ramales particionados de un mismo ferrocarril en KV (train-lines).
const TRAIN_FAMILY_JUNCTIONS = {
    mitre: [
        ['3 de febrero', 'empalme maldonado'],
        ['belgrano r', 'coghlan'],
        ['jose leon suarez', 'bancalari'],
        ['villa ballester', 'bancalari'],
        ['victoria', 'dr. albert schweitzer']
    ],
    roca: [
        ['dario santillan y maximiliano kosteki', 'hipolito yrigoyen'],
        ['lomas de zamora', 'temperley'],
        ['temperley', 'adrogue'],
        ['temperley', 'turdera'],
        ['temperley', 'hospital espanol'],
        ['ezpeleta', 'berazategui'],
        ['berazategui', 'platanos'],
        ['bosques', 'sourigues']
    ],
    sarmiento: [
        ['san antonio de padua', 'merlo'],
        ['merlo', 'paso del rey'],
        ['paso del rey', 'moreno']
    ],
    belgrano_sur: [
        ['km. 12', 'tapiales'],
        ['lugano', 'lugano']
    ]
};

function getTrainFamilyKey(lineKey, line) {
    const raw = normalizeText(`${lineKey || ''} ${line?.name || ''} ${line?.short || ''}`);
    if (raw.includes('costa')) return 'tren_de_la_costa';
    if (raw.includes('mitre')) return 'mitre';
    if (raw.includes('roca')) return 'roca';
    if (raw.includes('sarmiento')) return 'sarmiento';
    if (raw.includes('san martin')) return 'san_martin';
    if (raw.includes('belgrano norte')) return 'belgrano_norte';
    if (raw.includes('belgrano sur')) return 'belgrano_sur';
    if (raw.includes('urquiza')) return 'urquiza';
    return normalizeText(line?.name || lineKey || 'tren').replace(/\s+/g, '_');
}

function getTrainFamilyDisplayName(familyKey, fallbackLine, fallbackLineKey) {
    const labels = {
        tren_de_la_costa: 'Tren de la Costa',
        mitre: 'Mitre',
        roca: 'Roca',
        sarmiento: 'Sarmiento',
        san_martin: 'San Martín',
        belgrano_norte: 'Belgrano Norte',
        belgrano_sur: 'Belgrano Sur',
        urquiza: 'Urquiza'
    };
    if (labels[familyKey]) return labels[familyKey];
    return fallbackLine?.name || `Tren ${fallbackLine?.short || fallbackLineKey}`;
}

function buildTrainFamilyGraph(familyKey, familyEntries, stations) {
    const nodes = new Map(); // stationId -> { id, name, normName, lat, lon, lineKey, line }
    const adjacency = new Map(); // stationId -> [{ to, weight, lineKey, crossRamal }]
    const addNode = (id, lineKey, line) => {
        const s = stations[id];
        if (!s || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) return null;
        if (!nodes.has(id)) {
            nodes.set(id, {
                id,
                name: s.name || id,
                normName: normalizeText(s.name || ''),
                lat: s.lat,
                lon: s.lon,
                lineKey,
                line
            });
            adjacency.set(id, []);
        }
        return nodes.get(id);
    };
    const addEdge = (aId, bId, lineKey, crossRamal = false) => {
        if (!aId || !bId || aId === bId) return;
        const a = nodes.get(aId);
        const b = nodes.get(bId);
        if (!a || !b) return;
        const weight = Math.max(100, haversineMeters(a.lat, a.lon, b.lat, b.lon)) + (crossRamal ? 150 : 0);
        const listA = adjacency.get(aId);
        if (!listA.some(e => e.to === bId)) listA.push({ to: bId, weight, lineKey, crossRamal });
        const listB = adjacency.get(bId);
        if (!listB.some(e => e.to === aId)) listB.push({ to: aId, weight, lineKey, crossRamal });
    };

    for (const [lineKey, line] of familyEntries) {
        const stIds = line.stations || line.stationIds || [];
        if (!Array.isArray(stIds) || stIds.length < 2) continue;
        let prevValidId = null;
        for (const id of stIds) {
            const node = addNode(id, lineKey, line);
            if (!node) continue;
            if (prevValidId && prevValidId !== id) {
                addEdge(prevValidId, id, lineKey, false);
            }
            prevValidId = id;
        }
    }

    // Conectar estaciones compartidas o muy cercanas entre ramales de la misma familia (<= 350 m o igual nombre)
    const nodeList = Array.from(nodes.values());
    for (let i = 0; i < nodeList.length; i += 1) {
        for (let j = i + 1; j < nodeList.length; j += 1) {
            const a = nodeList[i];
            const b = nodeList[j];
            if (a.lineKey === b.lineKey) continue;
            const sameName = a.normName && a.normName === b.normName;
            const dist = haversineMeters(a.lat, a.lon, b.lat, b.lon);
            if (dist <= 350 || (sameName && dist <= 900)) {
                addEdge(a.id, b.id, b.lineKey, true);
            }
        }
    }

    // Conectar empalmes físicos conocidos entre ramales particionados en KV
    const junctions = TRAIN_FAMILY_JUNCTIONS[familyKey] || [];
    for (const [nameA, nameB] of junctions) {
        const matchesA = nodeList.filter(n => n.normName === nameA || n.normName.includes(nameA));
        const matchesB = nodeList.filter(n => n.normName === nameB || n.normName.includes(nameB));
        for (const a of matchesA) {
            for (const b of matchesB) {
                if (a.id !== b.id && haversineMeters(a.lat, a.lon, b.lat, b.lon) <= 8500) {
                    addEdge(a.id, b.id, b.lineKey, true);
                }
            }
        }
    }

    return { nodes, adjacency };
}

function findShortestTrainStationPath(graph, startId, endId) {
    if (!graph.nodes.has(startId) || !graph.nodes.has(endId) || startId === endId) return null;
    const dist = new Map();
    const prev = new Map();
    const visited = new Set();
    dist.set(startId, 0);

    while (visited.size < graph.nodes.size) {
        let current = null;
        let currentDist = Infinity;
        for (const [id, d] of dist.entries()) {
            if (!visited.has(id) && d < currentDist) {
                current = id;
                currentDist = d;
            }
        }
        if (!current || !Number.isFinite(currentDist)) break;
        if (current === endId) break;
        visited.add(current);

        for (const edge of (graph.adjacency.get(current) || [])) {
            if (visited.has(edge.to)) continue;
            const alt = currentDist + edge.weight;
            if (alt < (dist.get(edge.to) ?? Infinity)) {
                dist.set(edge.to, alt);
                prev.set(edge.to, current);
            }
        }
    }

    if (!prev.has(endId)) return null;
    const rawIds = [];
    for (let id = endId; id; id = prev.get(id)) {
        rawIds.push(id);
        if (id === startId) break;
    }
    if (rawIds[rawIds.length - 1] !== startId) return null;
    rawIds.reverse();

    // Deduplicar estaciones consecutivas con el mismo nombre normalizado (ej. Saenz | Saenz o nodo empalme)
    const compactIds = [];
    for (const id of rawIds) {
        const node = graph.nodes.get(id);
        const prevNode = compactIds.length > 0 ? graph.nodes.get(compactIds[compactIds.length - 1]) : null;
        if (prevNode && prevNode.normName && prevNode.normName === node?.normName) {
            if (id === endId) compactIds[compactIds.length - 1] = id;
            continue;
        }
        compactIds.push(id);
    }
    return compactIds.length >= 2 ? compactIds : null;
}

function buildTrainLegFromPath(familyKey, pathIds, graph, fallbackLine) {
    const startNode = graph.nodes.get(pathIds[0]);
    const endNode = graph.nodes.get(pathIds[pathIds.length - 1]);
    const lineKey = startNode.lineKey;
    const endLine = endNode.line || fallbackLine;
    const trainName = getTrainFamilyDisplayName(familyKey, startNode.line || fallbackLine, lineKey);
    const lineColor = startNode.line?.color || TRAIN_FALLBACK_COLORS[familyKey] || TRAIN_FALLBACK_COLORS[lineKey] || '#0080c8';

    const trainCoords = [];
    const trainStops = [];
    let railDistMeters = 0;
    for (let i = 0; i < pathIds.length; i += 1) {
        const n = graph.nodes.get(pathIds[i]);
        if (!n) continue;
        if (trainCoords.length > 0) {
            const prevPt = trainCoords[trainCoords.length - 1];
            railDistMeters += haversineMeters(prevPt[0], prevPt[1], n.lat, n.lon);
        }
        trainCoords.push([n.lat, n.lon]);
        const role = i === 0 ? 'board' : (i === pathIds.length - 1 ? 'alight' : 'waypoint');
        trainStops.push({ id: n.id, name: n.name, lat: n.lat, lon: n.lon, role });
    }

    const stationsCount = Math.max(1, trainStops.length - 1);
    const endStIds = endLine?.stations || endLine?.stationIds || [];
    const lastIdx = endStIds.indexOf(endNode.id);
    const prevIdx = pathIds.length >= 2 ? endStIds.indexOf(pathIds[pathIds.length - 2]) : -1;
    let headsign = endNode.name;
    if (lastIdx >= 0 && endStIds.length >= 2) {
        const terminalId = (prevIdx >= 0 && lastIdx < prevIdx) ? endStIds[0] : endStIds[endStIds.length - 1];
        headsign = graph.nodes.get(terminalId)?.name || endNode.name;
    }

    const downstreamStopNames = trainStops.slice(1).map(s => s.name);
    const upstreamStopNames = [];
    const startStIds = startNode.line?.stations || startNode.line?.stationIds || [];
    const boardIdx = startStIds.indexOf(startNode.id);
    const nextIdx = pathIds.length >= 2 ? startStIds.indexOf(pathIds[1]) : -1;
    if (boardIdx >= 0 && nextIdx >= 0 && boardIdx !== nextIdx) {
        const step = nextIdx > boardIdx ? 1 : -1;
        for (let i = boardIdx - step; i >= 0 && i < startStIds.length; i -= step) {
            const name = graph.nodes.get(startStIds[i])?.name;
            if (name) upstreamStopNames.push(name);
        }
    }

    const distBasedMin = Math.round(railDistMeters / 600); // ~36 km/h promedio ferroviario
    const trainMin = Math.max(3, Math.round(Math.max(stationsCount * 2.4, distBasedMin)));

    return {
        lineId: lineKey,
        lineName: trainName,
        color: lineColor,
        stationsCount,
        railDistMeters: Math.round(railDistMeters || stationsCount * 1400),
        boardStopId: startNode.id,
        boardStopName: startNode.name,
        fromName: `Estación ${startNode.name}`,
        toName: `Estación ${endNode.name}`,
        headsign,
        downstreamStopNames,
        upstreamStopNames,
        durationMin: trainMin,
        coords: trainCoords,
        stops: trainStops
    };
}

function findTrainDirectRoutes(origin, destination) {
    const trainStatic = globalThis.cache?.trainStatic;
    const lines = trainStatic?.lines || {};
    const stations = trainStatic?.stations || {};
    if (!lines || Object.keys(lines).length === 0) return [];

    const maxWalkRadius = getMaxWalkRadiusMeters();
    const families = new Map();
    for (const [lineKey, line] of Object.entries(lines)) {
        const stIds = line.stations || line.stationIds || [];
        if (!Array.isArray(stIds) || stIds.length < 2) continue;
        const familyKey = getTrainFamilyKey(lineKey, line);
        if (!families.has(familyKey)) families.set(familyKey, []);
        families.get(familyKey).push([lineKey, line]);
    }

    const routes = [];
    for (const [familyKey, familyEntries] of families.entries()) {
        const graph = buildTrainFamilyGraph(familyKey, familyEntries, stations);
        const allNodes = Array.from(graph.nodes.values());
        if (allNodes.length < 2) continue;

        const nearO = allNodes
            .map(n => ({ ...n, dO: haversineMeters(origin.lat, origin.lon, n.lat, n.lon) }))
            .filter(n => n.dO <= maxWalkRadius)
            .sort((a, b) => a.dO - b.dO);
        const nearD = allNodes
            .map(n => ({ ...n, dD: haversineMeters(destination.lat, destination.lon, n.lat, n.lon) }))
            .filter(n => n.dD <= maxWalkRadius)
            .sort((a, b) => a.dD - b.dD);

        if (nearO.length === 0 || nearD.length === 0) continue;

        const origSt = nearO[0];
        const destSt = nearD[0];
        if (origSt.id === destSt.id || (origSt.normName && origSt.normName === destSt.normName)) continue;
        if (origSt.dO + destSt.dD > maxWalkRadius) continue;

        const pathIds = findShortestTrainStationPath(graph, origSt.id, destSt.id);
        if (!pathIds) continue;

        const trainLeg = buildTrainLegFromPath(familyKey, pathIds, graph, familyEntries[0][1]);
        const walk1Dist = Math.round(origSt.dO * 1.25);
        const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
        const walk2Dist = Math.round(destSt.dD * 1.25);
        const walk2Min = Math.max(1, Math.round(walk2Dist / 80));
        const totalDurationMin = walk1Min + 6 + trainLeg.durationMin + walk2Min;

        routes.push({
            id: `train-${familyKey}`,
            type: 'train',
            title: trainLeg.lineName,
            durationMin: totalDurationMin,
            distanceMeters: walk1Dist + walk2Dist + trainLeg.railDistMeters,
            summaryPills: [
                { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                { icon: '🚆', text: `${trainLeg.lineName} (${trainLeg.stationsCount} est.)`, color: trainLeg.color },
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
                    ...trainLeg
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
                { icon: '🚆', text: `Tomar ${trainLeg.lineName} hasta Estación ${destSt.name} (${trainLeg.stationsCount} estaciones, ~${trainLeg.durationMin} min)` },
                { icon: '🚶', text: `Caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
            ]
        });
    }

    routes.sort((a, b) => a.durationMin - b.durationMin);
    return routes.slice(0, 1);
}

// Combinación intermodal Tren ↔ Subte a través de centros de trasbordo físicos (<= 450 m entre estaciones)
function findTrainSubteIntermodalRoutes(origin, destination) {
    const trainStatic = globalThis.cache?.trainStatic;
    const subteStatic = globalThis.cache?.subteStatic;
    const trainLines = trainStatic?.lines || {};
    const trainStations = trainStatic?.stations || {};
    const subteLines = subteStatic?.lines || {};
    const subteStations = subteStatic?.stations || {};
    if (Object.keys(trainLines).length === 0 || Object.keys(subteLines).length === 0) return [];

    const maxWalkRadius = getMaxWalkRadiusMeters();
    const families = new Map();
    for (const [lineKey, line] of Object.entries(trainLines)) {
        const stIds = line.stations || line.stationIds || [];
        if (!Array.isArray(stIds) || stIds.length < 2) continue;
        const familyKey = getTrainFamilyKey(lineKey, line);
        if (!families.has(familyKey)) families.set(familyKey, []);
        families.get(familyKey).push([lineKey, line]);
    }

    const candidates = [];

    const tryTrainToSubte = (originPt, destPt, reversed) => {
        // Estaciones de subte cerca de destPt
        const subteDestOptions = [];
        for (const [sLineId, sLine] of Object.entries(subteLines)) {
            const stIds = sLine.stations || sLine.stationIds || [];
            let best = null;
            for (const sid of stIds) {
                const s = subteStations[sid];
                if (!s || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
                const d = haversineMeters(destPt.lat, destPt.lon, s.lat, s.lon);
                if (d <= maxWalkRadius && (!best || d < best.d)) {
                    best = { id: sid, name: s.name, lat: s.lat, lon: s.lon, d, lineId: sLineId, line: sLine, stIds };
                }
            }
            if (best) subteDestOptions.push(best);
        }
        if (subteDestOptions.length === 0) return;

        for (const [familyKey, familyEntries] of families.entries()) {
            const graph = buildTrainFamilyGraph(familyKey, familyEntries, trainStations);
            const allTrainNodes = Array.from(graph.nodes.values());
            const nearTrain = allTrainNodes
                .map(n => ({ ...n, d: haversineMeters(originPt.lat, originPt.lon, n.lat, n.lon) }))
                .filter(n => n.d <= maxWalkRadius)
                .sort((a, b) => a.d - b.d);
            if (nearTrain.length === 0) continue;
            const trainBoard = nearTrain[0];

            for (const subteEnd of subteDestOptions) {
                if (trainBoard.d + subteEnd.d > maxWalkRadius) continue;

                // Buscar un trasbordo Tren <-> Subte (<= 450 m entre una estación del tren y una de la línea de subte)
                let bestHub = null;
                for (const tNode of allTrainNodes) {
                    if (tNode.id === trainBoard.id) continue;
                    for (const sId of subteEnd.stIds) {
                        if (sId === subteEnd.id) continue;
                        const sSt = subteStations[sId];
                        if (!sSt || !Number.isFinite(sSt.lat) || !Number.isFinite(sSt.lon)) continue;
                        const gap = haversineMeters(tNode.lat, tNode.lon, sSt.lat, sSt.lon);
                        if (gap <= 450 && (!bestHub || gap < bestHub.gap)) {
                            bestHub = { tNode, sNode: { ...sSt, id: sId }, gap };
                        }
                    }
                }
                if (!bestHub) continue;

                const trainPath = reversed
                    ? findShortestTrainStationPath(graph, bestHub.tNode.id, trainBoard.id)
                    : findShortestTrainStationPath(graph, trainBoard.id, bestHub.tNode.id);
                if (!trainPath) continue;

                const subteSeg = reversed
                    ? buildSubteLegSegment(subteEnd.stIds, subteEnd, bestHub.sNode, subteStations)
                    : buildSubteLegSegment(subteEnd.stIds, bestHub.sNode, subteEnd, subteStations);
                if (!subteSeg) continue;

                const trainLeg = buildTrainLegFromPath(familyKey, trainPath, graph, familyEntries[0][1]);
                const subteShort = subteEnd.line.short || subteEnd.lineId.replace('Linea', '');
                const subteColor = subteEnd.line.color || SUBTE_FALLBACK_COLORS[subteEnd.lineId] || '#008033';
                const subteRideMin = Math.max(2, Math.round(subteSeg.stationsCount * 2.2));
                const subteFromIdx = subteEnd.stIds.indexOf(reversed ? subteEnd.id : bestHub.sNode.id);
                const subteToIdx = subteEnd.stIds.indexOf(reversed ? bestHub.sNode.id : subteEnd.id);
                const subteDir = collectLineDirectionStops(subteEnd.stIds, subteStations, subteFromIdx, subteToIdx);
                const subteLeg = {
                    mode: 'subte',
                    isTransfer: !reversed,
                    lineId: subteEnd.lineId,
                    lineName: `Línea ${subteShort}`,
                    color: subteColor,
                    stationsCount: subteSeg.stationsCount,
                    boardStopId: reversed ? subteEnd.id : bestHub.sNode.id,
                    boardStopName: reversed ? subteEnd.name : bestHub.sNode.name,
                    fromName: `Estación ${reversed ? subteEnd.name : bestHub.sNode.name}`,
                    toName: `Estación ${reversed ? bestHub.sNode.name : subteEnd.name}`,
                    headsign: subteDir.headsign,
                    downstreamStopNames: subteDir.downstreamStopNames,
                    upstreamStopNames: subteDir.upstreamStopNames,
                    durationMin: subteRideMin,
                    coords: subteSeg.coords,
                    stops: subteSeg.stops
                };

                const walkAccessDist = Math.round((reversed ? subteEnd.d : trainBoard.d) * 1.25);
                const walkAccessMin = Math.max(1, Math.round(walkAccessDist / 80));
                const walkEgressDist = Math.round((reversed ? trainBoard.d : subteEnd.d) * 1.25);
                const walkEgressMin = Math.max(1, Math.round(walkEgressDist / 80));
                const transferWalkDist = Math.round(bestHub.gap * 1.25);
                const transferMin = Math.max(4, Math.round(transferWalkDist / 80) + 3);
                const totalDurationMin = walkAccessMin + 6 + trainLeg.durationMin + transferMin + subteRideMin + walkEgressMin;

                const firstTransit = reversed ? subteLeg : { mode: 'train', ...trainLeg };
                const secondTransit = reversed ? { mode: 'train', isTransfer: true, ...trainLeg } : subteLeg;
                const accessTarget = reversed ? `Estación ${subteEnd.name}` : `Estación ${trainBoard.name}`;
                const accessCoords = reversed
                    ? [[origin.lat, origin.lon], [subteEnd.lat, subteEnd.lon]]
                    : [[origin.lat, origin.lon], [trainBoard.lat, trainBoard.lon]];
                const egressFrom = reversed ? `Estación ${trainBoard.name}` : `Estación ${subteEnd.name}`;
                const egressCoords = reversed
                    ? [[trainBoard.lat, trainBoard.lon], [destination.lat, destination.lon]]
                    : [[subteEnd.lat, subteEnd.lon], [destination.lat, destination.lon]];

                const title = reversed
                    ? `Subte Línea ${subteShort} + ${trainLeg.lineName}`
                    : `${trainLeg.lineName} + Subte Línea ${subteShort}`;

                const legs = [
                    { mode: 'walk', distanceMeters: walkAccessDist, durationMin: walkAccessMin, fromName: origin.label || 'Origen', toName: accessTarget, coords: accessCoords },
                    firstTransit,
                    secondTransit,
                    { mode: 'walk', distanceMeters: walkEgressDist, durationMin: walkEgressMin, fromName: egressFrom, toName: destination.label || 'Destino', coords: egressCoords }
                ];

                const summaryPills = reversed
                    ? [
                        { icon: '🚶', text: `${walkAccessMin}m`, color: '#64748b' },
                        { icon: '🚇', text: `Línea ${subteShort}`, color: subteColor },
                        { icon: '🔄', text: 'Comb.', color: '#475569' },
                        { icon: '🚆', text: trainLeg.lineName, color: trainLeg.color },
                        { icon: '🚶', text: `${walkEgressMin}m`, color: '#64748b' }
                    ]
                    : [
                        { icon: '🚶', text: `${walkAccessMin}m`, color: '#64748b' },
                        { icon: '🚆', text: trainLeg.lineName, color: trainLeg.color },
                        { icon: '🔄', text: 'Comb.', color: '#475569' },
                        { icon: '🚇', text: `Línea ${subteShort}`, color: subteColor },
                        { icon: '🚶', text: `${walkEgressMin}m`, color: '#64748b' }
                    ];

                const steps = reversed
                    ? [
                        { icon: '🚶', text: `Caminar ${formatDistanceText(walkAccessDist)} hasta ${accessTarget} (~${walkAccessMin} min)` },
                        { icon: '🚇', text: `Tomar Subte Línea ${subteShort} hasta Estación ${bestHub.sNode.name} (~${subteRideMin} min)` },
                        { icon: '🔄', text: `Combinar con ${trainLeg.lineName} en Estación ${bestHub.tNode.name} (~${transferMin} min)` },
                        { icon: '🚆', text: `Viajar en ${trainLeg.lineName} hasta ${egressFrom} (~${trainLeg.durationMin} min)` },
                        { icon: '🚶', text: `Caminar ${formatDistanceText(walkEgressDist)} hasta destino (~${walkEgressMin} min)` }
                    ]
                    : [
                        { icon: '🚶', text: `Caminar ${formatDistanceText(walkAccessDist)} hasta ${accessTarget} (~${walkAccessMin} min)` },
                        { icon: '🚆', text: `Tomar ${trainLeg.lineName} hasta Estación ${bestHub.tNode.name} (~${trainLeg.durationMin} min)` },
                        { icon: '🔄', text: `Combinar con Subte Línea ${subteShort} en Estación ${bestHub.sNode.name} (~${transferMin} min)` },
                        { icon: '🚇', text: `Viajar en Subte Línea ${subteShort} hasta ${egressFrom} (~${subteRideMin} min)` },
                        { icon: '🚶', text: `Caminar ${formatDistanceText(walkEgressDist)} hasta destino (~${walkEgressMin} min)` }
                    ];

                candidates.push({
                    id: `intermodal-${reversed ? 'subte-train' : 'train-subte'}-${familyKey}-${subteEnd.lineId}`,
                    type: reversed ? 'subte' : 'train',
                    title,
                    durationMin: totalDurationMin,
                    distanceMeters: walkAccessDist + walkEgressDist + trainLeg.railDistMeters + subteSeg.stationsCount * 800,
                    summaryPills,
                    legs,
                    steps
                });
            }
        }
    };

    tryTrainToSubte(origin, destination, false);
    tryTrainToSubte(destination, origin, true);

    candidates.sort((a, b) => a.durationMin - b.durationMin);
    return candidates.slice(0, 1);
}

Object.assign(globalThis, { calculateDirectionsRoutes, computeRoutes, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, findTrainDirectRoutes, findTrainSubteIntermodalRoutes, getTrainFamilyKey, buildTrainFamilyGraph, findShortestTrainStationPath });
export { calculateDirectionsRoutes, computeRoutes, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, findTrainDirectRoutes, findTrainSubteIntermodalRoutes, getTrainFamilyKey, buildTrainFamilyGraph, findShortestTrainStationPath };
