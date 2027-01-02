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
import { MIN_TRANSIT_DIRECT_METERS, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, getTrainFamilyKey, getTrainFamilyDisplayName, buildTrainFamilyGraph, findShortestTrainStationPath, buildTrainLegFromPath, findTrainDirectRoutes, findTrainSubteIntermodalRoutes } from './transit-router.js';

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

Object.assign(globalThis, { calculateDirectionsRoutes, computeRoutes });
export { calculateDirectionsRoutes, computeRoutes, MIN_TRANSIT_DIRECT_METERS, collectLineDirectionStops, findSubteDirectRoutes, buildSubteLegSegment, findSubteTransferRoutes, getTrainFamilyKey, getTrainFamilyDisplayName, buildTrainFamilyGraph, findShortestTrainStationPath, buildTrainLegFromPath, findTrainDirectRoutes, findTrainSubteIntermodalRoutes };
