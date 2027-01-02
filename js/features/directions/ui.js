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


// ─── Renderizado de Resultados en el Panel ───────────────────────────────────

function renderDirectionsInitialPrompt() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    syncDirectionsEmptySheetState();
    const missingOrigin = !directionsState.origin;
    const dotCls = missingOrigin ? 'origin-dot' : 'dest-dot';
    const copy = missingOrigin
        ? `${mapTapVerb()} para marcar tu salida o escribila arriba.`
        : `${mapTapVerb()} para marcar tu destino o escribilo arriba.`;
    container.innerHTML = `
        <div class="directions-empty directions-empty-compact" data-peek-end>
            <span class="directions-dot ${dotCls}" aria-hidden="true"></span>
            <span>${copy}</span>
        </div>
    `;
    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }
}

function renderDirectionsLoading() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    container.innerHTML = `
        <div class="directions-loading">
            <i aria-hidden="true" data-lucide="loader-2" class="w-6 h-6 animate-spin text-indigo-500"></i>
            <span>Buscando opciones…</span>
        </div>
    `;
    if (typeof createLucideIconsIn === 'function') {
        createLucideIconsIn(container);
    }
}

function formatWalkSummaryBlocks(route) {
    const meters = getRouteTotalWalkMeters(route);
    if (!Number.isFinite(meters) || meters <= 0) return 'Sin caminata';
    const blocks = Math.max(1, Math.round(meters / WALK_BLOCK_METERS));
    return `${blocks} ${blocks === 1 ? 'cuadra' : 'cuadras'} a pie`;
}

function buildBusCartelSummaryLine(route, safeHtml) {
    const busLegs = (route?.legs || []).filter(leg => leg?.mode === 'bus' && ((Array.isArray(leg._allBranches) && leg._allBranches.length > 0) || (Array.isArray(leg.validBranches) && leg.validBranches.length > 0) || leg.destinationSummary || leg.destination));
    if (busLegs.length === 0) return null;
    const leg = busLegs[0];
    const lineLabel = String(leg.displayLineName || leg.lineName || 'Colectivo').replace(/^Línea\s*/i, '');
    const allBranches = Array.isArray(leg._allBranches) && leg._allBranches.length > 0
        ? leg._allBranches
        : (Array.isArray(leg.validBranches) ? leg.validBranches : []);
    const count = allBranches.length > 0 ? allBranches.length : 1;
    const destText = leg.destinationSummary || leg.destination || '';
    const fastTypes = Array.isArray(leg.serviceTypes) && leg.serviceTypes.length > 0
        ? leg.serviceTypes
        : (leg.serviceType ? [leg.serviceType] : []);
    const fastTag = fastTypes.length > 0
        ? `<span class="dir-service-badge is-fast"><span aria-hidden="true">${/diferencial/i.test(fastTypes[0]) ? '⭐' : '⚡'}</span> ${safeHtml(fastTypes[0])}</span>`
        : '';
    const selectedTag = leg.selectedBranch
        ? `<span class="dir-branch-selected-tag">Solo ${safeHtml(leg.selectedBranch)}</span>`
        : '';
    const prefix = leg.selectedBranch ? '' : (count > 1 ? `${count} ramales · ` : '');
    return {
        lineLabel,
        count,
        destText,
        fastTag,
        compactHtml: (destText || selectedTag)
            ? `<div class="dir-compact-cartel-line">${selectedTag}<span class="dir-compact-cartel-text">${prefix}${safeHtml(destText)}</span>${fastTag}</div>`
            : ''
    };
}

function getBranchDisplayMinutes(branch, serviceId) {
    if (!branch) return null;
    if (branch.rideMinByService && typeof branch.rideMinByService === 'object') {
        const svcVal = Number(branch.rideMinByService[serviceId] ?? branch.rideMinByService.HI ?? Object.values(branch.rideMinByService)[0]);
        if (Number.isFinite(svcVal) && svcVal > 0) return Math.round(svcVal);
    }
    const raw = Number(branch.busMinutes);
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
}

function buildBusBranchSelectorHtml(route, routeIndex, safeHtml, nowMs = Date.now()) {
    const busLeg = (route?.legs || []).find(leg => leg?.mode === 'bus');
    if (!busLeg) return '';
    const allBranches = Array.isArray(busLeg._allBranches) && busLeg._allBranches.length > 0
        ? busLeg._allBranches
        : (Array.isArray(busLeg.validBranches) ? busLeg.validBranches : []);
    if (allBranches.length === 0) return '';

    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const serviceId = typeof getBuenosAiresClock === 'function' ? getBuenosAiresClock(nowMs).serviceId : 'HI';
    const rawLine = String(busLeg.displayLineName || busLeg.lineName || 'Colectivo').replace(/^Línea\s*/i, '');
    const baseLine = rawLine.replace(/[^0-9]/g, '') || rawLine;
    const selected = String(busLeg.selectedBranch || '').trim();

    const shortDest = raw => String(raw || '').replace(/^(?:Est\.|Estación)\s+/i, '').trim();

    // Si la línea tiene un único ramal, no mostrar un selector aparte (ya está en el chip principal).
    if (allBranches.length <= 1) {
        return '';
    }

    const expandedSections = directionsState.expandedCardSections instanceof Set
        ? directionsState.expandedCardSections
        : (directionsState.expandedCardSections = new Set());
    const branchesKey = `${routeIndex}:branches`;
    const branchesOpen = expandedSections.has(branchesKey);

    const allChip = `
        <button type="button" class="dir-branch-pill is-all${!selected ? ' is-selected' : ''}" data-action="directions-select-branch" data-route-idx="${routeIndex}" data-action-arg="all" data-action-stop="true" aria-pressed="${!selected}">
            <span>Todos (${allBranches.length})</span>
        </button>
    `;

    const uniqueDests = new Set(allBranches.map(b => shortDest(b.destination).toLowerCase()).filter(Boolean));
    const showDestInPill = uniqueDests.size > 1;

    const renderBranchChip = (b) => {
        const isPicked = Boolean(selected && selected.toUpperCase() === String(b.line || '').toUpperCase());
        const bMin = getBranchDisplayMinutes(b, serviceId);
        const icon = b.serviceType ? (/diferencial/i.test(b.serviceType) ? '⭐ ' : '⚡ ') : '';
        const modeShort = b.serviceType
            ? (/semirr/i.test(b.serviceType) ? 'Semirráp.' : b.serviceType)
            : '';
        const destClean = showDestInPill ? shortDest(b.destination) : '';
        const middleLabel = [destClean, modeShort].filter(Boolean).join(' ') || shortDest(b.destination) || 'Común';
        const minTag = bMin ? ` · ${bMin}'` : '';
        return `
            <button type="button" class="dir-branch-pill${isPicked ? ' is-selected' : ''}${b.serviceType ? ' is-fast-branch' : ''}" data-action="directions-select-branch" data-route-idx="${routeIndex}" data-action-arg="${safeHtml(b.line || '')}" data-action-stop="true" aria-pressed="${isPicked}" title="${safeHtml(`${b.line || ''} ${b.destination || ''} ${b.serviceType || 'Común'}`.trim())}">
                <span class="dir-branch-pill-code">${icon}${safeHtml(b.line || '')}</span>
                <span class="dir-branch-pill-label">${safeHtml(middleLabel)}${safeHtml(minTag)}</span>
            </button>
        `;
    };

    const fastBranches = allBranches.filter(b => Boolean(b.serviceType));
    const commonBranches = allBranches.filter(b => !b.serviceType);
    const hasBothGroups = fastBranches.length > 0 && commonBranches.length > 0;

    const groupsHtml = hasBothGroups
        ? `
            <div class="dir-branch-pills-row">${allChip}</div>
            <div class="dir-branch-group">
                <div class="dir-branch-group-label">⚡ Rápido / Expreso (${fastBranches.length})</div>
                <div class="dir-branch-pills-row">${fastBranches.map(renderBranchChip).join('')}</div>
            </div>
            <div class="dir-branch-group">
                <div class="dir-branch-group-label">Común (${commonBranches.length})</div>
                <div class="dir-branch-pills-row">${commonBranches.map(renderBranchChip).join('')}</div>
            </div>
        `
        : `<div class="dir-branch-pills-row">${allChip}${allBranches.map(renderBranchChip).join('')}</div>`;

    const selectedBranchObj = selected
        ? allBranches.find(b => String(b?.line || '').toUpperCase() === selected.toUpperCase())
        : null;
    let footerMeta = '';
    if (selectedBranchObj) {
        const parts = [
            selectedBranchObj.destination,
            selectedBranchObj.serviceType || 'Común',
            selectedBranchObj.via,
            Number.isFinite(Number(selectedBranchObj.stopsCount)) && Number(selectedBranchObj.stopsCount) > 0 ? `${selectedBranchObj.stopsCount} paradas` : '',
            selectedBranchObj.sameStop === false && selectedBranchObj.boardStop ? `subís en ${fmtStop(selectedBranchObj.boardStop)}` : ''
        ].filter(Boolean);
        footerMeta = parts.join(' · ');
    }

    const summaryPillText = selected
        ? `Solo ${selected}`
        : `Todos`;

    return `
        <div class="dir-collapsible-block dir-branch-collapsible${branchesOpen ? ' is-open' : ''}">
            <button type="button" class="dir-detail-toggle" data-toggle-section="branches" data-route-idx="${routeIndex}" data-action-stop="true" aria-expanded="${branchesOpen}">
                <span class="dir-detail-toggle-main">
                    <span class="dir-detail-toggle-title">🔀 Ramales del ${safeHtml(baseLine)} (${allBranches.length})</span>
                    <span class="dir-branch-active-pill">${safeHtml(summaryPillText)}</span>
                </span>
                <span class="dir-detail-toggle-cta">${branchesOpen ? 'Ocultar ▴' : 'Elegir ▾'}</span>
            </button>
            <div class="dir-detail-panel dir-branch-panel" data-section-panel="branches" ${branchesOpen ? '' : 'hidden'}>
                <div class="dir-branch-picker" role="group" aria-label="Ramales del ${safeHtml(baseLine)} (${allBranches.length})">
                    ${groupsHtml}
                    ${footerMeta ? `<div class="dir-branch-selected-meta">${safeHtml(footerMeta)}</div>` : ''}
                </div>
            </div>
        </div>
    `;
}

function selectDirectionsBusBranch(routeIndex, branchLine) {
    const routes = directionsState.routes;
    if (!Array.isArray(routes) || !routes[routeIndex]) return false;
    const route = routes[routeIndex];
    const busLegIdx = (route.legs || []).findIndex(l => l && l.mode === 'bus');
    if (busLegIdx < 0) return false;
    const busLeg = route.legs[busLegIdx];

    if (!route._branchAllSnapshot) {
        const origBranches = Array.isArray(busLeg.validBranches) ? busLeg.validBranches.slice() : [];
        busLeg._allBranches = origBranches;
        route._branchAllSnapshot = {
            title: route.title,
            durationMin: route.durationMin,
            distanceMeters: route.distanceMeters,
            summaryPills: (route.summaryPills || []).map(p => ({ ...p })),
            steps: (route.steps || []).map(s => ({ ...s })),
            legs: (route.legs || []).map(l => ({
                ...l,
                ...(Array.isArray(l.validBranches) ? { validBranches: l.validBranches.slice() } : {}),
                ...(Array.isArray(l.serviceTypes) ? { serviceTypes: l.serviceTypes.slice() } : {}),
            })),
        };
    }

    const snap = route._branchAllSnapshot;
    const allBranches = Array.isArray(busLeg._allBranches) ? busLeg._allBranches : (snap.legs[busLegIdx]?.validBranches || []);
    const targetRaw = String(branchLine || 'all').trim();
    const currentlySelected = String(busLeg.selectedBranch || '').trim();
    const shouldResetAll = !targetRaw
        || targetRaw.toLowerCase() === 'all'
        || (currentlySelected && currentlySelected.toUpperCase() === targetRaw.toUpperCase());

    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const fmtDist = m => (typeof formatDistanceText === 'function' ? formatDistanceText(m) : `${Math.round(m)} m`);

    if (shouldResetAll) {
        route.title = snap.title;
        route.durationMin = snap.durationMin;
        route.distanceMeters = snap.distanceMeters;
        route.summaryPills = snap.summaryPills.map(p => ({ ...p }));
        route.steps = snap.steps.map(s => ({ ...s }));
        route.legs = snap.legs.map(l => ({
            ...l,
            ...(Array.isArray(l.validBranches) ? { validBranches: l.validBranches.slice() } : {}),
            ...(Array.isArray(l.serviceTypes) ? { serviceTypes: l.serviceTypes.slice() } : {}),
        }));
        route.legs[busLegIdx]._allBranches = allBranches;
        delete route.legs[busLegIdx].selectedBranch;
    } else {
        const chosen = allBranches.find(b => String(b?.line || '').toUpperCase() === targetRaw.toUpperCase())
            || (/^\d+[A-ZÑ][A-ZÑ0-9]*$/i.test(targetRaw) ? {
                line: targetRaw.toUpperCase(),
                branch: targetRaw.replace(/^\d+/, '').toUpperCase(),
                destination: snap.legs[busLegIdx]?.destination || '',
                serviceType: '',
                via: 'en vivo (GPS)'
            } : null);
        if (!chosen) return false;

        const baseLeg = snap.legs[busLegIdx];
        const nextLegs = snap.legs.map(l => ({ ...l }));
        const nextBus = nextLegs[busLegIdx];
        const branchLabel = `Línea ${chosen.line}`;
        const boardName = chosen.boardStop ? fmtStop(chosen.boardStop) : baseLeg.fromName;
        const alightName = chosen.alightStop ? fmtStop(chosen.alightStop) : baseLeg.toName;

        nextBus.selectedBranch = chosen.line;
        nextBus._allBranches = allBranches;
        nextBus.validBranches = [chosen];
        nextBus.lineName = branchLabel;
        nextBus.displayLineName = branchLabel;
        nextBus.headsign = chosen.headsign || baseLeg.headsign || '';
        nextBus.destination = chosen.destination || chosen.line;
        nextBus.destinationSummary = chosen.destination || chosen.line;
        nextBus.serviceType = chosen.serviceType || '';
        nextBus.serviceTypes = chosen.serviceType ? [chosen.serviceType] : [];
        nextBus.hasCommonService = !chosen.serviceType;
        nextBus.via = chosen.via || '';
        nextBus.fromName = boardName;
        nextBus.toName = alightName;
        if (Number.isFinite(Number(chosen.directionId))) nextBus.directionId = Number(chosen.directionId);
        if (Number.isFinite(Number(chosen.busMinutes)) && Number(chosen.busMinutes) > 0) {
            nextBus.durationMin = Math.round(Number(chosen.busMinutes));
        }
        nextBus.rideMinByService = chosen.rideMinByService || null;
        if (Number.isFinite(Number(chosen.distanceMeters)) && Number(chosen.distanceMeters) > 0) {
            nextBus.distanceMeters = Math.round(Number(chosen.distanceMeters));
        }
        if (Number.isFinite(Number(chosen.stopsCount)) && Number(chosen.stopsCount) > 0) {
            nextBus.stopsCount = Number(chosen.stopsCount);
        }
        if (chosen.timeSource) nextBus.timeSource = chosen.timeSource;
        nextBus.schedule = chosen.schedule || null;
        if (Array.isArray(chosen.coords) && chosen.coords.length >= 2) {
            nextBus.coords = chosen.coords;
        }
        if (Array.isArray(chosen.approachCoords) && chosen.approachCoords.length >= 2) {
            nextBus.approachCoords = chosen.approachCoords;
        }
        if (Array.isArray(chosen.stops) && chosen.stops.length >= 2) {
            nextBus.stops = chosen.stops.map(s => ({ ...s, name: fmtStop(s.name) }));
        }

        // Si el ramal elegido sube o baja en otra parada, actualizar las caminatas de acceso/egreso.
        const origPt = directionsState.origin;
        const destPt = directionsState.destination;
        const walkBefore = busLegIdx > 0 && nextLegs[busLegIdx - 1]?.mode === 'walk' ? nextLegs[busLegIdx - 1] : null;
        const walkAfter = busLegIdx + 1 < nextLegs.length && nextLegs[busLegIdx + 1]?.mode === 'walk' ? nextLegs[busLegIdx + 1] : null;
        if (walkBefore && Number.isFinite(Number(chosen.walkToStopMeters))) {
            walkBefore.distanceMeters = Math.round(Number(chosen.walkToStopMeters));
            walkBefore.durationMin = walkBefore.distanceMeters < 30 ? 0 : Math.max(1, Math.round(walkBefore.distanceMeters / 80));
            walkBefore.toName = boardName;
            if (origPt && Number.isFinite(Number(chosen.boardLat)) && Number.isFinite(Number(chosen.boardLon))) {
                walkBefore.coords = [[origPt.lat, origPt.lon], [Number(chosen.boardLat), Number(chosen.boardLon)]];
            }
        }
        if (walkAfter && Number.isFinite(Number(chosen.walkFromStopMeters))) {
            walkAfter.distanceMeters = Math.round(Number(chosen.walkFromStopMeters));
            walkAfter.durationMin = walkAfter.distanceMeters < 30 ? 0 : Math.max(1, Math.round(walkAfter.distanceMeters / 80));
            walkAfter.fromName = alightName;
            if (destPt && Number.isFinite(Number(chosen.alightLat)) && Number.isFinite(Number(chosen.alightLon))) {
                walkAfter.coords = [[Number(chosen.alightLat), Number(chosen.alightLon)], [destPt.lat, destPt.lon]];
            }
        }

        const totalDist = nextLegs.reduce((sum, l) => sum + (Number(l.distanceMeters) || 0), 0);
        const destPart = chosen.destination ? ` hacia ${chosen.destination}` : '';
        const extras = [chosen.serviceType, chosen.via].filter(Boolean).join(' · ');
        const stopsNote = Number.isFinite(Number(nextBus.stopsCount)) ? `${nextBus.stopsCount} paradas; ` : '';
        const nextSteps = [];
        const nextPills = [];
        if (walkBefore && walkBefore.distanceMeters >= 30) {
            nextSteps.push({ icon: '🚶', text: `Caminar ${fmtDist(walkBefore.distanceMeters)} (~${walkBefore.durationMin} min) hasta ${boardName}` });
            nextPills.push({ icon: '🚶', text: `${walkBefore.durationMin}m`, color: '#64748b' });
        }
        nextSteps.push({
            icon: '🚌',
            text: `Tomar ${branchLabel}${destPart}${extras ? ` (${extras})` : ''} en ${boardName} y bajar en ${alightName} (${stopsNote}viaje ~${nextBus.durationMin} min)`
        });
        nextPills.push({ icon: '🚌', text: branchLabel, color: nextBus.color || '#f59e0b' });
        if (walkAfter && walkAfter.distanceMeters >= 30) {
            nextSteps.push({ icon: '🚶', text: `Caminar ${fmtDist(walkAfter.distanceMeters)} (~${walkAfter.durationMin} min) hasta destino` });
            nextPills.push({ icon: '🚶', text: `${walkAfter.durationMin}m`, color: '#64748b' });
        }

        route.legs = nextLegs;
        route.title = chosen.destination ? `${branchLabel} · ${chosen.destination}` : branchLabel;
        route.distanceMeters = totalDist;
        route.summaryPills = nextPills;
        route.steps = nextSteps;
    }

    const nowMs = Date.now();
    const timing = computeRouteDepartureTiming(route, nowMs);
    if (typeof syncRouteDurationWithTiming === 'function') {
        syncRouteDurationWithTiming(route, timing, nowMs);
    }
    route._timing = timing;

    directionsState.selectedRouteIndex = routeIndex;
    directionsState.step = 'route';
    directionsState.cameraMode = 'boarding';
    directionsState.userMovedCamera = false;

    renderDirectionsResults();
    syncDirectionsSaveTripButton();
    if (typeof drawDirectionsRoute === 'function') {
        drawDirectionsRoute(route, { fitBounds: true });
    }
    if (typeof renderMarkers === 'function') {
        renderMarkers();
    }
    if (typeof enrichAccessWalkingLegsForRoutes === 'function') {
        enrichAccessWalkingLegsForRoutes([route], { selectedIndex: 0 });
    }
    return true;
}

function buildBusCartelCompactHtml(route, safeHtml) {
    return buildBusCartelSummaryLine(route, safeHtml)?.compactHtml || '';
}

function buildBusCartelDetailHtml(route, safeHtml) {
    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const groupBranchesByDest = (list) => {
        const byDest = new Map();
        for (const b of list) {
            const dest = String(b.destination || b.headsign || b.line || '').trim();
            if (!dest) continue;
            const key = dest.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^(?:est\.|estacion)\s+/i, '').trim();
            if (!byDest.has(key)) {
                byDest.set(key, { destination: dest, commonVias: new Set(), hasCommon: false, fastModes: new Map() });
            } else if (/^est\./i.test(byDest.get(key).destination) && !/^est\./i.test(dest)) {
                byDest.get(key).destination = dest;
            }
            const entry = byDest.get(key);
            const via = String(b.via || '').trim();
            if (b.serviceType) {
                if (!entry.fastModes.has(b.serviceType)) entry.fastModes.set(b.serviceType, new Set());
                if (via) entry.fastModes.get(b.serviceType).add(via);
            } else {
                entry.hasCommon = true;
                if (via) entry.commonVias.add(via);
            }
        }
        return [...byDest.values()];
    };
    const renderGroupRows = (groups) => groups.map(g => {
        const tags = [];
        if (g.hasCommon) {
            const vias = [...g.commonVias].slice(0, 2).join(', ');
            tags.push(`<span class="dir-service-badge is-common">Común${vias ? ` (${safeHtml(vias)})` : ''}</span>`);
        }
        for (const [stype, viaSet] of g.fastModes) {
            const icon = /diferencial/i.test(stype) ? '⭐' : '⚡';
            const vias = [...viaSet].slice(0, 1).join(', ');
            tags.push(`<span class="dir-service-badge is-fast"><span aria-hidden="true">${icon}</span> ${safeHtml(stype)}${vias ? ` (${safeHtml(vias)})` : ''}</span>`);
        }
        return `
            <div class="dir-branch-row">
                <span class="dir-branch-dest">${safeHtml(g.destination)}</span>
                <div class="dir-branch-tags">${tags.join('')}</div>
            </div>
        `;
    }).join('');

    return (route.legs || [])
        .filter(leg => leg?.mode === 'bus' && ((Array.isArray(leg.validBranches) && leg.validBranches.length > 0) || leg.destination))
        .map(leg => {
            const list = Array.isArray(leg.validBranches) && leg.validBranches.length > 0
                ? leg.validBranches
                : [{ destination: leg.destination, serviceType: leg.serviceType, via: leg.via, sameStop: true, boardStop: leg.fromName }];
            const sameStop = list.filter(b => b.sameStop !== false);
            const otherStop = list.filter(b => b.sameStop === false);
            const primaryGroups = groupBranchesByDest(sameStop.length > 0 ? sameStop : list);
            const otherByStop = new Map();
            for (const b of otherStop) {
                const key = fmtStop(b.boardStop || 'otra parada cercana');
                if (!otherByStop.has(key)) otherByStop.set(key, []);
                otherByStop.get(key).push(b);
            }
            const extraGroupsHtml = [...otherByStop.entries()].map(([stopName, subList]) => `
                <div class="dir-branches-subrow">
                    <span class="dir-branches-sublabel">También desde ${safeHtml(stopName)}:</span>
                    ${renderGroupRows(groupBranchesByDest(subList))}
                </div>
            `).join('');
            const lineLabel = leg.displayLineName || leg.lineName || 'Colectivo';
            return `
                <div class="dir-valid-branches">
                    <div class="dir-branches-header">Cartel del ${safeHtml(lineLabel.replace(/^Línea\s*/i, ''))} que te sirve</div>
                    <div class="dir-branch-list">${renderGroupRows(primaryGroups)}</div>
                    ${extraGroupsHtml}
                </div>
            `;
        }).join('');
}

function buildCardBoardStopHtml(route, safeHtml) {
    if (!route || route.type === 'walk') return '';
    const firstTransit = (route.legs || []).find(leg => leg && leg.mode !== 'walk');
    if (!firstTransit) return '';
    const rawStop = firstTransit.boardStopName
        || firstTransit.stops?.find(s => s.role === 'board')?.name
        || firstTransit.fromName
        || '';
    if (!rawStop) return '';
    const cleanStop = (firstTransit.mode === 'bus' && typeof formatBusStopName === 'function')
        ? formatBusStopName(rawStop)
        : String(rawStop).replace(/^\d+\s*[-–:]\s*/, '').trim();
    if (!cleanStop || /^Origen$/i.test(cleanStop)) return '';
    const actionVerb = firstTransit.mode === 'bike' ? 'Retirás en' : 'Subís en';
    return `<div class="dir-card-board-line"><span aria-hidden="true">📍</span><span>${actionVerb} <strong>${safeHtml(cleanStop)}</strong></span></div>`;
}

function renderDirectionsResults() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    syncDirectionsEmptySheetState();

    const allRoutes = directionsState.routes || [];
    if (allRoutes.length === 0) {
        const { origin, destination } = directionsState;
        if (!origin || !destination) {
            renderDirectionsInitialPrompt();
            return;
        }
        const distM = (typeof haversineMeters === 'function')
            ? haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon)
            : 0;
        const longHint = distM > 6000
            ? 'No encontramos una ruta directa en transporte público para este trayecto. Probá subir el límite de cuadras en Opciones o elegir un punto intermedio.'
            : `No encontramos rutas dentro de ${directionsState.walkBlocks} cuadras a pie. Probá subir el límite en Opciones.`;
        container.innerHTML = `<p class="directions-empty">${longHint}</p>`;
        return;
    }

    const filteredEntries = getFilteredDirectionsEntries();
    if (filteredEntries.length === 0) {
        container.innerHTML = `<p class="directions-empty">No hay recorridos para este filtro. Probá tocar <strong>Todos</strong> arriba.</p>`;
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const nowMs = Date.now();
    const visibleLimit = Math.max(6, Number(directionsState.visibleCount) || 6);
    const visibleEntries = filteredEntries.slice(0, visibleLimit);
    const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);
    const comparedSet = directionsState.comparedRouteIndices instanceof Set ? directionsState.comparedRouteIndices : new Set();

    const activeCount = Number.isInteger(directionsState.selectedRouteIndex) ? 1 : 0;
    const extraComparedCount = [...comparedSet].filter(i => i !== directionsState.selectedRouteIndex && !!allRoutes[i]).length;
    const onMapCount = activeCount + extraComparedCount;
    const subtitleText = extraComparedCount > 0
        ? `${onMapCount} comparados en el mapa`
        : (activeCount > 0 ? 'Tocá otra opción para cambiar' : 'Tocá una opción para ver dónde subís');
    const headerHtml = `
        <div class="dir-options-header" data-peek-end>
            <h3 class="dir-options-title">${filteredEntries.length} ${filteredEntries.length === 1 ? 'recorrido' : 'recorridos'}</h3>
            <span class="dir-options-subtitle">${subtitleText}</span>
        </div>
    `;

    const cardsHtml = visibleEntries.map(({ route, index }) => {
        const isActive = index === directionsState.selectedRouteIndex;
        const isCompared = comparedSet.has(index);
        const isOnMap = isActive || isCompared;
        const accentColor = route.legs?.find(l => l && l.mode !== 'walk')?.color || '#4f46e5';
        const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
        const timing = computeRouteDepartureTiming(route, nowMs);
        if (typeof syncRouteDurationWithTiming === 'function') {
            syncRouteDurationWithTiming(route, timing, nowMs);
        }
        route._timing = timing;
        const timingHtml = buildRouteTimingHtml(timing, { routeIndex: index, compact: !isActive });
        const walkSummary = formatWalkSummaryBlocks(route);

        const busLegsForPills = (route.legs || []).filter(l => l && l.mode === 'bus');
        let busPillCursor = 0;
        // En viajes en transporte público o bici, ocultar píldoras de caminata del resumen (se explican en Paso a paso).
        const visiblePills = route.type === 'walk'
            ? (route.summaryPills || [])
            : (route.summaryPills || []).filter(p => p && p.icon !== '🚶');
        const pillsHtml = visiblePills.map((pill, pIdx) => {
            let pillText = String(pill.text || '');
            if (pill.icon === '🚌') {
                const matchingLeg = busLegsForPills[busPillCursor++];
                const compactName = pillText.replace(/^Línea\s+/i, '').trim() || pillText;
                const allBr = Array.isArray(matchingLeg?._allBranches) && matchingLeg._allBranches.length > 0
                    ? matchingLeg._allBranches
                    : (Array.isArray(matchingLeg?.validBranches) ? matchingLeg.validBranches : []);
                if (busLegsForPills.length === 1 && allBr.length <= 1) {
                    const dest = String(matchingLeg?.destination || allBr[0]?.destination || '').trim();
                    pillText = dest ? `${compactName} · ${dest}` : compactName;
                } else {
                    const rideMin = Number(matchingLeg?.durationMin);
                    if (Number.isFinite(rideMin) && rideMin > 0 && !/\d+\s*(?:m|min)\b/i.test(pillText)) {
                        pillText = `${compactName} · ${rideMin}m`;
                    }
                }
            }
            const pillColor = safeHtml(pill.color || '#4f46e5');
            return `
                ${pIdx > 0 ? '<span class="leg-arrow" aria-hidden="true">➔</span>' : ''}
                <span class="leg-pill${pill.icon === '🚶' ? ' is-walk-pill' : ''}" style="--pill-color: ${pillColor};">
                    <span aria-hidden="true">${safeHtml(pill.icon)}</span>
                    <span>${safeHtml(pillText)}</span>
                </span>
            `;
        }).join('');
        const boardStopHtml = buildCardBoardStopHtml(route, safeHtml);
        const cartelMeta = buildBusCartelSummaryLine(route, safeHtml);
        const cartelCompactHtml = !isActive && cartelMeta ? cartelMeta.compactHtml : '';

        let expandedHtml = '';
        if (isActive) {
            const branchPickerHtml = buildBusBranchSelectorHtml(route, index, safeHtml, nowMs);
            const steps = route.steps || [];
            const stepsHtml = steps.map((step, sIdx) => `
                <li class="dir-timeline-step is-clickable" role="button" tabindex="0" data-action="directions-focus-step" data-route-idx="${index}" data-action-arg="${sIdx}" data-action-stop="true" title="Ver este tramo en el mapa">
                    <span class="dir-timeline-icon" aria-hidden="true">${safeHtml(step.icon)}</span>
                    <span class="dir-timeline-text">${safeHtml(step.text)}</span>
                    <span class="dir-timeline-focus-hint" aria-hidden="true">Ver ↗</span>
                </li>
            `).join('');
            const expandedSections = directionsState.expandedCardSections instanceof Set
                ? directionsState.expandedCardSections
                : (directionsState.expandedCardSections = new Set());
            const stepsKey = `${index}:steps`;
            const stepsOpen = expandedSections.has(stepsKey);

            const stepsToggleHtml = steps.length > 0 ? `
                <div class="dir-collapsible-block${stepsOpen ? ' is-open' : ''}">
                    <button type="button" class="dir-detail-toggle" data-toggle-section="steps" data-route-idx="${index}" data-action-stop="true" aria-expanded="${stepsOpen}">
                        <span class="dir-detail-toggle-main">
                            <span class="dir-detail-toggle-title">📍 Paso a paso (${steps.length})</span>
                        </span>
                        <span class="dir-detail-toggle-cta">${stepsOpen ? 'Ocultar ▴' : 'Ver ▾'}</span>
                    </button>
                    <div class="dir-detail-panel" data-section-panel="steps" ${stepsOpen ? '' : 'hidden'}>
                        <ol class="dir-timeline" aria-label="Paso a paso del recorrido">
                            ${stepsHtml}
                        </ol>
                    </div>
                </div>
            ` : '';

            const hasTripEndpoints = !!(directionsState.origin && directionsState.destination);
            const activeBranchMeta = getActiveSelectedBusBranchMeta();
            const favTarget = hasTripEndpoints && typeof getTripFavoriteTarget === 'function'
                ? getTripFavoriteTarget(directionsState.origin, directionsState.destination, directionsState.walkBlocks, activeBranchMeta)
                : null;
            const isSavedTrip = !!(favTarget && typeof isFavorite === 'function' && isFavorite(favTarget));
            const saveLabelText = isSavedTrip
                ? (activeBranchMeta?.line ? `Guardado ${activeBranchMeta.line}` : 'Guardado')
                : (activeBranchMeta?.line ? `Guardar ${activeBranchMeta.line}` : 'Guardar');
            const actionsBarHtml = hasTripEndpoints ? `
                <div class="dir-card-actions-bar">
                    <button type="button" id="directions-save-trip-btn" data-action="directions-toggle-fav-trip" data-action-stop="true" class="dir-card-action-btn is-save${isSavedTrip ? ' is-saved' : ''}" aria-pressed="${isSavedTrip}" title="${isSavedTrip ? 'Quitar de favoritos' : 'Guardar en favoritos'}">
                        <span class="dir-save-trip-star" aria-hidden="true">${isSavedTrip ? '★' : '☆'}</span>
                        <span id="directions-save-trip-label">${safeHtml(saveLabelText)}</span>
                    </button>
                    <button type="button" id="directions-share-trip-btn" data-action="directions-share-trip" data-action-stop="true" class="dir-card-action-btn" title="Copiar link de este viaje">
                        <span aria-hidden="true">🔗</span>
                        <span>Link</span>
                    </button>
                    <button type="button" id="directions-share-wa-btn" data-action="directions-share-whatsapp" data-action-stop="true" class="dir-card-action-btn is-whatsapp" title="Enviar este viaje por WhatsApp">
                        <span aria-hidden="true">💬</span>
                        <span>WhatsApp</span>
                    </button>
                </div>
            ` : '';

            expandedHtml = `
                <div class="dir-accordion-body">
                    <div class="card-timing-slot" data-timing-slot="${index}" data-timing-expanded="true">
                        ${timingHtml}
                    </div>
                    ${branchPickerHtml}
                    ${stepsToggleHtml}
                    ${actionsBarHtml}
                </div>
            `;
        }

        const compareLabel = isActive ? 'En mapa' : (isCompared ? '✓ Comparando' : 'Comparar');
        return `
            <article class="directions-card dir-accordion-card${isActive ? ' is-active is-expanded' : ' is-compact'}${isCompared ? ' is-compared' : ''}" data-route-index="${index}" style="--route-accent:${safeHtml(accentColor)}">
                <div class="dir-accordion-head" role="button" tabindex="0" aria-expanded="${isActive}" aria-label="Opción ${index + 1}, ${safeHtml(fmtDur(route.durationMin))}. ${isActive ? 'Seleccionada' : 'Ver recorrido'}">
                    <div class="dir-accordion-main">
                        <div class="card-header-row">
                            <div class="card-duration-wrap">
                                <span class="card-duration">${safeHtml(fmtDur(route.durationMin))}</span>
                            </div>
                            <div class="card-header-right">
                                ${tagBadge}
                            </div>
                        </div>
                        ${boardStopHtml}
                        <div class="card-legs-flow">
                            ${pillsHtml}
                        </div>
                        ${cartelCompactHtml}
                        ${!isActive ? `<div class="card-timing-slot" data-timing-slot="${index}" data-timing-expanded="false">${timingHtml}</div>` : ''}
                    </div>
                    <button type="button" class="dir-compare-toggle${isOnMap ? ' is-checked' : ''}${isActive ? ' is-primary-active' : ''}" data-compare-index="${index}" data-action-stop="true" aria-pressed="${isOnMap}" aria-label="${isOnMap ? 'Quitar recorrido del mapa' : 'Comparar recorrido en el mapa'}" title="${isActive ? 'Ocultar del mapa' : (isCompared ? 'Dejar de comparar en el mapa' : 'Superponer en el mapa para comparar')}">
                        <span class="dir-compare-pill" aria-hidden="true">${compareLabel}</span>
                    </button>
                </div>
                ${expandedHtml}
            </article>
        `;
    }).join('');

    const moreBtnHtml = remainingCount > 0
        ? `<button type="button" id="directions-show-more" class="dir-show-more-btn">Ver más resultados (+${remainingCount})</button>`
        : '';

    container.innerHTML = headerHtml + cardsHtml + moreBtnHtml;

    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }

    if (typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('.dir-accordion-head').forEach(head => {
            const card = head.closest?.('.directions-card');
            const idx = Number(card?.dataset?.routeIndex);
            head.addEventListener('click', (e) => {
                if (e?.target?.closest?.('[data-action-stop="true"]')) return;
                if (Number.isInteger(idx)) selectDirectionsRoute(idx);
            });
            head.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (Number.isInteger(idx)) selectDirectionsRoute(idx);
                }
            });
        });

        container.querySelectorAll('[data-compare-index]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const idx = Number(btn.dataset.compareIndex);
                if (Number.isInteger(idx)) toggleDirectionsCompareRoute(idx);
            });
        });

        container.querySelectorAll('[data-toggle-section]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const section = btn.dataset.toggleSection;
                const idx = Number(btn.dataset.routeIdx);
                const block = btn.closest('.dir-collapsible-block');
                const panel = block?.querySelector(`[data-section-panel="${section}"]`);
                if (!block || !panel) return;
                if (!(directionsState.expandedCardSections instanceof Set)) {
                    directionsState.expandedCardSections = new Set();
                }
                const key = `${idx}:${section}`;
                const willOpen = panel.hidden;
                panel.hidden = !willOpen;
                block.classList.toggle('is-open', willOpen);
                btn.setAttribute('aria-expanded', String(willOpen));
                const cta = btn.querySelector('.dir-detail-toggle-cta');
                if (cta) cta.textContent = willOpen ? 'Ocultar ▴' : 'Ver ▾';
                if (willOpen) directionsState.expandedCardSections.add(key);
                else directionsState.expandedCardSections.delete(key);
            });
        });

        container.querySelectorAll('.dir-timeline-step.is-clickable').forEach(stepEl => {
            stepEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    const rIdx = Number(stepEl.dataset.routeIdx);
                    const sIdx = Number(stepEl.dataset.actionArg);
                    if (typeof focusDirectionsStepOnMap === 'function') {
                        focusDirectionsStepOnMap(rIdx, sIdx);
                    }
                }
            });
        });
    }

    if (typeof container.querySelector === 'function') {
        container.querySelector('#directions-show-more')?.addEventListener?.('click', () => {
            showMoreDirectionsRoutes();
        });
    }
}

function renderSelectedRouteDetail(route, index) {
    const container = document.getElementById('directions-results');
    if (!container || !route) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
    const nowMs = Date.now();
    const timing = computeRouteDepartureTiming(route, nowMs);
    if (typeof syncRouteDurationWithTiming === 'function') {
        syncRouteDurationWithTiming(route, timing, nowMs);
    }
    route._timing = timing;
    const timingHtml = buildRouteTimingHtml(timing, { routeIndex: index });
    const walkSummary = formatWalkSummaryBlocks(route);

    const pillsHtml = (route.summaryPills || []).map((pill, pIdx) => `
        ${pIdx > 0 ? '<span class="leg-arrow" aria-hidden="true">➔</span>' : ''}
        <span class="leg-pill" style="background-color: ${safeHtml(pill.color)}15; color: ${safeHtml(pill.color)}; border: 1px solid ${safeHtml(pill.color)}40;">
            <span aria-hidden="true">${safeHtml(pill.icon)}</span>
            <span>${safeHtml(pill.text)}</span>
        </span>
    `).join('');

    const validBranchesHtml = buildBusCartelDetailHtml(route, safeHtml);

    const stepsHtml = (route.steps || []).map(step => `
        <li class="dir-timeline-step">
            <span class="dir-timeline-icon" aria-hidden="true">${safeHtml(step.icon)}</span>
            <span class="dir-timeline-text">${safeHtml(step.text)}</span>
        </li>
    `).join('');

    container.innerHTML = `
        <div class="dir-route-detail">
            <div class="dir-route-toolbar">
                <button type="button" id="directions-back-options" data-action="directions-back-options" class="dir-route-back-btn">
                    <span aria-hidden="true">←</span>
                    <span>${directionsState.routes.length > 1 ? `Ver las ${directionsState.routes.length} opciones` : 'Volver a opciones'}</span>
                </button>
                <button type="button" data-action="directions-focus-full" class="dir-route-map-btn">
                    <span>Ver viaje completo</span>
                </button>
            </div>

            <div class="dir-route-hero">
                <div class="dir-option-badge-row">
                    <span class="dir-option-index">Opción ${index + 1} elegida</span>
                    ${tagBadge}
                </div>
                <div class="card-header-row">
                    <div class="card-duration-wrap">
                        <span class="card-duration">⏱️ ${safeHtml(fmtDur(route.durationMin))}</span>
                        <span class="card-distance">(${formatDistanceText(route.distanceMeters)})</span>
                    </div>
                    <span class="dir-walk-pill">🚶 ${safeHtml(walkSummary)}</span>
                </div>
                <div class="card-legs-flow">
                    ${pillsHtml}
                </div>
                ${validBranchesHtml}
                <div class="card-timing-slot" data-timing-slot="${index}">
                    ${timingHtml}
                </div>
            </div>

            <ol class="dir-timeline" aria-label="Paso a paso del recorrido">
                ${stepsHtml}
            </ol>

            <button type="button" data-action="directions-reset" class="dir-new-trip-btn">
                <span>Planificar otro viaje</span>
            </button>
        </div>
    `;
}


// ─── Setup Inicial ───────────────────────────────────────────────────────────

function renderWalkBlocksControl() {
    const group = document.getElementById('directions-walk-group');
    const optLabel = document.getElementById('directions-options-label');
    if (optLabel) optLabel.textContent = `Hasta ${directionsState.walkBlocks} cuadras`;
    if (!group) return;
    if (group.dataset && group.dataset.options !== 'ready') {
        group.dataset.options = 'ready';
        group.innerHTML = WALK_BLOCK_OPTIONS.map(value => {
            const label = WALK_BLOCK_LABELS[value] || `${value} cuadras`;
            return `<button type="button" role="radio" class="dir-inline-walk-chip" data-blocks="${value}" aria-label="${label}, hasta ${value} cuadras">${value} cuadras</button>`;
        }).join('');
    }
    if (typeof setRadioGroupValue === 'function') {
        setRadioGroupValue(group, option => Number(option.dataset.blocks) === directionsState.walkBlocks);
    }
}

function setWalkBlocks(value) {
    const blocks = normalizeWalkBlocks(value);
    const changed = blocks !== directionsState.walkBlocks;
    directionsState.walkBlocks = blocks;
    writeStoredWalkBlocks(blocks);
    renderWalkBlocksControl();
    renderDirectionsTripSummary();
    if (changed && directionsState.origin && directionsState.destination) {
        calculateDirectionsRoutes();
    }
}

function initWalkBlocksControl() {
    directionsState.walkBlocks = readStoredWalkBlocks();
    renderWalkBlocksControl();
    const group = document.getElementById('directions-walk-group');
    if (!group || group.dataset?.walkReady === 'true') return;
    if (group.dataset) group.dataset.walkReady = 'true';
    const options = () => [...(group.querySelectorAll?.('[role="radio"]') || [])].filter(item => !item.disabled);
    group.addEventListener?.('click', event => {
        const option = event.target?.closest?.('[role="radio"]');
        if (!option || !group.contains?.(option)) return;
        const blocks = Number(option.dataset?.blocks ?? option.getAttribute?.('data-blocks'));
        if (Number.isFinite(blocks)) chooseDirectionsWalkBlocks(blocks);
    });
    group.addEventListener?.('keydown', event => {
        const items = options();
        const index = items.indexOf(document.activeElement);
        if (index < 0) return;
        let next = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % items.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        if (next >= 0) {
            event.preventDefault();
            items[next].focus();
            const blocks = Number(items[next].dataset?.blocks ?? items[next].getAttribute?.('data-blocks'));
            if (Number.isFinite(blocks)) setWalkBlocks(blocks);
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            const blocks = Number(items[index].dataset?.blocks ?? items[index].getAttribute?.('data-blocks'));
            if (Number.isFinite(blocks)) chooseDirectionsWalkBlocks(blocks);
        }
    });
}

function initDirectionsEvents() {
    initWalkBlocksControl();
    const originInput = document.getElementById('directions-origin');
    const destInput = document.getElementById('directions-dest');

    const bindEnterSelect = (inputEl, field) => {
        inputEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            const firstValid = (directionsState.lastSuggestions || []).find(item => Number.isFinite(item?.lat) && Number.isFinite(item?.lon));
            if (firstValid && !document.getElementById('directions-suggestions')?.hidden) {
                e.preventDefault();
                selectSuggestion(field, firstValid);
            } else if (inputEl.value.trim().length >= 2) {
                e.preventDefault();
                handleDirectionsInput(field, inputEl.value, { immediate: true });
            }
        });
    };

    const bindBoxFocus = (inputEl) => {
        const box = inputEl?.closest?.('.dir-single-input-box');
        if (!box || box.dataset?.boxFocusReady === 'true') return;
        if (box.dataset) box.dataset.boxFocusReady = 'true';
        box.addEventListener?.('click', (e) => {
            if (e.target?.closest?.('button') || document.activeElement === inputEl) return;
            inputEl.focus?.();
        });
    };

    if (originInput) {
        bindBoxFocus(originInput);
        originInput.addEventListener('input', (e) => {
            clearDirectionsAutoAdvance();
            handleDirectionsInput('origin', e.target.value);
        });
        originInput.addEventListener('focus', () => {
            clearDirectionsAutoAdvance();
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(true, originInput);
            if (originInput.value.trim().length >= 2) handleDirectionsInput('origin', originInput.value);
        });
        originInput.addEventListener('blur', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(false);
        });
        bindEnterSelect(originInput, 'origin');
    }

    if (destInput) {
        bindBoxFocus(destInput);
        destInput.addEventListener('input', (e) => handleDirectionsInput('destination', e.target.value));
        destInput.addEventListener('focus', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(true, destInput);
            if (destInput.value.trim().length >= 2) handleDirectionsInput('destination', destInput.value);
        });
        destInput.addEventListener('blur', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(false);
        });
        bindEnterSelect(destInput, 'destination');
    }

    const modeTabs = document.getElementById('directions-mode-tabs');
    if (modeTabs && modeTabs.dataset?.tabsReady !== 'true') {
        if (modeTabs.dataset) modeTabs.dataset.tabsReady = 'true';
        modeTabs.addEventListener('click', (e) => {
            const tab = e.target?.closest?.('[data-dir-mode]');
            if (!tab) return;
            setDirectionsModeFilter(tab.dataset.dirMode);
        });
    }

    // Cerrar sugerencias al hacer click fuera
    document.addEventListener('click', (e) => {
        const panel = document.getElementById('directions-panel');
        const topBar = document.getElementById('directions-top-bar');
        const suggestions = document.getElementById('directions-suggestions');
        if (suggestions && !suggestions.hidden && !panel?.contains(e.target) && !topBar?.contains(e.target)) {
            hideSuggestions();
        }
    });

    // Cerrar panel con tecla Escape si está abierto
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && (directionsState.isOpen || document.getElementById('directions-panel')?.classList.contains('is-open'))) {
            const sugg = document.getElementById('directions-suggestions');
            if (sugg && !sugg.hidden) {
                hideSuggestions();
            } else {
                closeDirectionsPanel();
            }
        }
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDirectionsEvents);
} else {
    initDirectionsEvents();
}

// Exponer a globalThis para integración y tests
globalThis.toggleDirectionsPanel = toggleDirectionsPanel;
globalThis.openDirectionsPanel = openDirectionsPanel;
globalThis.syncDirectionsSaveTripButton = syncDirectionsSaveTripButton;
globalThis.toggleDirectionsFavoriteTrip = toggleDirectionsFavoriteTrip;
globalThis.closeDirectionsPanel = closeDirectionsPanel;
globalThis.handleDirectionsBack = handleDirectionsBack;
globalThis.goToDirectionsStep = goToDirectionsStep;
globalThis.confirmDirectionsOriginStep = confirmDirectionsOriginStep;
globalThis.chooseDirectionsIntent = chooseDirectionsIntent;
globalThis.preloadServicesForLocation = preloadServicesForLocation;
globalThis.confirmDirectionsDestinationStep = confirmDirectionsDestinationStep;
globalThis.confirmDirectionsWalkStep = confirmDirectionsWalkStep;
globalThis.chooseDirectionsWalkBlocks = chooseDirectionsWalkBlocks;
globalThis.isDirectionsWizardStep = isDirectionsWizardStep;
globalThis.backToDirectionsOptions = backToDirectionsOptions;
globalThis.toggleDirectionsMapPeek = toggleDirectionsMapPeek;
globalThis.updateDirectionsMapBanner = updateDirectionsMapBanner;
globalThis.setOriginToCurrentLocation = setOriginToCurrentLocation;
globalThis.swapDirectionsLocations = swapDirectionsLocations;
globalThis.clearDirectionsField = clearDirectionsField;
globalThis.resetDirectionsForm = resetDirectionsForm;
globalThis.startDirectionsMapPick = startDirectionsMapPick;
globalThis.selectDirectionsRoute = selectDirectionsRoute;
globalThis.selectDirectionsBusBranch = selectDirectionsBusBranch;
globalThis.getActiveSelectedBusBranchMeta = getActiveSelectedBusBranchMeta;
globalThis.calculateDirectionsRoutes = calculateDirectionsRoutes;
globalThis.computeDirectionsRoutes = computeRoutes;
globalThis.computeRouteDepartureTiming = computeRouteDepartureTiming;
globalThis.refreshDirectionsTimings = refreshDirectionsTimings;
globalThis.getActiveRouteTransitIds = getActiveRouteTransitIds;
globalThis.focusDirectionsBusAndOrigin = focusDirectionsBusAndOrigin;
globalThis.focusDirectionsFullRoute = focusDirectionsFullRoute;
globalThis.directionsState = directionsState;
globalThis.setDirectionsWalkBlocks = setWalkBlocks;
globalThis.toggleDirectionsOptionsDrawer = toggleDirectionsOptionsDrawer;
globalThis.setDirectionsModeFilter = setDirectionsModeFilter;
globalThis.toggleDirectionsCompareRoute = toggleDirectionsCompareRoute;
globalThis.showMoreDirectionsRoutes = showMoreDirectionsRoutes;
globalThis.renderDirectionsModeTabs = renderDirectionsModeTabs;
globalThis.getFilteredDirectionsEntries = getFilteredDirectionsEntries;

Object.assign(globalThis, { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, isDirectionsEmptyState, syncDirectionsEmptySheetState, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, preloadServicesForLocation, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsOptionsDrawer, routeMatchesModeFilter, getFilteredDirectionsEntries, renderDirectionsModeTabs, setDirectionsModeFilter, toggleDirectionsCompareRoute, showMoreDirectionsRoutes, toggleDirectionsMapPeek, isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, buildCardBoardStopHtml, buildBusBranchSelectorHtml, selectDirectionsBusBranch, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents });
export { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, isDirectionsEmptyState, syncDirectionsEmptySheetState, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, preloadServicesForLocation, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsOptionsDrawer, routeMatchesModeFilter, getFilteredDirectionsEntries, renderDirectionsModeTabs, setDirectionsModeFilter, toggleDirectionsCompareRoute, showMoreDirectionsRoutes, toggleDirectionsMapPeek, isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, buildCardBoardStopHtml, buildBusBranchSelectorHtml, selectDirectionsBusBranch, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents };
