// Control inteligente de cámara (Dónde subo / Ruta completa / Bajada) en Cómo llegar.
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

Object.assign(globalThis, { bindDirectionsCameraUserGuard, fitDirectionsBoundsProgrammatic, collectAllRouteLatLngs, collectDownstreamSlice, collectUpstreamSlice, readMapDirectionsNum, getBoardingCameraSpec, getAlightingCameraSpec, applyDirectionsCameraFocus, syncDirectionsCameraBar, setDirectionsCameraMode, focusDirectionsStepOnMap, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute });
export { bindDirectionsCameraUserGuard, fitDirectionsBoundsProgrammatic, collectAllRouteLatLngs, collectDownstreamSlice, collectUpstreamSlice, readMapDirectionsNum, getBoardingCameraSpec, getAlightingCameraSpec, applyDirectionsCameraFocus, syncDirectionsCameraBar, setDirectionsCameraMode, focusDirectionsStepOnMap, getBusApproachFocusPoints, focusDirectionsBusAndOrigin, focusDirectionsFullRoute };
