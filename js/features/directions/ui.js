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
    if (field === 'origin') {
        directionsState.originStatus = { text, tone };
    } else {
        directionsState.destStatus = { text, tone };
    }
    const statusEl = document.getElementById(field === 'origin' ? 'directions-origin-status' : 'directions-dest-status');
    const textEl = document.getElementById(field === 'origin' ? 'directions-origin-status-text' : 'directions-dest-status-text');
    if (statusEl?.dataset) statusEl.dataset.tone = tone;
    if (textEl) textEl.textContent = text;
}

function syncDirectionsGpsButtonUI() {
    const btn = document.getElementById('directions-origin-gps-btn');
    const inlineBtn = document.getElementById('directions-origin-gps');
    const label = document.getElementById('directions-origin-gps-label');
    if (btn) {
        btn.classList?.toggle('is-loading', !!directionsState.originGpsLoading);
        btn.setAttribute?.('aria-busy', String(!!directionsState.originGpsLoading));
    }
    if (inlineBtn) {
        inlineBtn.classList?.toggle('is-loading', !!directionsState.originGpsLoading);
        inlineBtn.setAttribute?.('aria-busy', String(!!directionsState.originGpsLoading));
    }
    if (label) {
        label.textContent = directionsState.originGpsLoading ? 'Buscando GPS…' : 'Usar mi ubicación';
    }
}

function updateDirectionsMapBanner() {
    const banner = document.getElementById('directions-map-banner');
    const textEl = document.getElementById('directions-map-banner-text');
    const actionBtn = document.getElementById('directions-map-banner-action');
    if (!banner) return;

    const isPickingStage = directionsState.isOpen
        && (directionsState.step === 'origin' || directionsState.step === 'destination');

    if (!isPickingStage) {
        banner.hidden = true;
        return;
    }

    const field = directionsState.step;
    if (banner.dataset) banner.dataset.field = field;
    const point = field === 'origin' ? directionsState.origin : directionsState.destination;
    const sheetIsPeek = isMobileSheetViewport() && typeof getSheetState === 'function' && getSheetState() === 'peek';

    if (field === 'origin') {
        if (textEl) {
            textEl.textContent = point
                ? 'Salida marcada · Arrastrá el pin A para ajustar'
                : `${mapTapVerb()} para marcar desde dónde salís`;
        }
        if (actionBtn) {
            actionBtn.hidden = !(point && sheetIsPeek);
            actionBtn.textContent = 'Siguiente →';
            actionBtn.onclick = () => {
                if (typeof setSheetState === 'function') setSheetState('half', { silent: true });
                confirmDirectionsOriginStep();
            };
        }
    } else {
        if (textEl) {
            textEl.textContent = point
                ? 'Destino marcado · Arrastrá el pin B para ajustar'
                : `${mapTapVerb()} para marcar a dónde vas`;
        }
        if (actionBtn) {
            actionBtn.hidden = !(point && sheetIsPeek);
            actionBtn.textContent = 'Ver 3 opciones →';
            actionBtn.onclick = () => {
                if (typeof setSheetState === 'function') setSheetState('half', { silent: true });
                confirmDirectionsDestinationStep();
            };
        }
    }

    banner.hidden = false;
}

function syncDirectionsHeaderStatus() {
    if (typeof setMapStatusDirectionsContext !== 'function') return;
    if (!directionsState.isOpen) {
        setMapStatusDirectionsContext(null);
        return;
    }
    const routeCount = directionsState.routes.length;
    const labels = {
        origin: 'Elegí tu salida',
        destination: 'Elegí tu destino',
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

    if (!directionsState.isOpen || directionsState.step === 'origin') {
        container.hidden = true;
        container.innerHTML = '';
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const originLabel = safeHtml(directionsState.origin?.label || 'Punto A');
    const destLabel = safeHtml(directionsState.destination?.label || 'Elegir destino');
    const showDestRow = directionsState.step === 'options' || directionsState.step === 'route';
    const showInlineWalk = directionsState.step === 'options';

    const walkChipsHtml = showInlineWalk
        ? `<div class="dir-inline-walk-bar" role="radiogroup" aria-label="Cuadras máximas a caminar">
            <span class="dir-summary-walk-badge">🚶 Caminata máx.: <strong>${directionsState.walkBlocks} cuadras</strong></span>
            <div class="dir-inline-walk-chips">
                ${WALK_BLOCK_OPTIONS.map(val => `<button type="button" role="radio" aria-checked="${val === directionsState.walkBlocks}" class="dir-inline-walk-chip" data-inline-blocks="${val}" aria-label="${val} cuadras">${val}</button>`).join('')}
            </div>
           </div>`
        : '';

    container.innerHTML = `
        <div class="dir-summary-row">
            <span class="directions-dot origin-dot" aria-hidden="true"></span>
            <span class="dir-summary-text">Desde: <strong>${originLabel}</strong></span>
            <button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="origin">Cambiar</button>
        </div>
        ${showDestRow ? `
        <div class="dir-summary-row">
            <span class="directions-dot dest-dot" aria-hidden="true"></span>
            <span class="dir-summary-text">Hasta: <strong>${destLabel}</strong></span>
            <button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="destination">Cambiar</button>
        </div>` : ''}
        ${!showInlineWalk ? `
        <div class="dir-summary-meta">
            <span class="dir-summary-walk-badge">🚶 Caminata máx.: <strong>${directionsState.walkBlocks} cuadras</strong></span>
            <div class="dir-summary-actions">
                ${showDestRow ? `<button type="button" class="dir-summary-edit" data-action="directions-swap">Invertir A↔B</button>` : `<button type="button" class="dir-summary-edit" data-action="directions-step" data-action-arg="origin">Ajustar</button>`}
            </div>
        </div>` : walkChipsHtml}
    `;

    if (showInlineWalk && typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('[data-inline-blocks]').forEach(btn => {
            btn.addEventListener('click', () => {
                const val = Number(btn.dataset?.inlineBlocks ?? btn.getAttribute?.('data-inline-blocks'));
                if (Number.isFinite(val)) setWalkBlocks(val);
            });
        });
    }

    container.hidden = false;
}

function syncDirectionsStepperUI() {
    const panel = document.getElementById('directions-panel');
    if (panel?.dataset) panel.dataset.step = directionsState.step;

    const currentIndex = DIRECTIONS_STEPS.indexOf(directionsState.step);
    const canReach = {
        origin: true,
        destination: !!directionsState.origin,
        options: !!(directionsState.origin && directionsState.destination && (directionsState.routes.length > 0 || directionsState.isRouting)),
        route: Number.isInteger(directionsState.selectedRouteIndex) && !!directionsState.routes[directionsState.selectedRouteIndex]
    };

    const stepper = document.getElementById('directions-stepper');
    if (stepper && typeof stepper.querySelectorAll === 'function') {
        stepper.querySelectorAll('[data-dir-step]').forEach(btn => {
            const stepName = btn.dataset?.dirStep ?? btn.getAttribute?.('data-dir-step');
            const idx = DIRECTIONS_STEPS.indexOf(stepName);
            const status = idx === currentIndex ? 'current' : (idx < currentIndex && canReach[stepName] ? 'done' : 'todo');
            if (btn.dataset) btn.dataset.status = status;
            btn.disabled = !canReach[stepName];
            if (status === 'current') btn.setAttribute?.('aria-current', 'step');
            else btn.removeAttribute?.('aria-current');
        });
    }

    const stageOrigin = document.getElementById('directions-stage-origin');
    const stageDest = document.getElementById('directions-stage-destination');
    const resultsEl = document.getElementById('directions-results');
    if (stageOrigin) stageOrigin.hidden = directionsState.step !== 'origin';
    if (stageDest) stageDest.hidden = directionsState.step !== 'destination';
    if (resultsEl) resultsEl.hidden = !(directionsState.step === 'options' || directionsState.step === 'route');

    const nextBtn = document.getElementById('directions-next-dest');
    if (nextBtn) nextBtn.disabled = !directionsState.origin;

    const findBtn = document.getElementById('directions-find-routes');
    if (findBtn) findBtn.disabled = !(directionsState.origin && directionsState.destination);

    const backLabel = document.getElementById('directions-back-label');
    if (backLabel) {
        backLabel.textContent = directionsState.step === 'origin' ? 'Explorar' : 'Atrás';
    }

    renderDirectionsTripSummary();
    updateDirectionsMapBanner();
    syncDirectionsHeaderStatus();
    syncDirectionsGpsButtonUI();

    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }
}


// ─── Navegación entre los 4 pasos ────────────────────────────────────────────

function goToDirectionsStep(step, options = {}) {
    if (!DIRECTIONS_STEPS.includes(step)) return;

    if (step === 'destination' && !directionsState.origin) {
        setFieldStatus('origin', 'Primero marcá tu salida en el mapa o escribí una dirección.', 'warning');
        return;
    }
    if (step === 'options' && (!directionsState.origin || !directionsState.destination)) {
        return;
    }
    if (step === 'route' && !(Number.isInteger(directionsState.selectedRouteIndex) && directionsState.routes[directionsState.selectedRouteIndex])) {
        return;
    }

    hideSuggestions();
    directionsState.step = step;
    const sheetBody = document.getElementById('sheet-body');
    if (sheetBody) sheetBody.scrollTop = 0;

    if (step === 'origin') {
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers();
        attachInteractiveMapPick('origin');
    } else if (step === 'destination') {
        cancelOriginGpsLocate();
        stopDirectionsTimingLoop();
        directionsState.selectedRouteIndex = null;
        drawDirectionsPreviewMarkers({ fitBounds: !!(directionsState.origin && directionsState.destination) });
        attachInteractiveMapPick('destination');
        if (!options.skipFocus && !isMobileSheetViewport() && typeof setTimeout === 'function') {
            setTimeout(() => document.getElementById('directions-dest')?.focus?.(), 80);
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
    if (typeof createLucideIconsIn === 'function') {
        createLucideIconsIn(document.getElementById('directions-panel'));
    }
}

function confirmDirectionsOriginStep() {
    if (!directionsState.origin) {
        setFieldStatus('origin', `Primero marcá desde dónde salís (${mapTapVerb(false)} o escribí tu dirección).`, 'warning');
        return;
    }
    goToDirectionsStep('destination');
}

function confirmDirectionsDestinationStep() {
    if (!directionsState.origin) {
        goToDirectionsStep('origin');
        return;
    }
    if (!directionsState.destination) {
        setFieldStatus('destination', `Indicá a dónde vas (${mapTapVerb(false)} o elegí una sugerencia).`, 'warning');
        return;
    }
    calculateDirectionsRoutes();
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
        goToDirectionsStep('destination');
        return;
    }
    if (directionsState.step === 'destination') {
        goToDirectionsStep('origin');
        return;
    }
    closeDirectionsPanel();
}

function toggleDirectionsMapPeek() {
    if (!isMobileSheetViewport() || typeof setSheetState !== 'function' || typeof getSheetState !== 'function') return;
    setSheetState(getSheetState() === 'peek' ? 'half' : 'peek');
}

// ─── Auto-localización inteligente y discreta (sin saltos ni errores gruesos) ─

function requestDirectionsOriginGPS({ auto = false } = {}) {
    if (directionsState.originGpsLoading && auto) return;
    cancelOriginGpsLocate();

    if (typeof acquireUserLocationOnce !== 'function') {
        if (!auto) {
            setFieldStatus('origin', `No pudimos acceder al GPS. ${mapTapVerb()} para marcar tu salida.`, 'warning');
        }
        return;
    }

    directionsState.originGpsLoading = true;
    syncDirectionsGpsButtonUI();
    setFieldStatus(
        'origin',
        auto
            ? `Buscando tu ubicación… También podés ${mapTapVerb(false)} o escribir una dirección.`
            : 'Buscando tu ubicación exacta… No movemos el mapa hasta tenerla.',
        'loading'
    );

    // Si el usuario mueve o hace zoom en el mapa mientras buscamos en automático, cancelamos al instante.
    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (auto && mapInstance && typeof mapInstance.on === 'function') {
        directionsState.mapInteractionCancelHandler = () => {
            cancelOriginGpsLocate();
            if (!directionsState.origin) {
                setFieldStatus('origin', `${mapTapVerb()} para marcar tu salida o escribí una dirección.`, 'info');
            }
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
                setFieldStatus(
                    'origin',
                    accText
                        ? `Usamos tu última ubicación guardada (GPS aproximado ±${accText}) · Mové el pin A si estás en otro lado.`
                        : 'Usamos tu última ubicación guardada · Mové el pin A si estás en otro lado.',
                    'info'
                );
                renderDirectionsInputs();
                drawDirectionsPreviewMarkers();
                centerMapOnDirectionsPoint(fallbackKnown.lat, fallbackKnown.lon, 15);
                syncDirectionsStepperUI();
                if (!fallbackKnown.label) {
                    reverseGeocodePoint(fallbackKnown.lat, fallbackKnown.lon, 'origin');
                }
                return;
            }

            if (res?.reason === 'insecure') {
                setFieldStatus(
                    'origin',
                    `El navegador bloquea el GPS sin HTTPS. Abrilo por HTTPS/localhost o ${mapTapVerb(false)}.`,
                    'warning'
                );
            } else if (res?.reason === 'imprecise') {
                setFieldStatus(
                    'origin',
                    auto
                        ? `Tu dispositivo solo dio una ubicación aproximada (±${accText}). ${mapTapVerb()} o escribí tu esquina.`
                        : `Señal demasiado imprecisa (±${accText}). Mejor ${mapTapVerb(false)} o escribí tu dirección.`,
                    'warning'
                );
            } else if (res?.reason === 'outside-amba') {
                setFieldStatus('origin', `La ubicación detectada está fuera del AMBA. ${mapTapVerb()} para marcar tu salida.`, 'warning');
            } else if (res?.reason === 'denied') {
                setFieldStatus('origin', `Sin permiso de ubicación. Activalo en el navegador o ${mapTapVerb(false)}.`, auto ? 'info' : 'warning');
            } else if (res?.reason === 'timeout') {
                setFieldStatus(
                    'origin',
                    auto
                        ? `${mapTapVerb()} para marcar tu salida o escribí una dirección.`
                        : `El GPS tardó demasiado en responder. Reintentá o ${mapTapVerb(false)}.`,
                    auto ? 'info' : 'warning'
                );
            } else {
                setFieldStatus(
                    'origin',
                    auto
                        ? `${mapTapVerb()} para marcar tu salida o escribí una dirección.`
                        : `No pudimos obtener señal GPS. Revisá la ubicación del dispositivo o ${mapTapVerb(false)}.`,
                    auto ? 'info' : 'warning'
                );
            }
            return;
        }

        const locationPayload = { lat: res.lat, lon: res.lon, timestamp: Date.now() };
        try {
            if (globalThis.cache) globalThis.cache.userLocation = locationPayload;
            if (typeof persistUserLocation === 'function') persistUserLocation(locationPayload);
        } catch {}

        directionsState.origin = {
            lat: res.lat,
            lon: res.lon,
            label: 'Mi ubicación',
            isUserLocation: true,
            accuracy: res.accuracy
        };

        const accText = (res.accuracy && typeof formatLocationAccuracy === 'function')
            ? formatLocationAccuracy(res.accuracy)
            : (res.accuracy ? `${Math.round(res.accuracy)} m` : '');

        if (res.precision === 'approximate' && accText) {
            setFieldStatus(
                'origin',
                `Ubicación aproximada (±${accText}). Si no es exacta, arrastrá el pin A en el mapa.`,
                'warning'
            );
        } else {
            setFieldStatus(
                'origin',
                accText
                    ? `Ubicación detectada (±${accText}) · Si querés, arrastrá el pin A para afinar.`
                    : 'Ubicación detectada · Podés arrastrar el pin A o seguir al destino.',
                'success'
            );
        }

        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        centerMapOnDirectionsPoint(res.lat, res.lon, res.precision === 'approximate' ? 14 : 15);
        syncDirectionsStepperUI();
        reverseGeocodePoint(res.lat, res.lon, 'origin');
    }).catch(() => {
        cancelOriginGpsLocate();
    });
}

// ─── Control de apertura y cierre del panel ───────────────────────────────────

function toggleDirectionsPanel() {
    if (typeof isFeatureEnabled === 'function' && !isFeatureEnabled('directionsPanel')) return;

    const panel = document.getElementById('directions-panel');
    const isOpen = directionsState.isOpen || panel?.classList?.contains('is-open');
    if (isOpen) {
        closeDirectionsPanel();
    } else {
        openDirectionsPanel();
    }
}

async function openDirectionsPanel(options = {}) {
    if (typeof isFeatureEnabled === 'function' && !isFeatureEnabled('directionsPanel')) return;

    const { autoLocate = true } = options;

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
            setFieldStatus('origin', 'Usamos tu última ubicación confirmada · Podés mover el pin A o cambiarla.', 'success');
            usedCached = true;
        } else if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
            staleKnown = known;
        }
    }

    renderDirectionsInputs();
    goToDirectionsStep('origin', { skipFocus: true });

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
    cancelOriginGpsLocate();
    stopDirectionsTimingLoop();
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('directions', false);
    }

    const panel = document.getElementById('directions-panel');
    if (panel) {
        panel.classList.remove('is-open');
        panel.inert = true;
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
    if (field === 'origin') {
        cancelOriginGpsLocate();
        directionsState.originManualEdited = true;
        directionsState.origin = null;
        const el = document.getElementById('directions-origin');
        if (el) el.value = '';
        setFieldStatus('origin', `${mapTapVerb()} para marcar tu salida o escribí una dirección.`, 'info');
    } else {
        directionsState.destination = null;
        const el = document.getElementById('directions-dest');
        if (el) el.value = '';
        setFieldStatus('destination', `${mapTapVerb()} para marcar el destino o escribí una dirección.`, 'info');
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
    cancelOriginGpsLocate();
    directionsState.origin = null;
    directionsState.destination = null;
    directionsState.routes = [];
    directionsState.selectedRouteIndex = null;
    directionsState.originManualEdited = true;
    directionsState.step = 'origin';
    stopDirectionsTimingLoop();
    globalThis._directionsActiveTransit = null;
    setFieldStatus('origin', `${mapTapVerb()} para marcar tu salida o escribí una dirección.`, 'info');
    setFieldStatus('destination', `${mapTapVerb()} para marcar el destino o escribí una dirección.`, 'info');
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
    if (sugg) {
        sugg.hidden = true;
        sugg.innerHTML = '';
    }
    directionsState.lastSuggestions = [];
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
            <span>Buscando las mejores rutas en AMBA...</span>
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

function renderDirectionsResults() {
    const container = document.getElementById('directions-results');
    if (!container) return;

    const routes = directionsState.routes;
    if (!routes || routes.length === 0) {
        container.innerHTML = `
            <p class="directions-empty">No encontramos rutas dentro de ${directionsState.walkBlocks} cuadras a pie. Probá subir el límite de cuadras arriba.</p>
        `;
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const nowMs = Date.now();
    const headerHtml = `
        <div class="dir-options-header">
            <h3 class="dir-options-title">Elegí una opción</h3>
            <span class="dir-options-subtitle">${routes.length} ${routes.length === 1 ? 'opción' : 'opciones'} · tocá para ver el recorrido</span>
        </div>
    `;

    const cardsHtml = routes.map((route, index) => {
        const isActive = index === directionsState.selectedRouteIndex;
        const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
        const timing = computeRouteDepartureTiming(route, nowMs);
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

        return `
            <div class="directions-card ${isActive ? 'is-active' : ''}" data-route-index="${index}" role="button" tabindex="0" aria-pressed="${isActive}">
                <div class="dir-option-badge-row">
                    <span class="dir-option-index">Opción ${index + 1}</span>
                    ${tagBadge}
                </div>
                <div class="card-header-row">
                    <div class="card-duration-wrap">
                        <span class="card-duration">⏱️ ${route.durationMin} min</span>
                        <span class="card-distance">(${formatDistanceText(route.distanceMeters)})</span>
                    </div>
                    <span class="dir-walk-pill">🚶 ${safeHtml(walkSummary)}</span>
                </div>
                <div class="card-legs-flow">
                    ${pillsHtml}
                </div>
                <div class="card-timing-slot" data-timing-slot="${index}">
                    ${timingHtml}
                </div>
                <div class="dir-card-cta">
                    <span>Ver recorrido en el mapa</span>
                    <span aria-hidden="true">→</span>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = headerHtml + cardsHtml;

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
                        <span class="card-duration">⏱️ ${route.durationMin} min</span>
                        <span class="card-distance">(${formatDistanceText(route.distanceMeters)})</span>
                    </div>
                    <span class="dir-walk-pill">🚶 ${safeHtml(walkSummary)}</span>
                </div>
                <div class="card-legs-flow">
                    ${pillsHtml}
                </div>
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
        group.innerHTML = WALK_BLOCK_OPTIONS
            .map(value => `<button type="button" role="radio" class="chip chip-small" data-blocks="${value}" aria-label="${value} cuadras">${value}</button>`)
            .join('');
    }
    if (typeof setRadioGroupValue === 'function') {
        setRadioGroupValue(group, option => Number(option.dataset.blocks) === directionsState.walkBlocks);
    }
    const hint = document.getElementById('directions-walk-hint');
    if (hint) {
        const meters = getMaxWalkRadiusMeters();
        hint.textContent = `hasta ${directionsState.walkBlocks} cuadras (${meters >= 1000 ? `${(meters / 1000).toLocaleString('es-AR')} km` : `${meters} m`})`;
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
    if (group && typeof setupRadioGroupKeyboard === 'function') {
        setupRadioGroupKeyboard(group, option => setWalkBlocks(Number(option.dataset.blocks)));
    }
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

    if (originInput) {
        originInput.addEventListener('input', (e) => handleDirectionsInput('origin', e.target.value));
        originInput.addEventListener('focus', () => {
            if (originInput.value.trim().length >= 2) handleDirectionsInput('origin', originInput.value);
        });
        bindEnterSelect(originInput, 'origin');
    }

    if (destInput) {
        destInput.addEventListener('input', (e) => handleDirectionsInput('destination', e.target.value));
        destInput.addEventListener('focus', () => {
            if (destInput.value.trim().length >= 2) handleDirectionsInput('destination', destInput.value);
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
globalThis.confirmDirectionsDestinationStep = confirmDirectionsDestinationStep;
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

Object.assign(globalThis, { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, syncDirectionsStepperUI, goToDirectionsStep, confirmDirectionsOriginStep, confirmDirectionsDestinationStep, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsMapPeek, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents });
export { cancelOriginGpsLocate, setFieldStatus, syncDirectionsGpsButtonUI, updateDirectionsMapBanner, syncDirectionsHeaderStatus, renderDirectionsTripSummary, syncDirectionsStepperUI, goToDirectionsStep, confirmDirectionsOriginStep, confirmDirectionsDestinationStep, backToDirectionsOptions, handleDirectionsBack, toggleDirectionsMapPeek, requestDirectionsOriginGPS, toggleDirectionsPanel, openDirectionsPanel, closeDirectionsPanel, renderDirectionsInputs, setOriginToCurrentLocation, swapDirectionsLocations, clearDirectionsField, resetDirectionsForm, hideSuggestions, renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, renderDirectionsResults, renderSelectedRouteDetail, renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents };
