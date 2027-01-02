// Flujo guiado de 4 pasos, auto-GPS, renderizado de opciones/detalle y eventos del panel Cómo llegar.
function cancelOriginGpsLocate() {
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (directionsState.mapInteractionCancelHandler && mapInstance && typeof mapInstance.off === 'function') {
        mapInstance.off('dragstart', directionsState.mapInteractionCancelHandler);
        mapInstance.off('zoomstart', directionsState.mapInteractionCancelHandler);
        directionsState.mapInteractionCancelHandler = null;
    }
    if (typeof directionsState.originGpsCancel === 'function') {
        try { directionsState.originGpsCancel(); } catch {}
    }
    directionsState.originGpsCancel = null;
    if (directionsState.originGpsLoading) {
        directionsState.originGpsLoading = false;
        syncDirectionsGpsButtonUI();
    }
}

function setFieldStatus(field, text, tone = 'info') {
    const safeText = String(text || '');
    if (field === 'origin') {
        directionsState.originStatus = { text: safeText, tone };
    } else {
        directionsState.destStatus = { text: safeText, tone };
    }
    const statusEl = document.getElementById(field === 'origin' ? 'directions-origin-status' : 'directions-dest-status');
    const textEl = document.getElementById(field === 'origin' ? 'directions-origin-status-text' : 'directions-dest-status-text');
    if (statusEl?.dataset) statusEl.dataset.tone = tone;
    if (statusEl) statusEl.hidden = !safeText;
    if (textEl) textEl.textContent = safeText;
    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) remeasureSheet();
}

function syncDirectionsGpsButtonUI() {
    const btn = document.getElementById('directions-origin-gps-btn');
    const label = document.getElementById('directions-origin-gps-label');
    if (btn) {
        btn.classList?.toggle('is-loading', !!directionsState.originGpsLoading);
        btn.setAttribute?.('aria-busy', String(!!directionsState.originGpsLoading));
    }
    if (label) {
        label.textContent = directionsState.originGpsLoading ? 'Buscando tu ubicación…' : 'Usar mi ubicación';
    }
}

function isDirectionsWizardStep(step = directionsState.step) {
    return DIRECTIONS_WIZARD_STEPS.includes(step);
}

// El aviso flotante solo aparece cuando el usuario eligió marcar en el mapa (o bajó la hoja en el celu).
function updateDirectionsMapBanner() {
    const banner = document.getElementById('directions-map-banner');
    const textEl = document.getElementById('directions-map-banner-text');
    const actionBtn = document.getElementById('directions-map-banner-action');
    if (!banner) return;

    const isPickingStage = directionsState.isOpen
        && (directionsState.step === 'origin' || directionsState.step === 'destination');
    const sheetIsPeek = isMobileSheetViewport() && typeof getSheetState === 'function' && getSheetState() === 'peek';

    if (!isPickingStage || !(directionsState.mapPickExplicit || sheetIsPeek)) {
        banner.hidden = true;
        return;
    }

    const field = directionsState.step;
    if (banner.dataset) banner.dataset.field = field;
    const point = field === 'origin' ? directionsState.origin : directionsState.destination;

    if (textEl) {
        if (field === 'origin') {
            textEl.textContent = point ? 'Podés mover el pin' : `${mapTapVerb()} donde estás`;
        } else {
            textEl.textContent = point ? 'Podés mover el pin' : `${mapTapVerb()} a dónde vas`;
        }
    }
    if (actionBtn) {
        actionBtn.hidden = !point;
        actionBtn.textContent = field === 'origin' ? 'Estoy acá' : 'Voy acá';
        actionBtn.onclick = () => {
            directionsState.mapPickExplicit = false;
            if (field === 'origin') confirmDirectionsOriginStep();
            else confirmDirectionsDestinationStep();
        };
    }

    banner.hidden = false;
}

// Precarga en segundo plano todos los servicios (subte, trenes, Ecobici, colectivos en vivo y
// paradas cercanas) apenas conocemos la ubicación del usuario, para que cualquier opción sea instantánea.
const servicePreloadState = { key: '', at: 0 };
const SERVICE_PRELOAD_COOLDOWN_MS = 45_000;

function preloadServicesForLocation(point) {
    const lat = Number(point?.lat);
    const lon = Number(point?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const key = `${(Math.round(lat * 1000) / 1000).toFixed(3)},${(Math.round(lon * 1000) / 1000).toFixed(3)}`;
    const now = Date.now();
    if (servicePreloadState.key === key && (now - servicePreloadState.at) < SERVICE_PRELOAD_COOLDOWN_MS) {
        return;
    }
    servicePreloadState.key = key;
    servicePreloadState.at = now;

    const tasks = [];
    if (!globalThis.cache?.subteStatic?.lines && typeof loadSubteStaticFromKV === 'function') {
        tasks.push(loadSubteStaticFromKV().catch(() => {}));
    }
    if (!globalThis.cache?.trainStatic?.lines && typeof loadTrainStaticFromKV === 'function') {
        tasks.push(loadTrainStaticFromKV().catch(() => {}));
    }
    const subteAge = now - Number(globalThis.cache?.subteFetchedAt || 0);
    if (subteAge > 30_000 && typeof refreshSubteNow === 'function') {
        tasks.push(refreshSubteNow({ force: true }).catch(() => {}));
    }
    if ((!globalThis.cache?.bike || globalThis.cache.bike.length === 0) && typeof refreshBikeNow === 'function') {
        tasks.push(refreshBikeNow({ force: true }).catch(() => {}));
    }
    if (!globalThis.cache?.bikeRoutes && typeof refreshBikeRoutesNow === 'function') {
        tasks.push(Promise.resolve(refreshBikeRoutesNow()).catch(() => {}));
    }
    const busAge = now - Number(globalThis.cache?.busFetchedAt || 0);
    const busEmpty = !Array.isArray(globalThis.cache?.bus) || globalThis.cache.bus.length === 0;
    if ((busEmpty || busAge > 30_000)
        && typeof fetchBusSnapshot === 'function' && typeof updateBusCache === 'function') {
        tasks.push(fetchBusSnapshot({ fastSimple: busEmpty }).then(snapshot => {
            if (snapshot) updateBusCache(snapshot);
        }).catch(() => {}));
    }
    if (typeof fetchNearbyBusStopsFromWorker === 'function') {
        const radius = Number(globalThis.APP_CONFIG?.FEATURES?.nearbyStopsRadiusMeters ?? 500);
        tasks.push(fetchNearbyBusStopsFromWorker({ lat, lon }, radius).catch(() => {}));
    }
    if (tasks.length > 0) {
        Promise.allSettled(tasks).catch(() => {});
    }
}

function syncDirectionsHeaderStatus() {
    if (typeof setMapStatusDirectionsContext !== 'function') return;
    if (!directionsState.isOpen) {
        setMapStatusDirectionsContext(null);
        return;
    }
    const routeCount = directionsState.routes.length;
    const labels = {
        origin: '¿Dónde estás?',
        intent: '¿Qué querés hacer?',
        destination: '¿A dónde vas?',
        walk: '¿Cuánto caminás?',
        options: directionsState.isRouting
            ? 'Buscando opciones…'
            : `${routeCount} ${routeCount === 1 ? 'opción' : 'opciones'}`,
        route: 'Recorrido en mapa'
    };
    setMapStatusDirectionsContext(labels[directionsState.step] || 'Cómo llegar');
}

function renderDirectionsTripSummary() {
    const container = document.getElementById('directions-trip-summary');
    if (!container) return;

    const step = directionsState.step;
    if (!directionsState.isOpen || step === 'origin') {
        container.hidden = true;
        container.innerHTML = '';
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const originLabel = safeHtml(directionsState.origin?.label || 'Mi ubicación');
    const destLabel = safeHtml(directionsState.destination?.label || '');
    const isOptionsStep = step === 'options';
    const isRouteStep = step === 'route';
    const showDestRow = step !== 'intent' && step !== 'destination' && !!directionsState.destination;

    if (isOptionsStep) {
        container.innerHTML = `
            <div class="dir-inline-walk-bar is-solo" role="radiogroup" aria-label="Cuánto caminar">
                <span class="dir-summary-walk-badge">🚶 Caminar</span>
                <div class="dir-inline-walk-chips">
                    ${WALK_BLOCK_OPTIONS.map(val => `<button type="button" role="radio" aria-checked="${val === directionsState.walkBlocks}" class="dir-inline-walk-chip" data-inline-blocks="${val}" aria-label="Hasta ${val} cuadras">${val} cuadras</button>`).join('')}
                </div>
            </div>
        `;
        if (typeof container.querySelectorAll === 'function') {
            container.querySelectorAll('[data-inline-blocks]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const val = Number(btn.dataset?.inlineBlocks ?? btn.getAttribute?.('data-inline-blocks'));
                    if (Number.isFinite(val)) setWalkBlocks(val);
                });
            });
        }
        container.hidden = false;
        return;
    }

    if (isRouteStep) {
        container.innerHTML = `
            <div class="dir-summary-compact-route">
                <span class="dir-summary-endpoint"><span class="directions-dot origin-dot" aria-hidden="true"></span><strong>${originLabel}</strong></span>
                <span class="dir-summary-arrow" aria-hidden="true">→</span>
                <span class="dir-summary-endpoint"><span class="directions-dot dest-dot" aria-hidden="true"></span><strong>${destLabel}</strong></span>
                <button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="destination">Cambiar</button>
            </div>
        `;
        container.hidden = false;
        return;
    }

    container.innerHTML = `
        <div class="dir-summary-row">
            <span class="directions-dot origin-dot" aria-hidden="true"></span>
            <span class="dir-summary-text"><strong>${originLabel}</strong></span>
            <button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="origin">Cambiar</button>
        </div>
        ${showDestRow ? `
        <div class="dir-summary-row">
            <span class="directions-dot dest-dot" aria-hidden="true"></span>
            <span class="dir-summary-text"><strong>${destLabel}</strong></span>
            <button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="destination">Cambiar</button>
        </div>` : ''}
    `;

    container.hidden = false;
}

function isDirectionsEmptyState() {
    return !!(
        directionsState.isOpen
        && !directionsState.isRouting
        && (!Array.isArray(directionsState.routes) || directionsState.routes.length === 0)
        && (!directionsState.origin || !directionsState.destination)
    );
}

function syncDirectionsEmptySheetState() {
    const empty = isDirectionsEmptyState();
    const panel = typeof document !== 'undefined' ? document.getElementById?.('directions-panel') : null;
    const sheet = typeof document !== 'undefined' ? document.getElementById?.('app-sheet') : null;
    if (panel?.dataset) panel.dataset.emptyPrompt = String(empty);
    if (sheet?.dataset) sheet.dataset.directionsEmpty = String(empty);
}

function syncDirectionsStepperUI() {
    const step = directionsState.step;
    const panel = document.getElementById('directions-panel');
    syncDirectionsEmptySheetState();
    if (panel?.dataset) {
        panel.dataset.step = step;
        // En mobile, las preguntas y la lista de opciones se muestran centradas y ajustadas al contenido.
        panel.dataset.sheetFit = String(isDirectionsWizardStep(step) || step === 'options');
    }

    const progress = document.getElementById('directions-progress');
    if (progress) {
        const currentIndex = DIRECTIONS_WIZARD_STEPS.indexOf(step);
        progress.hidden = currentIndex < 0;
        progress.setAttribute?.('aria-label', currentIndex >= 0 ? `Paso ${currentIndex + 1} de ${DIRECTIONS_WIZARD_STEPS.length}` : '');
        if (typeof progress.querySelectorAll === 'function') {
            progress.querySelectorAll('[data-dir-dot]').forEach(dot => {
                const idx = DIRECTIONS_WIZARD_STEPS.indexOf(dot.dataset?.dirDot ?? dot.getAttribute?.('data-dir-dot'));
                if (dot.dataset) dot.dataset.status = idx === currentIndex ? 'current' : (idx < currentIndex ? 'done' : 'todo');
            });
        }
    }

    const stageOrigin = document.getElementById('directions-stage-origin');
    const stageIntent = document.getElementById('directions-stage-intent');
    const stageDest = document.getElementById('directions-stage-destination');
    const stageWalk = document.getElementById('directions-stage-walk');
    const resultsEl = document.getElementById('directions-results');
    if (stageOrigin) stageOrigin.hidden = step !== 'origin';
    if (stageIntent) stageIntent.hidden = step !== 'intent';
    if (stageDest) stageDest.hidden = step !== 'destination';
    if (stageWalk) stageWalk.hidden = step !== 'walk';
    if (resultsEl) resultsEl.hidden = !(step === 'options' || step === 'route' || isDirectionsEmptyState());

    const titleEl = document.getElementById('directions-title');
    if (titleEl) {
        if (step === 'origin' || step === 'intent') titleEl.textContent = 'Inicio';
        else if (step === 'options') titleEl.textContent = 'Opciones de viaje';
        else if (step === 'route') titleEl.textContent = 'Tu recorrido';
        else titleEl.textContent = 'Cómo llegar';
    }

    // "Seguir" aparece recién cuando hay respuesta; con GPS preciso o una sugerencia se avanza solo.
    const nextBtn = document.getElementById('directions-next-dest');
    if (nextBtn) {
        nextBtn.hidden = !directionsState.origin;
        nextBtn.disabled = !directionsState.origin;
    }
    const nextWalkBtn = document.getElementById('directions-next-walk');
    if (nextWalkBtn) {
        nextWalkBtn.hidden = !directionsState.destination;
        nextWalkBtn.disabled = !directionsState.destination;
    }
    if (stageOrigin?.dataset) stageOrigin.dataset.answered = String(!!directionsState.origin);
    if (stageDest?.dataset) stageDest.dataset.answered = String(!!directionsState.destination);

    const backLabel = document.getElementById('directions-back-label');
    if (backLabel) {
        backLabel.textContent = step === 'origin' ? 'Ver mapa' : 'Atrás';
    }

    renderDirectionsTripSummary();
    renderRecentDestinations();
    updateDirectionsMapBanner();
    syncDirectionsHeaderStatus();
    syncDirectionsGpsButtonUI();

    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }
}


// ─── Navegación: 3 preguntas -> opciones -> recorrido ───────────────────────

function clearDirectionsAutoAdvance() {
    if (directionsState.autoAdvanceTimer) {
        clearTimeout(directionsState.autoAdvanceTimer);
        directionsState.autoAdvanceTimer = null;
    }
}

// Pasa sola a la pregunta siguiente si nada cambió mientras tanto (el usuario puede ver el "Te encontramos").
function scheduleDirectionsAutoAdvance(fromStep, delayMs = 900) {
    clearDirectionsAutoAdvance();
    const target = fromStep === 'origin' ? directionsState.origin : directionsState.destination;
    const run = () => {
        directionsState.autoAdvanceTimer = null;
        if (!directionsState.isOpen || directionsState.step !== fromStep || directionsState.mapPickExplicit) return;
        const current = fromStep === 'origin' ? directionsState.origin : directionsState.destination;
        if (!current || current !== target) return;
        if (fromStep === 'origin') confirmDirectionsOriginStep();
        else confirmDirectionsDestinationStep();
    };
    if (delayMs <= 0 || typeof setTimeout !== 'function') {
        run();
        return;
    }
    directionsState.autoAdvanceTimer = setTimeout(run, delayMs);
}

// En el celu, mientras dura el asistente la hoja muestra la pregunta completa sin tener que subirla.
function showDirectionsWizardSheet() {
    if (!isMobileSheetViewport() || typeof setSheetState !== 'function') return;
    if (directionsState.mapPickExplicit) return;
    if (typeof getSheetState === 'function' && getSheetState() === 'full') return;
    setSheetState('half', { silent: true });
}

function goToDirectionsStep(step, options = {}) {
    if (!DIRECTIONS_STEPS.includes(step)) return;

    if ((step === 'intent' || step === 'destination') && !directionsState.origin) {
        setFieldStatus('origin', 'Primero elegí dónde estás.', 'warning');
        return;
    }
    if (step === 'walk' && (!directionsState.origin || !directionsState.destination)) {
        if (!directionsState.origin) goToDirectionsStep('origin', options);
        return;
    }
    if (step === 'options' && (!directionsState.origin || !directionsState.destination)) {
        return;
    }
    if (step === 'route' && !(Number.isInteger(directionsState.selectedRouteIndex) && directionsState.routes[directionsState.selectedRouteIndex])) {
        return;
    }

    clearDirectionsAutoAdvance();
    hideSuggestions();
    const previousStep = directionsState.step;
    directionsState.step = step;
    if (previousStep !== step) {
        directionsState.mapPickExplicit = false;
        if (typeof setWizardInputFocused === 'function') {
            setWizardInputFocused(false, null, { immediate: true });
        }
    }
    const sheetBody = document.getElementById('sheet-body');
    if (sheetBody) sheetBody.scrollTop = 0;

    if (step === 'origin') {
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers();
        attachInteractiveMapPick('origin');
    } else if (step === 'intent') {
        cancelOriginGpsLocate();
        stopDirectionsMapPick();
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers();
    } else if (step === 'destination') {
        cancelOriginGpsLocate();
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers({ fitBounds: !!(directionsState.origin && directionsState.destination) });
        attachInteractiveMapPick('destination');
        if (!options.skipFocus && !isMobileSheetViewport() && typeof setTimeout === 'function') {
            setTimeout(() => document.getElementById('directions-dest')?.focus?.(), 80);
        }
    } else if (step === 'walk') {
        cancelOriginGpsLocate();
        stopDirectionsMapPick();
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers({ fitBounds: true });
        renderWalkBlocksControl();
        if (!options.skipFocus && !isMobileSheetViewport() && typeof setTimeout === 'function') {
            setTimeout(() => document.querySelector?.('#directions-walk-group [aria-checked="true"]')?.focus?.(), 80);
        }
    } else if (step === 'options') {
        cancelOriginGpsLocate();
        stopDirectionsMapPick();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers({ fitBounds: true });
        if (directionsState.routes.length > 0) {
            renderDirectionsResults();
            startDirectionsTimingLoop();
        }
    } else if (step === 'route') {
        cancelOriginGpsLocate();
        stopDirectionsMapPick();
        const chosen = directionsState.routes[directionsState.selectedRouteIndex];
        if (chosen) {
            renderSelectedRouteDetail(chosen, directionsState.selectedRouteIndex);
            drawDirectionsRoute(chosen);
            startDirectionsTimingLoop();
        }
    }

    syncDirectionsStepperUI();
    if (isDirectionsWizardStep(step) || step === 'options') showDirectionsWizardSheet();
    if (typeof createLucideIconsIn === 'function') {
        createLucideIconsIn(document.getElementById('directions-panel'));
    }
}

function confirmDirectionsOriginStep() {
    if (!directionsState.origin) {
        setFieldStatus('origin', 'Primero elegí dónde estás.', 'warning');
        return;
    }
    const { lat, lon, label } = directionsState.origin;
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const confirmed = { lat, lon, timestamp: Date.now(), ...(label && label !== 'Mi ubicación' ? { label } : {}) };
        try {
            if (globalThis.cache) globalThis.cache.userLocation = confirmed;
            if (typeof persistUserLocation === 'function') persistUserLocation(confirmed);
            if (typeof drawUserMarker === 'function') drawUserMarker(lat, lon);
        } catch {}
        preloadServicesForLocation({ lat, lon });
    }
    goToDirectionsStep(directionsState.chosenIntent === 'directions' ? 'destination' : 'intent');
}

async function chooseDirectionsIntent(intent) {
    if (!directionsState.origin) {
        goToDirectionsStep('origin');
        return;
    }
    const { lat, lon, label } = directionsState.origin;
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const confirmed = { lat, lon, timestamp: Date.now(), ...(label && label !== 'Mi ubicación' ? { label } : {}) };
        try {
            if (globalThis.cache) globalThis.cache.userLocation = confirmed;
            if (typeof drawUserMarker === 'function') drawUserMarker(lat, lon);
        } catch {}
        preloadServicesForLocation({ lat, lon });
    }

    if (intent === 'directions') {
        directionsState.chosenIntent = 'directions';
        goToDirectionsStep('destination');
        return;
    }

    if (intent === 'nearby') {
        directionsState.chosenIntent = null;
        closeDirectionsPanel();
        if (typeof openNearbyPanel === 'function') {
            await openNearbyPanel();
        }
        return;
    }

    if (intent === 'live') {
        directionsState.chosenIntent = null;
        closeDirectionsPanel();
        if (Number.isFinite(lat) && Number.isFinite(lon) && typeof map !== 'undefined' && map && typeof map.setView === 'function') {
            const target = typeof getVisibleMapCenter === 'function' ? getVisibleMapCenter([lat, lon], 15) : [lat, lon];
            map.setView(target, 15, { animate: true });
        }
        const livePanel = document.getElementById('live-panel');
        if (!livePanel?.classList?.contains('is-open') && typeof toggleLivePanel === 'function') {
            await toggleLivePanel();
        }
        const hasAnyActiveLayer = typeof activeTypes === 'object' && activeTypes
            && (activeTypes.bus || activeTypes.subte || activeTypes.train || activeTypes.bike);
        if (!hasAnyActiveLayer && typeof toggleType === 'function') {
            toggleType('bus');
        }
    }
}

function confirmDirectionsDestinationStep() {
    if (!directionsState.origin) {
        goToDirectionsStep('origin');
        return;
    }
    if (!directionsState.destination) {
        setFieldStatus('destination', 'Elegí a dónde vas.', 'warning');
        return;
    }
    goToDirectionsStep('walk');
}

// Elegir cuánto caminar en la pregunta 3 busca los viajes enseguida.
function confirmDirectionsWalkStep() {
    if (!directionsState.origin || !directionsState.destination) {
        goToDirectionsStep(directionsState.origin ? 'destination' : 'origin');
        return;
    }
    rememberRecentDestination(directionsState.destination);
    calculateDirectionsRoutes();
}

function chooseDirectionsWalkBlocks(value) {
    setWalkBlocks(value);
    if (directionsState.step === 'walk') confirmDirectionsWalkStep();
}

function backToDirectionsOptions() {
    goToDirectionsStep('options');
}

function handleDirectionsBack() {
    // En la vista directa A -> B, el botón atrás vuelve al mapa explorador.
    closeDirectionsPanel();
}

function toggleDirectionsOptionsDrawer(forceOpen) {
    const drawer = document.getElementById('directions-options-drawer');
    const toggle = document.getElementById('directions-options-toggle');
    if (!drawer) return;
    const nextOpen = forceOpen !== undefined ? !!forceOpen : drawer.hidden;
    directionsState.optionsOpen = nextOpen;
    drawer.hidden = !nextOpen;
    toggle?.setAttribute?.('aria-expanded', String(nextOpen));
    toggle?.classList?.toggle('is-open', nextOpen);
    if (typeof measureDirectionsTopBarHeight === 'function') {
        requestAnimationFrame(measureDirectionsTopBarHeight);
    }
}

function routeMatchesModeFilter(route, mode) {
    if (!route || !mode || mode === 'all') return true;
    if (mode === 'walk') return route.type === 'walk';
    if (mode === 'bike') return route.type === 'bike' || (route.legs || []).some(l => l?.mode === 'bike');
    return (route.legs || []).some(l => l?.mode === mode);
}

function getFilteredDirectionsEntries() {
    const routes = Array.isArray(directionsState.routes) ? directionsState.routes : [];
    const mode = directionsState.modeFilter || 'all';
    const entries = [];
    routes.forEach((route, index) => {
        if (routeMatchesModeFilter(route, mode)) entries.push({ route, index });
    });
    return entries;
}

function renderDirectionsModeTabs() {
    const tabsWrap = document.getElementById('directions-mode-tabs');
    if (!tabsWrap || typeof tabsWrap.querySelector !== 'function') return;
    const routes = Array.isArray(directionsState.routes) ? directionsState.routes : [];
    const activeMode = directionsState.modeFilter || 'all';
    const modes = ['bus', 'subte', 'train', 'bike', 'walk'];
    for (const m of modes) {
        const matching = routes.filter(r => routeMatchesModeFilter(r, m));
        const minDur = matching.length > 0
            ? Math.min(...matching.map(r => Math.round(Number(r.durationMin) || 999)))
            : null;
        const etaEl = tabsWrap.querySelector(`[data-mode-eta="${m}"]`);
        if (etaEl) {
            etaEl.textContent = Number.isFinite(minDur) && minDur < 999
                ? (minDur >= 60 ? `${Math.floor(minDur / 60)}h${minDur % 60 ? `${minDur % 60}` : ''}` : `${minDur}'`)
                : '';
        }
        const tabBtn = tabsWrap.querySelector(`[data-dir-mode="${m}"]`);
        if (tabBtn) {
            tabBtn.classList.toggle('has-routes', matching.length > 0);
        }
    }
    tabsWrap.querySelectorAll('[data-dir-mode]').forEach(btn => {
        const isCurrent = (btn.dataset?.dirMode || 'all') === activeMode;
        btn.classList.toggle('is-active', isCurrent);
        btn.setAttribute('aria-selected', String(isCurrent));
    });
}

function setDirectionsModeFilter(mode) {
    const allowed = ['all', 'bus', 'subte', 'train', 'bike', 'walk'];
    const next = allowed.includes(mode) ? mode : 'all';
    directionsState.modeFilter = next;
    directionsState.visibleCount = 6;
    renderDirectionsModeTabs();
    const filtered = getFilteredDirectionsEntries();
    if (filtered.length === 0) {
        directionsState.selectedRouteIndex = null;
        directionsState.comparedRouteIndices?.clear?.();
        renderDirectionsResults();
        if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
        if (typeof drawDirectionsPreviewMarkers === 'function') drawDirectionsPreviewMarkers();
        return;
    }
    const selectionChanged = !filtered.some(e => e.index === directionsState.selectedRouteIndex);
    if (selectionChanged) {
        directionsState.selectedRouteIndex = filtered[0].index;
        directionsState.cameraMode = 'boarding';
        directionsState.userMovedCamera = false;
    }
    renderDirectionsResults();
    const activeRoute = Number.isInteger(directionsState.selectedRouteIndex)
        ? directionsState.routes[directionsState.selectedRouteIndex]
        : null;
    if (activeRoute && typeof drawDirectionsRoute === 'function') {
        drawDirectionsRoute(activeRoute, { fitBounds: selectionChanged });
    }
    if (activeRoute && typeof enrichRouteWalkingLegs === 'function') {
        const routingId = directionsState.routingRequestId;
        enrichRouteWalkingLegs(activeRoute).then(updated => {
            if (!updated) return;
            if (!directionsState.isOpen) return;
            if (directionsState.routingRequestId !== routingId) return;
            if (directionsState.routes[directionsState.selectedRouteIndex] !== activeRoute) return;
            renderDirectionsModeTabs();
            renderDirectionsResults();
            if (typeof drawDirectionsRoute === 'function') {
                drawDirectionsRoute(activeRoute, { fitBounds: false });
            }
        }).catch(() => {});
    }
}

function toggleDirectionsCompareRoute(index) {
    if (!Number.isInteger(index) || !directionsState.routes[index]) return;
    if (!(directionsState.comparedRouteIndices instanceof Set)) {
        directionsState.comparedRouteIndices = new Set();
    }

    // Si el usuario destilda el recorrido actualmente activo, lo sacamos del mapa.
    if (index === directionsState.selectedRouteIndex) {
        directionsState.comparedRouteIndices.delete(index);
        const remaining = [...directionsState.comparedRouteIndices].filter(i => !!directionsState.routes[i]);
        if (remaining.length > 0) {
            const nextActive = remaining[0];
            directionsState.comparedRouteIndices.delete(nextActive);
            directionsState.selectedRouteIndex = nextActive;
            renderDirectionsResults();
            drawDirectionsRoute?.(directionsState.routes[nextActive], { fitBounds: false });
        } else {
            directionsState.selectedRouteIndex = null;
            directionsState.step = 'options';
            stopDirectionsTimingLoop();
            renderDirectionsResults();
            if (typeof syncDirectionsCameraBar === 'function') syncDirectionsCameraBar();
            if (typeof drawDirectionsPreviewMarkers === 'function') drawDirectionsPreviewMarkers();
            else clearDirectionsMapOverlay();
        }
        return;
    }

    // Si no había ningún recorrido activo en el mapa, tildar este lo activa y dibuja.
    if (!Number.isInteger(directionsState.selectedRouteIndex)) {
        selectDirectionsRoute?.(index, { fitBounds: false });
        return;
    }

    if (directionsState.comparedRouteIndices.has(index)) {
        directionsState.comparedRouteIndices.delete(index);
    } else {
        directionsState.comparedRouteIndices.add(index);
    }
    renderDirectionsResults();
    const activeRoute = directionsState.routes[directionsState.selectedRouteIndex];
    if (activeRoute && typeof drawDirectionsRoute === 'function') {
        drawDirectionsRoute(activeRoute, { fitBounds: false });
    }
}

function showMoreDirectionsRoutes() {
    directionsState.visibleCount = (directionsState.visibleCount || 6) + 6;
    renderDirectionsResults();
}

function toggleDirectionsMapPeek() {
    if (!isMobileSheetViewport() || typeof setSheetState !== 'function' || typeof getSheetState !== 'function') return;
    setSheetState(getSheetState() === 'peek' ? 'half' : 'peek');
}

Object.assign(globalThis, { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, preloadServicesForLocation, syncDirectionsHeaderStatus, renderDirectionsTripSummary, isDirectionsEmptyState, syncDirectionsEmptySheetState, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsOptionsDrawer, routeMatchesModeFilter, getFilteredDirectionsEntries, renderDirectionsModeTabs, setDirectionsModeFilter, toggleDirectionsCompareRoute, showMoreDirectionsRoutes, toggleDirectionsMapPeek });
export { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, preloadServicesForLocation, syncDirectionsHeaderStatus, renderDirectionsTripSummary, isDirectionsEmptyState, syncDirectionsEmptySheetState, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsOptionsDrawer, routeMatchesModeFilter, getFilteredDirectionsEntries, renderDirectionsModeTabs, setDirectionsModeFilter, toggleDirectionsCompareRoute, showMoreDirectionsRoutes, toggleDirectionsMapPeek };
