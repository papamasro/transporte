// Destinos recientes, GPS de origen, apertura/cierre del panel e inputs de Cómo llegar.
// ─── Destinos recientes (atajo en la pregunta 2) ────────────────────────────

const RECENT_DESTINATIONS_KEY = 'radaramba.recent-destinations-v1';
const RECENT_DESTINATIONS_MAX = 3;

function isUsefulRecentLabel(label) {
    const text = String(label || '').trim();
    return text.length > 0 && !/^(Destino|Salida) marcad[oa]/i.test(text);
}

function readRecentDestinations() {
    try {
        const raw = JSON.parse(globalThis.localStorage?.getItem(RECENT_DESTINATIONS_KEY) || '[]');
        if (!Array.isArray(raw)) return [];
        return raw
            .filter(item => item && Number.isFinite(item.lat) && Number.isFinite(item.lon) && isUsefulRecentLabel(item.label))
            .slice(0, RECENT_DESTINATIONS_MAX)
            .map(item => ({ lat: item.lat, lon: item.lon, label: String(item.label).slice(0, 80) }));
    } catch {
        return [];
    }
}

function rememberRecentDestination(point) {
    if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon) || !isUsefulRecentLabel(point.label)) return;
    try {
        const next = [{ lat: point.lat, lon: point.lon, label: point.label }]
            .concat(readRecentDestinations().filter(item =>
                item.label !== point.label && (Math.abs(item.lat - point.lat) > 0.0005 || Math.abs(item.lon - point.lon) > 0.0005)))
            .slice(0, RECENT_DESTINATIONS_MAX);
        globalThis.localStorage?.setItem(RECENT_DESTINATIONS_KEY, JSON.stringify(next));
    } catch {
        // sin storage no hay recientes
    }
}

function renderRecentDestinations() {
    const container = document.getElementById('directions-recent');
    if (!container) return;
    const savedTrips = directionsState.isOpen && (!directionsState.destination || !directionsState.origin) && typeof getSavedTrips === 'function'
        ? getSavedTrips().slice(0, 4)
        : [];
    const recents = directionsState.isOpen && !directionsState.destination ? readRecentDestinations() : [];
    if (savedTrips.length === 0 && recents.length === 0) {
        container.hidden = true;
        container.innerHTML = '';
        return;
    }
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const savedHtml = savedTrips.map((trip, index) => `
        <button type="button" class="dir-recent-chip is-saved-trip" data-saved-trip-index="${index}" title="Abrir viaje guardado">
            <span aria-hidden="true">★</span><span class="dir-recent-label">${safeHtml(trip.label)}</span>
        </button>`).join('');
    const recentHtml = recents.map((item, index) => `
        <button type="button" class="dir-recent-chip" data-recent-index="${index}">
            <span aria-hidden="true">🕘</span><span class="dir-recent-label">${safeHtml(item.label)}</span>
        </button>`).join('');
    container.innerHTML = savedHtml + recentHtml;
    container.hidden = false;
    if (typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('[data-saved-trip-index]').forEach(btn => {
            btn.addEventListener('click', () => {
                const trip = savedTrips[Number(btn.dataset?.savedTripIndex)];
                if (!trip?.origin || !trip?.destination) return;
                directionsState.origin = { ...trip.origin };
                directionsState.destination = { ...trip.destination };
                directionsState.originManualEdited = true;
                directionsState.pendingPreferredBranch = trip.preferredBranch ? { ...trip.preferredBranch } : null;
                if (trip.walkBlocks) {
                    directionsState.walkBlocks = normalizeWalkBlocks(trip.walkBlocks);
                    renderWalkBlocksControl();
                }
                setFieldStatus('origin', '', 'info');
                setFieldStatus('destination', '', 'info');
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                calculateDirectionsRoutes();
            });
        });
        container.querySelectorAll('[data-recent-index]').forEach(btn => {
            btn.addEventListener('click', () => {
                const chosen = recents[Number(btn.dataset?.recentIndex)];
                if (!chosen) return;
                directionsState.destination = { lat: chosen.lat, lon: chosen.lon, label: chosen.label };
                setFieldStatus('destination', '', 'info');
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                if (directionsState.origin && directionsState.destination) {
                    calculateDirectionsRoutes();
                } else {
                    syncDirectionsStepperUI();
                    document.getElementById('directions-origin')?.focus?.();
                }
            });
        });
    }
}

function getActiveSelectedBusBranchMeta() {
    const idx = directionsState.selectedRouteIndex;
    const route = Number.isInteger(idx) ? directionsState.routes?.[idx] : null;
    if (!route || route.type !== 'bus') return null;
    const busLeg = (route.legs || []).find(l => l && l.mode === 'bus');
    if (!busLeg) return null;
    const allBranches = Array.isArray(busLeg._allBranches) && busLeg._allBranches.length > 0
        ? busLeg._allBranches
        : (Array.isArray(busLeg.validBranches) ? busLeg.validBranches : []);
    const pinnedLine = String(busLeg.selectedBranch || '').trim();
    const soleBranch = !pinnedLine && allBranches.length === 1 ? allBranches[0] : null;
    if (!pinnedLine && !soleBranch) return null;
    const chosen = pinnedLine
        ? (allBranches.find(b => String(b?.line || '').toUpperCase() === pinnedLine.toUpperCase()) || { line: pinnedLine })
        : soleBranch;
    const line = String(chosen?.line || pinnedLine || '').replace(/^Línea\s*/i, '').trim();
    if (!line) return null;
    return {
        line,
        lineBase: line.replace(/[^0-9]/g, '') || line,
        destination: String(chosen?.destination || busLeg.destination || '').trim(),
        serviceType: String(chosen?.serviceType || busLeg.serviceType || '').trim(),
        serviceTier: String(route.serviceTier || busLeg.serviceTier || '').trim()
    };
}

function syncDirectionsSaveTripButton() {
    const btn = document.getElementById('directions-save-trip-btn');
    const shareBtn = document.getElementById('directions-share-trip-btn');
    const waBtn = document.getElementById('directions-share-wa-btn');
    const branchMeta = getActiveSelectedBusBranchMeta();
    const hasEndpoints = !!(directionsState.origin && directionsState.destination);
    const branchTag = branchMeta?.line ? ` (${branchMeta.line})` : '';
    if (shareBtn) {
        shareBtn.hidden = !hasEndpoints;
        shareBtn.title = branchMeta?.line ? `Copiar link solo del ramal ${branchMeta.line}` : 'Copiar link de este viaje';
    }
    if (waBtn) {
        waBtn.hidden = !hasEndpoints;
        waBtn.title = branchMeta?.line ? `Enviar ramal ${branchMeta.line} por WhatsApp` : 'Enviar este viaje por WhatsApp';
    }
    if (hasEndpoints && typeof scheduleUrlStateWrite === 'function') {
        scheduleUrlStateWrite();
    }
    if (!btn) return;
    const target = hasEndpoints && typeof getTripFavoriteTarget === 'function'
        ? getTripFavoriteTarget(directionsState.origin, directionsState.destination, directionsState.walkBlocks, branchMeta)
        : null;
    if (!target) {
        btn.hidden = true;
        btn.setAttribute('aria-pressed', 'false');
        btn.classList.remove('is-saved');
        return;
    }
    const saved = typeof isFavorite === 'function' && isFavorite(target);
    btn.hidden = false;
    btn.setAttribute('aria-pressed', String(saved));
    btn.classList.toggle('is-saved', saved);
    btn.title = saved
        ? `Quitar viaje${branchTag} de favoritos`
        : (branchMeta?.line ? `Guardar solo el ramal ${branchMeta.line} en favoritos` : 'Guardar este viaje en favoritos');
    const starEl = btn.querySelector?.('.dir-save-trip-star');
    const labelEl = document.getElementById('directions-save-trip-label');
    if (starEl) starEl.textContent = saved ? '★' : '☆';
    if (labelEl) labelEl.textContent = saved
        ? (branchMeta?.line ? `Guardado ${branchMeta.line}` : 'Guardado')
        : (branchMeta?.line ? `Guardar ${branchMeta.line}` : 'Guardar');
}

function toggleDirectionsFavoriteTrip() {
    if (!directionsState.origin || !directionsState.destination) return;
    if (typeof getTripFavoriteTarget !== 'function' || typeof toggleFavorite !== 'function') return;
    const branchMeta = getActiveSelectedBusBranchMeta();
    const target = getTripFavoriteTarget(directionsState.origin, directionsState.destination, directionsState.walkBlocks, branchMeta);
    if (target) toggleFavorite(target);
    syncDirectionsSaveTripButton();
}

// ─── Auto-localización inteligente y discreta (sin saltos ni errores gruesos) ─

function requestDirectionsOriginGPS({ auto = false } = {}) {
    if (directionsState.originGpsLoading && auto) return;
    cancelOriginGpsLocate();

    if (typeof acquireUserLocationOnce !== 'function') {
        if (!auto) setFieldStatus('origin', 'No pudimos ubicarte', 'warning');
        return;
    }

    clearDirectionsAutoAdvance();
    directionsState.originGpsLoading = true;
    syncDirectionsGpsButtonUI();
    setFieldStatus('origin', '', 'info');

    // Si el usuario mueve o hace zoom en el mapa mientras buscamos en automático, cancelamos al instante.
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (auto && mapInstance && typeof mapInstance.on === 'function') {
        directionsState.mapInteractionCancelHandler = () => {
            cancelOriginGpsLocate();
        };
        mapInstance.on('dragstart', directionsState.mapInteractionCancelHandler);
        mapInstance.on('zoomstart', directionsState.mapInteractionCancelHandler);
    }

    const handle = acquireUserLocationOnce({
        auto,
        timeoutMs: auto ? 8500 : 12000,
        refineMs: auto ? 4200 : 5500,
        maxAcceptableAccuracy: auto ? 250 : 5000
    });
    directionsState.originGpsCancel = handle.cancel;

    handle.promise.then(res => {
        const wasCancelled = res?.reason === 'cancelled';
        cancelOriginGpsLocate();
        if (wasCancelled || !directionsState.isOpen) return;
        if (auto && (directionsState.originManualEdited || directionsState.origin || directionsState.step !== 'origin')) {
            return;
        }

        if (!res?.ok) {
            const accText = (res?.accuracy && typeof formatLocationAccuracy === 'function')
                ? formatLocationAccuracy(res.accuracy)
                : (res?.accuracy ? `${Math.round(res.accuracy)} m` : '');

            // Si el GPS automático no logró precisión (típico en PC con ±2 km o interiores),
            // reutilizar la última ubicación confirmada guardada en el dispositivo antes de dejar al usuario en el Obelisco.
            const fallbackKnown = auto && (res?.reason === 'imprecise' || res?.reason === 'timeout' || res?.reason === 'unavailable')
                && typeof getKnownUserLocation === 'function'
                ? getKnownUserLocation()
                : null;
            if (fallbackKnown && Number.isFinite(fallbackKnown.lat) && Number.isFinite(fallbackKnown.lon)) {
                const fallbackLabel = fallbackKnown.label || 'Mi ubicación';
                directionsState.origin = {
                    lat: fallbackKnown.lat,
                    lon: fallbackKnown.lon,
                    label: fallbackLabel,
                    isUserLocation: true
                };
                setFieldStatus('origin', 'Tu última ubicación guardada', 'info');
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                centerMapOnDirectionsPoint(fallbackKnown.lat, fallbackKnown.lon, 15);
                preloadServicesForLocation(fallbackKnown);
                syncDirectionsStepperUI();
                if (!fallbackKnown.label) {
                    reverseGeocodePoint(fallbackKnown.lat, fallbackKnown.lon, 'origin');
                }
                return;
            }

            const pickHint = isTouchPointer()
                ? 'Escribí tu dirección o tocá «Elegir en el mapa».'
                : 'Escribí tu dirección o hacé clic en el mapa.';
            if (res?.reason === 'insecure') {
                setFieldStatus('origin', 'GPS bloqueado sin HTTPS', 'warning');
            } else if (res?.reason === 'imprecise') {
                if (Number.isFinite(res.lat) && Number.isFinite(res.lon)) {
                    centerMapOnDirectionsPoint(res.lat, res.lon, 14);
                    if (typeof drawDirectionsApproxArea === 'function') {
                        drawDirectionsApproxArea(res.lat, res.lon, res.accuracy);
                    }
                }
                setFieldStatus('origin', accText
                    ? `Ubicación aproximada (±${accText}). ${pickHint}`
                    : `Ubicación aproximada. ${pickHint}`, 'warning');
            } else if (res?.reason === 'outside-amba') {
                setFieldStatus('origin', `Fuera de AMBA. ${pickHint}`, 'warning');
            } else if (res?.reason === 'denied') {
                setFieldStatus('origin', `Sin permiso de GPS. ${pickHint}`, auto ? 'info' : 'warning');
            } else {
                setFieldStatus('origin', auto ? `No detectamos tu ubicación. ${pickHint}` : `No pudimos ubicarte. ${pickHint}`, 'warning');
            }
            if (!isMobileSheetViewport() && directionsState.step === 'origin') {
                document.getElementById('directions-origin')?.focus?.({ preventScroll: true });
            }
            return;
        }

        const isApproximate = res.precision === 'approximate';
        if (!isApproximate) {
            const locationPayload = { lat: res.lat, lon: res.lon, timestamp: Date.now() };
            try {
                if (globalThis.cache) globalThis.cache.userLocation = locationPayload;
                if (typeof persistUserLocation === 'function') persistUserLocation(locationPayload);
            } catch {}
            preloadServicesForLocation(locationPayload);
        }

        directionsState.origin = {
            lat: res.lat,
            lon: res.lon,
            label: 'Mi ubicación',
            isUserLocation: true,
            accuracy: res.accuracy
        };

        if (isApproximate) {
            const accText = (res?.accuracy && typeof formatLocationAccuracy === 'function')
                ? formatLocationAccuracy(res.accuracy)
                : (res?.accuracy ? `${Math.round(res.accuracy)} m` : '');
            setFieldStatus('origin', accText
                ? `¿Es acá? (±${accText}) Arrastrá el pin o escribí tu dirección y tocá Seguir.`
                : '¿Es acá? Arrastrá el pin o escribí tu dirección y tocá Seguir.', 'warning');
        } else {
            setFieldStatus('origin', '✓ Te encontramos', 'success');
        }

        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        centerMapOnDirectionsPoint(res.lat, res.lon, isApproximate ? 14 : 15);
        syncDirectionsStepperUI();
        reverseGeocodePoint(res.lat, res.lon, 'origin');
        if (!isApproximate && directionsState.destination) {
            calculateDirectionsRoutes();
        }
    }).catch(() => {
        cancelOriginGpsLocate();
    });
}

// ─── Control de apertura y cierre del panel ───────────────────────────────────

function toggleDirectionsPanel(options = {}) {
    if (typeof isFeatureEnabled === 'function' && !isFeatureEnabled('directionsPanel')) return;

    const panel = document.getElementById('directions-panel');
    const isOpen = directionsState.isOpen || panel?.classList?.contains('is-open');
    if (isOpen) {
        closeDirectionsPanel();
    } else {
        openDirectionsPanel(options);
    }
}

async function openDirectionsPanel(options = {}) {
    if (typeof isFeatureEnabled === 'function' && !isFeatureEnabled('directionsPanel')) return;

    const { autoLocate = true, intent = null, origin = null, destination = null, walkBlocks = null, preferredBranch = null } = options;
    directionsState.pendingPreferredBranch = preferredBranch ? { ...preferredBranch } : null;
    if (intent === 'directions') {
        directionsState.chosenIntent = 'directions';
    }
    if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lon)) {
        directionsState.origin = { ...origin };
        directionsState.originManualEdited = true;
    }
    if (destination && Number.isFinite(destination.lat) && Number.isFinite(destination.lon)) {
        directionsState.destination = { ...destination };
        rememberRecentDestination(directionsState.destination);
    }
    if (walkBlocks !== null && walkBlocks !== undefined) {
        directionsState.walkBlocks = normalizeWalkBlocks(walkBlocks);
    }

    // Si otros paneles estaban abiertos, cerrarlos y limpiar overlays de búsqueda previa
    if (typeof closeFavoritesPanel === 'function') closeFavoritesPanel();
    if (typeof closePlaceCard === 'function') closePlaceCard();
    if (typeof clearBusRouteLayers === 'function') clearBusRouteLayers();
    if (typeof closeNearbyPanel === 'function') closeNearbyPanel({ restoreFilters: false });
    const alertsPanel = document.getElementById('alerts-panel');
    if (alertsPanel?.classList?.contains('is-open') && typeof toggleAlertPanel === 'function') {
        await toggleAlertPanel();
    }

    directionsState.isOpen = true;
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('directions', true);
    }

    const panel = document.getElementById('directions-panel');
    if (panel) {
        panel.classList.add('is-open');
        panel.inert = false;
    }

    renderWalkBlocksControl();
    renderDirectionsModeTabs();

    // Si se pasó un destino nuevo desde buscador/Place Card/Viaje guardado y ya tenemos origen, calcular directo
    if (destination && directionsState.origin && directionsState.destination) {
        hideSuggestions();
        directionsState.comparedRouteIndices?.clear?.();
        directionsState.modeFilter = 'all';
        renderDirectionsInputs();
        renderRecentDestinations();
        calculateDirectionsRoutes();
        return;
    }

    // Si ya había un recorrido elegido o rutas listas, restaurar la lista acordeón.
    if (!destination && directionsState.origin && directionsState.destination && directionsState.routes.length > 0) {
        renderDirectionsInputs();
        renderDirectionsModeTabs();
        renderDirectionsResults();
        const activeIdx = Number.isInteger(directionsState.selectedRouteIndex) ? directionsState.selectedRouteIndex : 0;
        const activeRoute = directionsState.routes[activeIdx];
        if (activeRoute && typeof drawDirectionsRoute === 'function') {
            drawDirectionsRoute(activeRoute, { fitBounds: true });
        }
        return;
    }

    // Rellenar A automáticamente con la ubicación conocida si existe
    let usedCached = false;
    let staleKnown = null;
    if (!directionsState.origin) {
        const known = typeof getKnownUserLocation === 'function' ? getKnownUserLocation() : null;
        const isFresh = known && (typeof isLocationCacheFresh !== 'function' || isLocationCacheFresh(known));
        if (isFresh && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
            directionsState.origin = {
                lat: known.lat,
                lon: known.lon,
                label: known.label || 'Mi ubicación',
                isUserLocation: true
            };
            usedCached = true;
        } else if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
            staleKnown = known;
        }
    }

    renderDirectionsInputs();
    if (directionsState.origin && directionsState.destination) {
        calculateDirectionsRoutes();
        return;
    }

    directionsState.step = directionsState.origin ? 'destination' : 'origin';
    if (typeof attachInteractiveMapPick === 'function') {
        attachInteractiveMapPick(directionsState.step);
    }
    syncDirectionsStepperUI();
    renderDirectionsInitialPrompt();
    if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
    if ((directionsState.origin || directionsState.destination) && typeof drawDirectionsPreviewMarkers === 'function') {
        drawDirectionsPreviewMarkers();
    }
    if (directionsState.origin) {
        preloadServicesForLocation(directionsState.origin);
        if (!isMobileSheetViewport() && !directionsState.destination && typeof setTimeout === 'function') {
            setTimeout(() => document.getElementById('directions-dest')?.focus?.({ preventScroll: true }), 60);
        }
    }

    if (usedCached && directionsState.origin) {
        centerMapOnDirectionsPoint(directionsState.origin.lat, directionsState.origin.lon, 15);
        if (!directionsState.origin.label || directionsState.origin.label === 'Mi ubicación') {
            reverseGeocodePoint(directionsState.origin.lat, directionsState.origin.lon, 'origin');
        }
    } else {
        if (staleKnown) {
            centerMapOnDirectionsPoint(staleKnown.lat, staleKnown.lon, 14);
        }
        if (!directionsState.origin && autoLocate && !directionsState.originAutoAttempted) {
            directionsState.originAutoAttempted = true;
            if (typeof isFeatureEnabled !== 'function' || isFeatureEnabled('geolocation')) {
                requestDirectionsOriginGPS({ auto: true });
            }
        }
    }
}

function closeDirectionsPanel() {
    directionsState.isOpen = false;
    directionsState.routingRequestId = (directionsState.routingRequestId || 0) + 1;
    directionsState.isRouting = false;
    directionsState.mapPickExplicit = false;
    if (typeof setWizardInputFocused === 'function') {
        setWizardInputFocused(false, null, { immediate: true });
    }
    clearDirectionsAutoAdvance();
    cancelOriginGpsLocate();
    stopDirectionsTimingLoop();
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('directions', false);
    }

    const panel = document.getElementById('directions-panel');
    if (panel) {
        panel.classList.remove('is-open');
        panel.inert = true;
        if (panel.dataset) {
            panel.dataset.sheetFit = 'false';
            panel.dataset.emptyPrompt = 'false';
        }
    }
    const sheet = document.getElementById('app-sheet');
    if (sheet?.dataset) delete sheet.dataset.directionsEmpty;

    globalThis._directionsActiveTransit = null;
    hideSuggestions();
    stopDirectionsMapPick();
    clearDirectionsMapOverlay();
    if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
    updateDirectionsMapBanner();
    syncDirectionsHeaderStatus();
    if (typeof scheduleRenderMarkers === 'function') {
        scheduleRenderMarkers(50, { force: true });
    }
}

// ─── Gestión de inputs y UI ───────────────────────────────────────────────────

function renderDirectionsInputs() {
    const originInput = document.getElementById('directions-origin');
    const destInput = document.getElementById('directions-dest');
    const originClear = document.getElementById('directions-origin-clear');
    const destClear = document.getElementById('directions-dest-clear');

    if (originInput) {
        if (directionsState.origin) originInput.value = directionsState.origin.label || 'Mi ubicación';
        else if (document.activeElement !== originInput) originInput.value = '';
    }
    if (destInput) {
        if (directionsState.destination) destInput.value = directionsState.destination.label || '';
        else if (document.activeElement !== destInput) destInput.value = '';
    }

    if (originClear) originClear.hidden = !directionsState.origin;
    if (destClear) destClear.hidden = !directionsState.destination;
    syncDirectionsSaveTripButton();
}

function setOriginToCurrentLocation() {
    if (typeof acquireUserLocationOnce === 'function') {
        directionsState.originManualEdited = false;
        requestDirectionsOriginGPS({ auto: false });
        return;
    }
    const known = typeof getKnownUserLocation === 'function' ? getKnownUserLocation() : null;
    if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
        directionsState.origin = {
            lat: known.lat,
            lon: known.lon,
            label: 'Mi ubicación',
            isUserLocation: true
        };
        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        syncDirectionsStepperUI();
    } else if (typeof locateUser === 'function') {
        locateUser({ autoActivateNearby: false, fromDirections: true }).then(loc => {
            if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
                directionsState.origin = {
                    lat: loc.lat,
                    lon: loc.lon,
                    label: 'Mi ubicación',
                    isUserLocation: true
                };
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                syncDirectionsStepperUI();
            }
        }).catch(() => {});
    }
}

function swapDirectionsLocations() {
    const temp = directionsState.origin;
    directionsState.origin = directionsState.destination;
    directionsState.destination = temp;
    renderDirectionsInputs();
    if (directionsState.origin && directionsState.destination) {
        calculateDirectionsRoutes();
    } else {
        directionsState.step = directionsState.origin ? 'destination' : 'origin';
        if (typeof attachInteractiveMapPick === 'function') attachInteractiveMapPick(directionsState.step);
        drawDirectionsPreviewMarkers();
        syncDirectionsStepperUI();
        renderDirectionsInitialPrompt();
        if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
    }
}

function clearDirectionsField(field) {
    clearDirectionsAutoAdvance();
    directionsState.routingRequestId = (directionsState.routingRequestId || 0) + 1;
    directionsState.isRouting = false;
    if (field === 'origin') {
        cancelOriginGpsLocate();
        directionsState.originManualEdited = true;
        directionsState.origin = null;
        const el = document.getElementById('directions-origin');
        if (el) el.value = '';
        setFieldStatus('origin', '', 'info');
    } else {
        directionsState.destination = null;
        const el = document.getElementById('directions-dest');
        if (el) el.value = '';
        setFieldStatus('destination', '', 'info');
    }
    directionsState.routes = [];
    directionsState.selectedRouteIndex = null;
    directionsState.comparedRouteIndices?.clear?.();
    directionsState.step = field === 'origin' ? 'origin' : (directionsState.origin ? 'destination' : 'origin');
    stopDirectionsTimingLoop();
    globalThis._directionsActiveTransit = null;
    renderDirectionsInputs();
    hideSuggestions();
    if (directionsState.isOpen && typeof attachInteractiveMapPick === 'function') {
        attachInteractiveMapPick(directionsState.step);
    }
    drawDirectionsPreviewMarkers();
    syncDirectionsStepperUI();
    renderDirectionsInitialPrompt();
    if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
}

function resetDirectionsForm() {
    clearDirectionsAutoAdvance();
    cancelOriginGpsLocate();
    directionsState.routingRequestId = (directionsState.routingRequestId || 0) + 1;
    directionsState.isRouting = false;
    directionsState.origin = null;
    directionsState.destination = null;
    directionsState.chosenIntent = null;
    directionsState.routes = [];
    directionsState.selectedRouteIndex = null;
    directionsState.comparedRouteIndices?.clear?.();
    directionsState.originManualEdited = true;
    directionsState.mapPickExplicit = false;
    directionsState.cameraMode = 'boarding';
    directionsState.userMovedCamera = false;
    directionsState.step = 'origin';
    stopDirectionsTimingLoop();
    globalThis._directionsActiveTransit = null;
    setFieldStatus('origin', '', 'info');
    setFieldStatus('destination', '', 'info');
    const originEl = document.getElementById('directions-origin');
    const destEl = document.getElementById('directions-dest');
    if (originEl) originEl.value = '';
    if (destEl) destEl.value = '';
    renderDirectionsInputs();
    hideSuggestions();
    clearDirectionsMapOverlay();
    if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
    renderDirectionsInitialPrompt();
    if (directionsState.isOpen) {
        goToDirectionsStep('origin', { skipFocus: true });
    }
    if (typeof scheduleRenderMarkers === 'function') {
        scheduleRenderMarkers(50, { force: true });
    }
}

function hideSuggestions() {
    if (directionsState.searchDebounceTimer) {
        clearTimeout(directionsState.searchDebounceTimer);
        directionsState.searchDebounceTimer = null;
    }
    directionsState.searchAbortController?.abort();
    directionsState.searchAbortController = null;
    directionsState.searchRequestId++;

    const sugg = document.getElementById('directions-suggestions');
    const wasOpen = !!sugg && !sugg.hidden;
    if (sugg) {
        sugg.hidden = true;
        sugg.innerHTML = '';
    }
    directionsState.lastSuggestions = [];
    if (wasOpen) {
        if (typeof measureDirectionsTopBarHeight === 'function') measureDirectionsTopBarHeight();
        if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) remeasureSheet();
    }
}

Object.assign(globalThis, { isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, getActiveSelectedBusBranchMeta, syncDirectionsSaveTripButton, toggleDirectionsFavoriteTrip, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions });
export { isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, getActiveSelectedBusBranchMeta, syncDirectionsSaveTripButton, toggleDirectionsFavoriteTrip, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions };
