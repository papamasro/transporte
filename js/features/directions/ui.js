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
    if ((!Array.isArray(globalThis.cache?.bus) || globalThis.cache.bus.length === 0 || busAge > 30_000)
        && typeof fetchBusSnapshot === 'function' && typeof updateBusCache === 'function') {
        tasks.push(fetchBusSnapshot().then(snapshot => {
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

function syncDirectionsStepperUI() {
    const step = directionsState.step;
    const panel = document.getElementById('directions-panel');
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
    if (resultsEl) resultsEl.hidden = !(step === 'options' || step === 'route');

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
    if (directionsState.step === 'route') {
        goToDirectionsStep('options');
        return;
    }
    if (directionsState.step === 'options') {
        goToDirectionsStep('walk');
        return;
    }
    if (directionsState.step === 'walk') {
        goToDirectionsStep('destination');
        return;
    }
    if (directionsState.step === 'destination') {
        directionsState.chosenIntent = null;
        goToDirectionsStep('intent');
        return;
    }
    if (directionsState.step === 'intent') {
        goToDirectionsStep('origin');
        return;
    }
    closeDirectionsPanel();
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
    const recents = directionsState.step === 'destination' && !directionsState.destination ? readRecentDestinations() : [];
    if (recents.length === 0) {
        container.hidden = true;
        container.innerHTML = '';
        return;
    }
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    container.innerHTML = recents.map((item, index) => `
        <button type="button" class="dir-recent-chip" data-recent-index="${index}">
            <span aria-hidden="true">🕘</span><span class="dir-recent-label">${safeHtml(item.label)}</span>
        </button>`).join('');
    container.hidden = false;
    if (typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('[data-recent-index]').forEach(btn => {
            btn.addEventListener('click', () => {
                const chosen = recents[Number(btn.dataset?.recentIndex)];
                if (!chosen) return;
                directionsState.destination = { lat: chosen.lat, lon: chosen.lon, label: chosen.label };
                setFieldStatus('destination', '', 'info');
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                goToDirectionsStep('walk');
            });
        });
    }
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
        if (!isApproximate) {
            scheduleDirectionsAutoAdvance('origin', 900);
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

    const { autoLocate = true, intent = null } = options;
    if (intent === 'directions') {
        directionsState.chosenIntent = 'directions';
    }

    // Si otros paneles estaban abiertos, cerrarlos
    if (typeof closeNearbyPanel === 'function') closeNearbyPanel({ restoreFilters: false });
    const livePanel = document.getElementById('live-panel');
    if (livePanel?.classList?.contains('is-open')) {
        livePanel.classList.remove('is-open');
        if (typeof setDashboardActionActive === 'function') setDashboardActionActive('live', false);
    }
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

    // Si ya había un recorrido elegido o rutas listas, restaurar ese paso.
    if (directionsState.origin && directionsState.destination && directionsState.routes.length > 0) {
        const targetStep = Number.isInteger(directionsState.selectedRouteIndex) ? 'route' : 'options';
        renderDirectionsInputs();
        goToDirectionsStep(targetStep, { skipFocus: true });
        return;
    }

    // Paso 1: si ya hay ubicación reciente guardada, usarla sin saltar el mapa;
    // si hay una guardada más vieja (hasta 7 días), centramos el mapa en esa zona mientras intenta GPS en vivo.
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
            setFieldStatus('origin', 'Tu última ubicación', 'success');
            usedCached = true;
        } else if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
            staleKnown = known;
        }
    }

    renderDirectionsInputs();
    if (directionsState.origin) {
        preloadServicesForLocation(directionsState.origin);
        const targetStep = directionsState.chosenIntent === 'directions' ? 'destination' : 'intent';
        goToDirectionsStep(targetStep, { skipFocus: true });
    } else {
        goToDirectionsStep('origin', { skipFocus: true });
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
        if (panel.dataset) panel.dataset.sheetFit = 'false';
    }

    globalThis._directionsActiveTransit = null;
    hideSuggestions();
    stopDirectionsMapPick();
    clearDirectionsMapOverlay();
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
        drawDirectionsPreviewMarkers();
        syncDirectionsStepperUI();
        renderDirectionsInitialPrompt();
    }
}

function clearDirectionsField(field) {
    clearDirectionsAutoAdvance();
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
    stopDirectionsTimingLoop();
    globalThis._directionsActiveTransit = null;
    renderDirectionsInputs();
    hideSuggestions();
    drawDirectionsPreviewMarkers();
    syncDirectionsStepperUI();
    renderDirectionsInitialPrompt();
}

function resetDirectionsForm() {
    clearDirectionsAutoAdvance();
    cancelOriginGpsLocate();
    directionsState.origin = null;
    directionsState.destination = null;
    directionsState.chosenIntent = null;
    directionsState.routes = [];
    directionsState.selectedRouteIndex = null;
    directionsState.originManualEdited = true;
    directionsState.mapPickExplicit = false;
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
    if (wasOpen && typeof remeasureSheet === 'function' && isMobileSheetViewport()) remeasureSheet();
}


// ─── Renderizado de Resultados en el Panel ───────────────────────────────────

function renderDirectionsInitialPrompt() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    container.innerHTML = `
        <p class="directions-empty">Ingresá un destino o tocá el mapa para calcular cómo llegar.</p>
    `;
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

function buildBusCartelCompactHtml(route, safeHtml) {
    const busLegs = (route?.legs || []).filter(leg => leg?.mode === 'bus' && (leg.destinationSummary || leg.destination));
    if (busLegs.length === 0) return '';
    const leg = busLegs[0];
    const destText = leg.destinationSummary || leg.destination || '';
    if (!destText) return '';
    const fastTypes = Array.isArray(leg.serviceTypes) && leg.serviceTypes.length > 0
        ? leg.serviceTypes
        : (leg.serviceType ? [leg.serviceType] : []);
    const hasCommon = leg.hasCommonService !== undefined ? !!leg.hasCommonService : fastTypes.length === 0;
    const badges = [];
    if (fastTypes.length > 0 && hasCommon) {
        badges.push('<span class="dir-service-badge is-common">Común</span>');
    }
    for (const st of fastTypes) {
        const icon = /diferencial/i.test(st) ? '⭐' : '⚡';
        badges.push(`<span class="dir-service-badge is-fast"><span aria-hidden="true">${icon}</span> ${safeHtml(st)}</span>`);
    }
    if (badges.length === 0 && (leg.validBranches?.length || 0) > 1) {
        badges.push('<span class="dir-service-badge is-common">Común</span>');
    }
    return `
        <div class="card-bus-cartel">
            <span class="card-bus-cartel-text">Cartel: <strong>${safeHtml(destText)}</strong></span>
            ${badges.length > 0 ? `<span class="card-bus-cartel-badges">${badges.join('')}</span>` : ''}
        </div>
    `;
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

function renderDirectionsResults() {
    const container = document.getElementById('directions-results');
    if (!container) return;

    const routes = directionsState.routes;
    if (!routes || routes.length === 0) {
        const { origin, destination } = directionsState;
        const distM = (origin && destination && typeof haversineMeters === 'function')
            ? haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon)
            : 0;
        const longHint = distM > 6000
            ? 'No encontramos una ruta directa en transporte público para este trayecto. Probá subir el límite de cuadras arriba o elegir un punto intermedio.'
            : `No encontramos rutas dentro de ${directionsState.walkBlocks} cuadras a pie. Probá subir el límite de cuadras arriba.`;
        container.innerHTML = `<p class="directions-empty">${longHint}</p>`;
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const nowMs = Date.now();
    const headerHtml = `
        <div class="dir-options-header">
            <h3 class="dir-options-title">Elegí cómo viajar</h3>
            <span class="dir-options-subtitle">Tocá una opción para ver el mapa</span>
        </div>
    `;

    const cardsHtml = routes.map((route, index) => {
        const isActive = index === directionsState.selectedRouteIndex;
        const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
        const timing = computeRouteDepartureTiming(route, nowMs);
        route._timing = timing;
        const timingHtml = buildRouteTimingHtml(timing, { routeIndex: index, compact: true });
        const walkSummary = formatWalkSummaryBlocks(route);

        const pillsHtml = (route.summaryPills || []).map((pill, pIdx) => `
            ${pIdx > 0 ? '<span class="leg-arrow" aria-hidden="true">➔</span>' : ''}
            <span class="leg-pill${pill.icon === '🚶' ? ' is-walk-pill' : ''}" style="background-color: ${safeHtml(pill.color)}15; color: ${safeHtml(pill.color)}; border: 1px solid ${safeHtml(pill.color)}40;">
                <span aria-hidden="true">${safeHtml(pill.icon)}</span>
                <span>${safeHtml(pill.text)}</span>
            </span>
        `).join('');
        const cartelHtml = buildBusCartelCompactHtml(route, safeHtml);

        return `
            <div class="directions-card is-compact ${isActive ? 'is-active' : ''}" data-route-index="${index}" role="button" tabindex="0" aria-pressed="${isActive}" aria-label="Opción ${index + 1}, ${safeHtml(fmtDur(route.durationMin))}. Ver recorrido en el mapa">
                <div class="card-header-row">
                    <div class="card-duration-wrap">
                        <span class="card-duration">${safeHtml(fmtDur(route.durationMin))}</span>
                        <span class="card-distance">${formatDistanceText(route.distanceMeters)} · ${safeHtml(walkSummary.replace(' a pie', ''))}</span>
                    </div>
                    <div class="card-header-right">
                        ${tagBadge}
                        <span class="dir-card-chevron" aria-hidden="true">→</span>
                    </div>
                </div>
                <div class="card-legs-flow">
                    ${pillsHtml}
                </div>
                ${cartelHtml}
                <div class="card-timing-slot" data-timing-slot="${index}">
                    ${timingHtml}
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = headerHtml + cardsHtml;

    const sheetBody = document.getElementById('sheet-body');
    if (sheetBody) sheetBody.scrollTop = 0;
    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }

    container.querySelectorAll('.directions-card').forEach(card => {
        card.addEventListener('click', (e) => {
            if (e?.target?.closest?.('[data-action-stop="true"]')) return;
            const idx = Number(card.dataset.routeIndex);
            selectDirectionsRoute(idx);
        });
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                const idx = Number(card.dataset.routeIndex);
                selectDirectionsRoute(idx);
            }
        });
    });
}

function renderSelectedRouteDetail(route, index) {
    const container = document.getElementById('directions-results');
    if (!container || !route) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
    const timing = computeRouteDepartureTiming(route, Date.now());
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
    if (!group) return;
    if (group.dataset && group.dataset.options !== 'ready') {
        group.dataset.options = 'ready';
        group.innerHTML = WALK_BLOCK_OPTIONS.map(value => {
            const label = WALK_BLOCK_LABELS[value] || `${value} cuadras`;
            return `
                <button type="button" role="radio" class="dir-walk-option" data-blocks="${value}" aria-label="${label}, hasta ${value} cuadras">
                    <span class="dir-walk-option-icon" aria-hidden="true">🚶</span>
                    <span class="dir-walk-option-copy">
                        <span class="dir-walk-option-title">${label}</span>
                        <span class="dir-walk-option-sub">hasta ${value} cuadras</span>
                    </span>
                    <i aria-hidden="true" data-lucide="chevron-right" class="dir-walk-option-arrow w-4 h-4"></i>
                </button>`;
        }).join('');
        if (typeof createLucideIconsIn === 'function') createLucideIconsIn(group);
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
    if (changed && directionsState.origin && directionsState.destination
        && (directionsState.step === 'options' || directionsState.step === 'route')) {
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

    // Cerrar sugerencias al hacer click fuera
    document.addEventListener('click', (e) => {
        const container = document.getElementById('directions-panel');
        const suggestions = document.getElementById('directions-suggestions');
        if (suggestions && !suggestions.hidden && !container?.contains(e.target)) {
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
globalThis.calculateDirectionsRoutes = calculateDirectionsRoutes;
globalThis.computeDirectionsRoutes = computeRoutes;
globalThis.computeRouteDepartureTiming = computeRouteDepartureTiming;
globalThis.refreshDirectionsTimings = refreshDirectionsTimings;
globalThis.getActiveRouteTransitIds = getActiveRouteTransitIds;
globalThis.focusDirectionsBusAndOrigin = focusDirectionsBusAndOrigin;
globalThis.focusDirectionsFullRoute = focusDirectionsFullRoute;
globalThis.directionsState = directionsState;
globalThis.setDirectionsWalkBlocks = setWalkBlocks;

Object.assign(globalThis, { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, preloadServicesForLocation, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsMapPeek, isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents });
export { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, isDirectionsWizardStep, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, syncDirectionsStepperUI, clearDirectionsAutoAdvance, scheduleDirectionsAutoAdvance, showDirectionsWizardSheet, goToDirectionsStep, confirmDirectionsOriginStep, chooseDirectionsIntent, preloadServicesForLocation, confirmDirectionsDestinationStep, confirmDirectionsWalkStep, chooseDirectionsWalkBlocks, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsMapPeek, isUsefulRecentLabel, readRecentDestinations, rememberRecentDestination, renderRecentDestinations, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents };
