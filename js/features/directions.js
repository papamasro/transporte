// Cómo ir / Planificador de viajes multimodal para el AMBA
// Permite ingresar origen y destino (por texto, GPS o seleccionando en el mapa)
// y calcula las mejores alternativas en Subte, Tren, Colectivo, Ecobici y Caminando.

(() => {
    const DIRECTIONS_STEPS = ['origin', 'destination', 'options', 'route'];

    const directionsState = {
        isOpen: false,
        step: 'origin', // 'origin' | 'destination' | 'options' | 'route'
        origin: null, // { lat: number, lon: number, label: string, isUserLocation?: boolean, accuracy?: number }
        destination: null, // { lat: number, lon: number, label: string }
        routes: [],
        selectedRouteIndex: null,
        activeField: null,
        mapPickField: null,
        mapPickHandler: null,
        mapInteractionCancelHandler: null,
        originGpsCancel: null,
        originGpsLoading: false,
        originAutoAttempted: false,
        originManualEdited: false,
        originStatus: { text: 'Tocá el mapa para marcar tu salida o escribí una dirección.', tone: 'info' },
        destStatus: { text: 'Tocá el mapa para marcar el destino o escribí una dirección.', tone: 'info' },
        reverseAbort: { origin: null, destination: null },
        searchDebounceTimer: null,
        searchAbortController: null,
        searchRequestId: 0,
        lastSuggestions: [],
        isRouting: false,
        walkBlocks: 10, // cuadras máximas a caminar en total (origen + destino)
        timingRefreshTimer: null
    };

    // ─── Máximo a caminar en total (en cuadras) ───────────────────────────────────
    // Una cuadra ≈ 100 m en línea recta. El límite es la suma de todos los tramos a pie
    // del viaje (ej. 30 cuadras pueden ser 20 para tomar el colectivo + 10 al bajar).
    const WALK_BLOCK_OPTIONS = [5, 10, 15, 20, 25, 30];
    const WALK_BLOCK_DEFAULT = 10;
    const WALK_BLOCK_METERS = 100;
    const WALK_DETOUR_FACTOR = 1.25;
    const WALK_BLOCKS_STORAGE_KEY = 'radaramba.walk-blocks-v1';

    function normalizeWalkBlocks(value) {
        const blocks = Number(value);
        return WALK_BLOCK_OPTIONS.includes(blocks) ? blocks : WALK_BLOCK_DEFAULT;
    }

    function readStoredWalkBlocks() {
        try {
            return normalizeWalkBlocks(globalThis.localStorage?.getItem(WALK_BLOCKS_STORAGE_KEY));
        } catch {
            return WALK_BLOCK_DEFAULT;
        }
    }

    function writeStoredWalkBlocks(blocks) {
        try {
            globalThis.localStorage?.setItem(WALK_BLOCKS_STORAGE_KEY, String(blocks));
        } catch {
            // sin storage la elección dura solo esta sesión
        }
    }

    // Presupuesto total en línea recta (m) sumando acceso desde origen + egreso hasta destino.
    function getMaxWalkRadiusMeters() {
        return normalizeWalkBlocks(directionsState.walkBlocks) * WALK_BLOCK_METERS;
    }

    // Distancia caminada total estimada (m, con rodeo de calles) para el mismo límite.
    function getMaxWalkPathMeters() {
        return Math.round(getMaxWalkRadiusMeters() * WALK_DETOUR_FACTOR);
    }

    function getRouteTotalWalkMeters(route) {
        return (route?.legs || [])
            .filter(leg => leg.mode === 'walk')
            .reduce((total, leg) => total + Math.max(0, Number(leg.distanceMeters) || 0), 0);
    }

    const SUBTE_FALLBACK_COLORS = {
        LineaA: '#0072ce',
        LineaB: '#eb1923',
        LineaC: '#00569d',
        LineaD: '#008033',
        LineaE: '#6d2077',
        LineaH: '#fec300',
        LineaP: '#f58220'
    };

    const TRAIN_FALLBACK_COLORS = {
        mitre: '#0080c8',
        sarmiento: '#009ee2',
        roca: '#005a9c',
        san_martin: '#e30613',
        belgrano_norte: '#b61726',
        belgrano_sur: '#802334',
        urquiza: '#ec1c24'
    };

    // Nodos de combinación de la red de subtes de Buenos Aires
    const SUBTE_TRANSFER_HUBS = [
        { name: 'Obelisco', matchNames: ['carlos pellegrini', 'diagonal norte', '9 de julio'] },
        { name: 'Plaza de Mayo', matchNames: ['peru', 'catedral', 'bolivar'] },
        { name: 'Pueyrredón / Corrientes', matchNames: ['pueyrredon', 'corrientes'] },
        { name: 'Santa Fe / Pueyrredón', matchNames: ['santa fe', 'pueyrredon'] },
        { name: 'Once / Miserere', matchNames: ['plaza miserere', 'once'] },
        { name: 'Independencia', matchNames: ['independencia'] },
        { name: 'Av. de Mayo / Lima', matchNames: ['lima', 'avenida de mayo'] },
        { name: 'Retiro', matchNames: ['retiro'] },
        { name: 'Jujuy / Humberto 1º', matchNames: ['jujuy', 'humberto 1'] }
    ];

    function getDirectionsLayer() {
        return (typeof layers !== 'undefined' && layers?.directionsRoute) ? layers.directionsRoute : null;
    }

    function clearDirectionsMapOverlay() {
        const layer = getDirectionsLayer();
        layer?.clearLayers?.();
    }

    function isMobileSheetViewport() {
        return globalThis.matchMedia?.('(max-width: 767px)')?.matches === true;
    }

    function isTouchPointer() {
        return !globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches;
    }

    function mapTapVerb(capitalized = true) {
        const text = isTouchPointer() ? 'tocá el mapa' : 'hacé clic en el mapa';
        return capitalized ? text.charAt(0).toUpperCase() + text.slice(1) : text;
    }

    function getMapFitPadding() {
        const isMobile = isMobileSheetViewport();
        if (isMobile) {
            const insets = typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets() : { top: 0, bottom: 0 };
            return {
                paddingTopLeft: [44, 72 + (insets.top || 0)],
                paddingBottomRight: [44, 48 + (insets.bottom || 0)],
                maxZoom: 16
            };
        }
        let leftPad = 50;
        const sheet = document.getElementById('app-sheet');
        if (sheet && typeof sheet.getBoundingClientRect === 'function' && sheet.dataset?.panelMinimized !== 'true') {
            const rect = sheet.getBoundingClientRect();
            if (rect.width > 0 && rect.right < (globalThis.innerWidth || 1200) * 0.65) {
                leftPad = Math.round(rect.right + 36);
            }
        }
        return {
            paddingTopLeft: [leftPad, 64],
            paddingBottomRight: [48, 48],
            maxZoom: 16
        };
    }

    function centerMapOnDirectionsPoint(lat, lon, targetZoom = 15) {
        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (!mapInstance || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
        try {
            const zoom = Math.max(mapInstance.getZoom?.() || 0, targetZoom);
            let center = [lat, lon];
            if (isMobileSheetViewport() && typeof getVisibleMapCenter === 'function') {
                center = getVisibleMapCenter([lat, lon], zoom);
            } else if (!isMobileSheetViewport() && typeof mapInstance.project === 'function' && typeof mapInstance.unproject === 'function') {
                const sheet = document.getElementById('app-sheet');
                if (sheet && typeof sheet.getBoundingClientRect === 'function' && sheet.dataset?.panelMinimized !== 'true') {
                    const rect = sheet.getBoundingClientRect();
                    if (rect.width > 0 && rect.right < (globalThis.innerWidth || 1200) * 0.65) {
                        const pt = mapInstance.project(L.latLng(lat, lon), zoom).subtract([rect.right / 2, 0]);
                        center = mapInstance.unproject(pt, zoom);
                    }
                }
            }
            if (typeof moveMapTo === 'function') {
                moveMapTo(mapInstance, center, zoom, { animate: true, duration: 0.75 });
            } else if (typeof mapInstance.setView === 'function') {
                mapInstance.setView(center, zoom);
            }
        } catch {}
    }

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
                <button type="button" class="dir-summary-edit" onclick="goToDirectionsStep('origin')">Cambiar</button>
            </div>
            ${showDestRow ? `
            <div class="dir-summary-row">
                <span class="directions-dot dest-dot" aria-hidden="true"></span>
                <span class="dir-summary-text">Hasta: <strong>${destLabel}</strong></span>
                <button type="button" class="dir-summary-edit" onclick="goToDirectionsStep('destination')">Cambiar</button>
            </div>` : ''}
            ${!showInlineWalk ? `
            <div class="dir-summary-meta">
                <span class="dir-summary-walk-badge">🚶 Caminata máx.: <strong>${directionsState.walkBlocks} cuadras</strong></span>
                <div class="dir-summary-actions">
                    ${showDestRow ? `<button type="button" class="dir-summary-edit" onclick="swapDirectionsLocations()">Invertir A↔B</button>` : `<button type="button" class="dir-summary-edit" onclick="goToDirectionsStep('origin')">Ajustar</button>`}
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

    function createDraggableDirectionsPin(lat, lon, role, label) {
        const isOrigin = role === 'origin';
        const letter = isOrigin ? 'A' : 'B';
        const cls = isOrigin ? 'is-origin' : 'is-dest';
        const pinCls = isOrigin ? 'directions-pin-origin' : 'directions-pin-dest';
        const canDrag = directionsState.step === 'origin' || directionsState.step === 'destination';
        const marker = L.marker([lat, lon], {
            draggable: canDrag,
            zIndexOffset: isOrigin ? 400 : 420,
            icon: L.divIcon({
                className: pinCls,
                html: `<div class="dir-map-pin ${cls}"><span class="dir-map-pin-pulse"></span><span>${letter}</span></div>`,
                iconSize: [32, 32],
                iconAnchor: [16, 16]
            })
        });
        const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
        marker.bindTooltip(`<b>${isOrigin ? 'Salida' : 'Destino'}:</b> ${safeHtml(label || (isOrigin ? 'Punto A' : 'Punto B'))}`, {
            direction: 'top',
            offset: [0, -16]
        });

        if (canDrag && typeof marker.on === 'function') {
            marker.on('dragstart', () => {
                if (isOrigin) cancelOriginGpsLocate();
            });
            marker.on('dragend', () => {
                const pos = marker.getLatLng?.();
                if (!pos) return;
                applyMapPickedPoint(role, pos.lat, pos.lng, { fromDrag: true });
            });
        }

        return marker;
    }

    function drawDirectionsPreviewMarkers({ fitBounds = false } = {}) {
        // En pasos 1, 2 y 3 no filtramos ni volcamos colectivos/subte/tren sobre el mapa.
        globalThis._directionsActiveTransit = null;
        if (typeof scheduleRenderMarkers === 'function') {
            scheduleRenderMarkers(50, { force: true });
        }

        const layer = getDirectionsLayer();
        if (!layer) return;
        layer.clearLayers();

        const points = [];
        const { origin, destination } = directionsState;

        if (origin && destination && typeof L?.polyline === 'function') {
            L.polyline([[origin.lat, origin.lon], [destination.lat, destination.lon]], {
                color: '#818cf8',
                weight: 3,
                dashArray: '6, 8',
                opacity: 0.7
            }).addTo(layer);
        }

        if (origin && typeof L?.marker === 'function') {
            points.push([origin.lat, origin.lon]);
            createDraggableDirectionsPin(origin.lat, origin.lon, 'origin', origin.label).addTo(layer);
        }

        if (destination && typeof L?.marker === 'function') {
            points.push([destination.lat, destination.lon]);
            createDraggableDirectionsPin(destination.lat, destination.lon, 'destination', destination.label).addTo(layer);
        }

        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (fitBounds && mapInstance && points.length >= 2 && typeof L?.latLngBounds === 'function') {
            try {
                mapInstance.fitBounds(L.latLngBounds(points), getMapFitPadding());
            } catch {}
        }
    }

    async function reverseGeocodePoint(lat, lon, field) {
        if (typeof fetch !== 'function' || typeof AbortController !== 'function') return;
        directionsState.reverseAbort[field]?.abort();
        const controller = new AbortController();
        directionsState.reverseAbort[field] = controller;
        const timer = setTimeout(() => controller.abort(), 3500);
        try {
            const url = `https://photon.komoot.io/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`;
            const resp = await fetch(url, { signal: controller.signal });
            if (!resp?.ok) return;
            const data = await resp.json();
            const props = data?.features?.[0]?.properties;
            if (!props) return;
            const streetAddress = [props.street, props.housenumber].filter(Boolean).join(' ');
            const niceLabel = streetAddress || props.name || '';
            if (!niceLabel) return;
            const target = field === 'origin' ? directionsState.origin : directionsState.destination;
            if (!target) return;
            if (Math.abs(target.lat - lat) > 0.0002 || Math.abs(target.lon - lon) > 0.0002) return;
            target.label = niceLabel;
            if (field === 'origin') {
                try {
                    const stored = { lat, lon, label: niceLabel, timestamp: Date.now() };
                    if (globalThis.cache) globalThis.cache.userLocation = stored;
                    if (typeof persistUserLocation === 'function') persistUserLocation(stored);
                } catch {}
            }
            renderDirectionsInputs();
            renderDirectionsTripSummary();
        } catch {
            // fallback silencioso a la etiqueta actual
        } finally {
            clearTimeout(timer);
            if (directionsState.reverseAbort[field] === controller) {
                directionsState.reverseAbort[field] = null;
            }
        }
    }

    function applyMapPickedPoint(field, lat, lon, { fromDrag = false } = {}) {
        const defaultLabel = field === 'origin'
            ? `Salida marcada (${lat.toFixed(4)}, ${lon.toFixed(4)})`
            : `Destino marcado (${lat.toFixed(4)}, ${lon.toFixed(4)})`;

        if (field === 'origin') {
            cancelOriginGpsLocate();
            directionsState.originManualEdited = true;
            directionsState.origin = { lat, lon, label: defaultLabel, isUserLocation: false };
            setFieldStatus(
                'origin',
                fromDrag
                    ? 'Pin A ajustado · Elegí cuántas cuadras caminás y tocá Siguiente.'
                    : 'Salida marcada en el mapa · Podés arrastrar el pin A o tocar Siguiente.',
                'success'
            );
            // Guardar como ubicación conocida para conveniencia
            try {
                if (globalThis.cache) {
                    globalThis.cache.userLocation = { lat, lon, timestamp: Date.now() };
                }
                if (typeof persistUserLocation === 'function') {
                    persistUserLocation({ lat, lon, timestamp: Date.now() });
                }
            } catch {}
        } else {
            directionsState.destination = { lat, lon, label: defaultLabel };
            setFieldStatus(
                'destination',
                fromDrag
                    ? 'Pin B ajustado · Tocá Ver 3 opciones para comparar rutas.'
                    : 'Destino marcado en el mapa · Podés arrastrar el pin B o tocar Ver 3 opciones.',
                'success'
            );
        }

        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        syncDirectionsStepperUI();
        reverseGeocodePoint(lat, lon, field);
    }

    function attachInteractiveMapPick(field) {
        stopDirectionsMapPick();
        if (!directionsState.isOpen) return;
        if (field !== 'origin' && field !== 'destination') return;

        directionsState.mapPickField = field;
        document.body?.classList?.add('is-picking-directions');
        updateDirectionsMapBanner();

        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (!mapInstance || typeof mapInstance.on !== 'function') return;

        directionsState.mapPickHandler = (e) => {
            if (!directionsState.isOpen) return;
            if (directionsState.step !== field) return;
            if (!e?.latlng) return;
            applyMapPickedPoint(field, e.latlng.lat, e.latlng.lng);
        };

        mapInstance.on('click', directionsState.mapPickHandler);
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

    // ─── Selección de punto en el mapa ───────────────────────────────────────────

    function startDirectionsMapPick(field = 'destination') {
        if (directionsState.step !== field && (field === 'origin' || (field === 'destination' && directionsState.origin))) {
            directionsState.step = field;
        }
        attachInteractiveMapPick(field);
        syncDirectionsStepperUI();

        // En mobile, contraer la hoja para dejar ver el mapa al elegir el punto.
        if (isMobileSheetViewport() && typeof setSheetState === 'function') {
            setSheetState('peek', { silent: true });
            updateDirectionsMapBanner();
        }
    }

    function stopDirectionsMapPick() {
        if (directionsState.mapPickHandler && typeof map !== 'undefined' && map && typeof map.off === 'function') {
            map.off('click', directionsState.mapPickHandler);
        }
        directionsState.mapPickHandler = null;
        directionsState.mapPickField = null;
        document.body?.classList?.remove('is-picking-directions');
    }

    // ─── Búsqueda de direcciones y estaciones (USIG AMBA + Photon OSM) ─────────

    const USIG_NORMALIZAR_URL = 'https://servicios.usig.buenosaires.gob.ar/normalizar/';
    const CABA_BARRIOS_PATTERN = /\s+(caba|capital federal|capital|ciudad autonoma de buenos aires|palermo|belgrano|colegiales|caballito|recoleta|almagro|flores|floresta|boedo|chacarita|villa crespo|villa urquiza|villa devoto|villa del parque|villa pueyrredon|villa ortuzar|nunez|nuñez|saavedra|coghlan|retiro|san telmo|monserrat|san nicolas|balvanera|once|constitucion|barracas|la boca|parque patricios|parque chacabuco|parque avellaneda|mataderos|liniers|versalles|monte castro|velez sarsfield|villa luro|paternal|agronomia|puerto madero|san cristobal|pompeya|nueva pompeya|soldati|villa lugano|villa riachuelo|villa santa rita|villa general mitre|villa real)\s*$/i;
    const SPANISH_LOWER_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y', 'e', 'en', 'al', 'a', 'san', 'santa']);
    const USIG_ABBREV_MAP = {
        'AV.': 'Av.',
        'AV': 'Av.',
        'PJE.': 'Pje.',
        'DIAG.': 'Diag.',
        'BV.': 'Bv.',
        'AU.': 'Au.',
        'CAP.': 'Cap.',
        'GRAL.': 'Gral.',
        'CNEL.': 'Cnel.',
        'MCAL.': 'Mcal.',
        'PTE.': 'Pte.',
        'DR.': 'Dr.',
        'DRA.': 'Dra.',
        'ING.': 'Ing.',
        'TTE.': 'Tte.',
        'ALMTE.': 'Almte.',
        'BG.': 'Brig.',
        'GDOR.': 'Gdor.',
        'PROF.': 'Prof.',
        'STA.': 'Sta.',
        'STO.': 'Sto.'
    };

    function titleCaseSpanishWord(word, index) {
        if (!word) return '';
        const upper = word.toUpperCase();
        if (USIG_ABBREV_MAP[upper]) return USIG_ABBREV_MAP[upper];
        if (/^[IVXLCDM]+\.?$/i.test(word) && word.length <= 4 && index > 0) return upper;
        const lower = word.toLowerCase();
        if (index > 0 && SPANISH_LOWER_WORDS.has(lower)) return lower;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
    }

    // Formatea nombres del nomenclador USIG CABA ("FREIRE, RAMON, CAP. GRAL." -> "Cap. Gral. Ramon Freire",
    // "CORRIENTES AV." -> "Av. Corrientes") manteniendo intactos los nombres ya capitalizados del GBA.
    function formatUsigStreetName(rawName) {
        const raw = String(rawName || '').trim().replace(/\s+/g, ' ');
        if (!raw) return '';
        const hasLowercase = /[a-záéíóúñü]/.test(raw);
        if (hasLowercase) return raw;

        let working = raw;
        let prefix = '';
        const suffixMatch = working.match(/\s+(AV\.|PJE\.|DIAG\.|BV\.|AU\.)$/);
        if (suffixMatch) {
            prefix = USIG_ABBREV_MAP[suffixMatch[1]] || suffixMatch[1];
            working = working.slice(0, suffixMatch.index).trim();
        }

        if (working.includes(',')) {
            const commaParts = working.split(',').map(p => p.trim()).filter(Boolean);
            working = commaParts.reverse().join(' ');
        }

        const formattedWords = working
            .split(/\s+/)
            .map((word, idx) => titleCaseSpanishWord(word, prefix ? idx + 1 : idx))
            .join(' ');

        return [prefix, formattedWords].filter(Boolean).join(' ').trim();
    }

    function prepareUsigQuery(rawQuery) {
        const trimmed = String(rawQuery || '').trim().replace(/\s+/g, ' ');
        if (!trimmed) return '';
        if (trimmed.includes(',')) return trimmed;
        // Si el usuario escribe "freire 535 caba" o "freire 535 colegiales", USIG espera coma antes del partido.
        const barrioMatch = trimmed.match(CABA_BARRIOS_PATTERN);
        if (barrioMatch && /\d/.test(trimmed.slice(0, barrioMatch.index))) {
            const base = trimmed.slice(0, barrioMatch.index).trim();
            if (base.length >= 3) return `${base}, caba`;
        }
        return trimmed;
    }

    function isInsideAmbaCoords(lat, lon) {
        return Number.isFinite(lat) && Number.isFinite(lon)
            && lat >= -35.2 && lat <= -34.0 && lon >= -59.3 && lon <= -57.8;
    }

    function buildUsigSubtitle(item) {
        const localidad = String(item?.nombre_localidad || '').trim();
        const partido = String(item?.nombre_partido || '').trim();
        if (item?.cod_partido === 'caba' || partido.toUpperCase() === 'CABA') return 'CABA';
        if (localidad && partido && localidad.toLowerCase() !== partido.toLowerCase()) {
            return `${localidad}, ${partido}`;
        }
        return partido || localidad || 'AMBA';
    }

    async function searchUsigLocations(query, signal, requestedHouseNumber) {
        if (typeof fetch !== 'function') return { matches: [], streetPrompts: [], error: false };
        const usigQuery = prepareUsigQuery(query);
        if (!usigQuery) return { matches: [], streetPrompts: [], error: false };

        try {
            const url = `${USIG_NORMALIZAR_URL}?direccion=${encodeURIComponent(usigQuery)}&geocodificar=true&maxOptions=10`;
            const resp = await fetch(url, { signal });
            if (!resp?.ok) return { matches: [], streetPrompts: [], error: true };
            const data = await resp.json();
            const items = Array.isArray(data?.direccionesNormalizadas) ? data.direccionesNormalizadas : [];
            if (items.length === 0) return { matches: [], streetPrompts: [], error: false };

            const matches = [];
            const streetPrompts = [];
            const seenKeys = new Set();

            for (const item of items) {
                const tipo = String(item?.tipo || '');
                const street = formatUsigStreetName(item?.nombre_calle || '');
                const cross = formatUsigStreetName(item?.nombre_calle_cruce || '');
                const altura = item?.altura !== null && item?.altura !== undefined && String(item.altura).trim() !== ''
                    ? String(item.altura).trim()
                    : '';
                const subtitle = buildUsigSubtitle(item);
                const isCaba = item?.cod_partido === 'caba' || subtitle === 'CABA';

                const lat = Number(item?.coordenadas?.y);
                const lon = Number(item?.coordenadas?.x);

                if (isInsideAmbaCoords(lat, lon)) {
                    let title = '';
                    if (tipo === 'calle_y_calle' && street && cross) {
                        title = `${street} y ${cross}`;
                    } else if (street && altura) {
                        title = `${street} ${altura}`;
                    } else {
                        title = street || String(item?.direccion || '').trim();
                    }
                    if (!title) continue;
                    const dedupKey = `${title.toLowerCase()}|${subtitle.toLowerCase()}`;
                    if (seenKeys.has(dedupKey)) continue;
                    seenKeys.add(dedupKey);

                    const hasRequestedHouseNumber = !!requestedHouseNumber && altura.toLowerCase() === requestedHouseNumber;
                    matches.push({
                        type: 'address',
                        source: 'usig',
                        title,
                        subtitle,
                        lat,
                        lon,
                        icon: '📍',
                        hasRequestedHouseNumber,
                        isCaba
                    });
                } else if (tipo === 'calle' && street && !requestedHouseNumber) {
                    const dedupKey = `street|${street.toLowerCase()}|${subtitle.toLowerCase()}`;
                    if (seenKeys.has(dedupKey)) continue;
                    seenKeys.add(dedupKey);
                    streetPrompts.push({
                        type: 'street_prompt',
                        source: 'usig',
                        title: street,
                        subtitle: `${subtitle} · Agregá altura (ej. 535) o esquina`,
                        fillText: `${street} `,
                        icon: '🛣️',
                        isCaba
                    });
                }
            }

            matches.sort((a, b) =>
                Number(b.hasRequestedHouseNumber) - Number(a.hasRequestedHouseNumber)
                || Number(b.isCaba) - Number(a.isCaba)
            );
            streetPrompts.sort((a, b) => Number(b.isCaba) - Number(a.isCaba));

            return { matches, streetPrompts, error: false };
        } catch (error) {
            if (error?.name === 'AbortError') return { matches: [], streetPrompts: [], error: false };
            return { matches: [], streetPrompts: [], error: true };
        }
    }

    async function searchPhotonLocations(query, signal, requestedHouseNumber) {
        if (typeof fetch !== 'function') return { matches: [], error: false };
        try {
            const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=-34.6037&lon=-58.3816&limit=10&lang=default`;
            const resp = await fetch(photonUrl, { signal });
            if (!resp?.ok) return { matches: [], error: true };

            const data = await resp.json();
            const features = Array.isArray(data?.features) ? data.features : [];
            const matches = [];
            for (const feat of features) {
                const props = feat.properties || {};
                const coords = feat.geometry?.coordinates;
                if (!coords || coords.length < 2) continue;

                const lon = Number(coords[0]);
                const lat = Number(coords[1]);
                if (!isInsideAmbaCoords(lat, lon)) continue;

                const streetAddress = [props.street, props.housenumber].filter(Boolean).join(' ');
                const featureName = String(props.name || '');
                const isIntersection = /\s(?:y|&|\/|con)\s/i.test(query) &&
                    /\s(?:y|&|\/|con)\s/i.test(featureName);
                const title = (isIntersection && featureName) || streetAddress || featureName || props.city || '';
                const hasRequestedHouseNumber = !!requestedHouseNumber &&
                    String(props.housenumber || '').toLowerCase() === requestedHouseNumber;

                const parts = [];
                if (isIntersection && streetAddress) parts.push(streetAddress);
                else if (streetAddress && featureName && featureName !== props.street) parts.push(featureName);
                if (props.city || props.district || props.county) parts.push(props.city || props.district || props.county);
                if (props.state) parts.push(props.state);
                const subtitle = parts.join(', ') || 'Buenos Aires';

                if (title) {
                    matches.push({
                        type: 'address',
                        source: 'photon',
                        title,
                        subtitle,
                        lat,
                        lon,
                        icon: '📍',
                        hasRequestedHouseNumber
                    });
                }
            }

            matches.sort((a, b) => Number(b.hasRequestedHouseNumber) - Number(a.hasRequestedHouseNumber));
            return { matches, error: false };
        } catch (error) {
            if (error?.name !== 'AbortError') {
                console.warn('No se pudieron cargar sugerencias de OpenStreetMap:', error);
                return { matches: [], error: true };
            }
            return { matches: [], error: false };
        }
    }

    function mergeGeocoderMatches(usigMatches, photonMatches) {
        const merged = [];
        const normVal = value => (typeof normalizeText === 'function' ? normalizeText(value) : String(value || '').toLowerCase().trim());

        const isDuplicate = (candidate) => merged.some(existing => {
            const sameTitle = normVal(existing.title) === normVal(candidate.title);
            const sameSub = normVal(existing.subtitle) === normVal(candidate.subtitle);
            if (sameTitle && sameSub) return true;
            // Deduplicar entre USIG y Photon si apuntan al mismo punto exacto (ej. "Cap. Gral. Ramon Freire 535" y "Capitán General Ramón Freire 535")
            if (existing.source !== candidate.source
                && Number.isFinite(existing.lat) && Number.isFinite(candidate.lat)
                && typeof haversineMeters === 'function'
                && haversineMeters(existing.lat, existing.lon, candidate.lat, candidate.lon) <= 120) {
                return true;
            }
            return false;
        });

        for (const item of usigMatches) {
            if (!isDuplicate(item)) merged.push(item);
        }
        for (const item of photonMatches) {
            if (!isDuplicate(item)) merged.push(item);
        }
        return merged.map(({ hasRequestedHouseNumber, isCaba, source, ...clean }) => clean);
    }

    function handleDirectionsInput(field, query, { immediate = false } = {}) {
        directionsState.activeField = field;
        if (field === 'origin') {
            cancelOriginGpsLocate();
            directionsState.originManualEdited = true;
        }
        if (directionsState.searchDebounceTimer) {
            clearTimeout(directionsState.searchDebounceTimer);
            directionsState.searchDebounceTimer = null;
        }
        directionsState.searchAbortController?.abort();
        directionsState.searchAbortController = null;
        const requestId = ++directionsState.searchRequestId;

        const trimmed = (query || '').trim();
        if (trimmed.length < 2) {
            hideSuggestions();
            return;
        }

        const runSearch = async () => {
            const result = await searchLocations(trimmed);
            if (requestId !== directionsState.searchRequestId || field !== directionsState.activeField) return;
            directionsState.searchDebounceTimer = null;
            directionsState.searchAbortController = null;
            renderDirectionsSuggestions(result.suggestions, field, trimmed, result.error);
        };

        if (immediate) {
            runSearch();
            return;
        }

        directionsState.searchDebounceTimer = setTimeout(runSearch, 280);
    }

    async function searchLocations(query) {
        const norm = typeof normalizeText === 'function' ? normalizeText(query) : query.toLowerCase().trim();
        const stationSuggestions = [];

        // 1. Buscar en estaciones de Subte locales
        const subteStations = globalThis.cache?.subteStatic?.stations || {};
        const subteLines = globalThis.cache?.subteStatic?.lines || {};
        for (const [stopId, station] of Object.entries(subteStations)) {
            const sNameNorm = typeof normalizeText === 'function' ? normalizeText(station.name) : station.name?.toLowerCase();
            if (sNameNorm && sNameNorm.includes(norm)) {
                let lineShort = '';
                for (const [lId, line] of Object.entries(subteLines)) {
                    const stList = line.stations || line.stationIds || [];
                    if (stList.includes(stopId)) {
                        lineShort = line.short || lId.replace('Linea', '');
                        break;
                    }
                }
                stationSuggestions.push({
                    type: 'subte',
                    title: `Estación ${station.name}`,
                    subtitle: lineShort ? `Subte Línea ${lineShort}` : 'Subte',
                    lat: station.lat,
                    lon: station.lon,
                    icon: '🚇'
                });
                if (stationSuggestions.length >= 3) break;
            }
        }

        // 2. Buscar en estaciones de Tren locales
        const trainStations = globalThis.cache?.trainStatic?.stations || {};
        const trainLines = globalThis.cache?.trainStatic?.lines || {};
        for (const [sId, tStation] of Object.entries(trainStations)) {
            const tNameNorm = typeof normalizeText === 'function' ? normalizeText(tStation.name) : tStation.name?.toLowerCase();
            if (tNameNorm && tNameNorm.includes(norm)) {
                let trainName = 'Tren';
                for (const line of Object.values(trainLines)) {
                    const sList = line.stations || line.stationIds || [];
                    if (sList.includes(sId)) {
                        trainName = line.name || line.short || 'Tren';
                        break;
                    }
                }
                stationSuggestions.push({
                    type: 'train',
                    title: `Estación ${tStation.name}`,
                    subtitle: trainName,
                    lat: tStation.lat,
                    lon: tStation.lon,
                    icon: '🚆'
                });
                if (stationSuggestions.length >= 5) break;
            }
        }

        // 3. Geocodificación híbrida en paralelo:
        //    - USIG GCBA/AMBA (nomenclador oficial: todas las calles, alturas exactas interpoladas y esquinas)
        //    - Photon OpenStreetMap (POIs, plazas, edificios, hospitales y respaldo de direcciones)
        if (directionsState.searchAbortController) {
            directionsState.searchAbortController.abort();
        }
        directionsState.searchAbortController = new AbortController();
        const signal = directionsState.searchAbortController.signal;
        const requestedHouseNumber = query.match(/(?:^|\s)(\d+[a-z]?)(?:\s*,|\s*$)/i)?.[1]?.toLowerCase() || '';

        const withTimeout = (promise, ms, fallbackValue) => {
            if (typeof setTimeout !== 'function') return promise;
            let timerId = null;
            return Promise.race([
                promise.finally(() => { if (timerId !== null) clearTimeout(timerId); }),
                new Promise(resolve => {
                    timerId = setTimeout(() => resolve(fallbackValue), ms);
                })
            ]);
        };

        const usigPromise = withTimeout(
            searchUsigLocations(query, signal, requestedHouseNumber),
            4000,
            { matches: [], streetPrompts: [], error: true }
        );
        const photonPromise = withTimeout(
            searchPhotonLocations(query, signal, requestedHouseNumber),
            3000,
            { matches: [], error: true }
        );

        const usigRes = await usigPromise;
        // Si USIG (oficial AMBA, ~60 ms) ya devolvió calles o alturas exactas,
        // esperamos solo una ventana corta a Photon para no trabar el autocomplete si OSM está lento.
        const usigHasResults = usigRes.matches.length > 0 || usigRes.streetPrompts.length > 0;
        const photonRes = usigHasResults
            ? await withTimeout(photonPromise, 250, { matches: [], error: false })
            : await photonPromise;

        const addressSuggestions = mergeGeocoderMatches(usigRes.matches, photonRes.matches).slice(0, 8);
        const streetPrompts = (!requestedHouseNumber && usigRes.streetPrompts.length > 0)
            ? usigRes.streetPrompts.slice(0, 3).map(({ isCaba, source, ...clean }) => clean)
            : [];
        const lookupError = usigRes.error && photonRes.error;

        const combined = requestedHouseNumber
            ? [...addressSuggestions, ...stationSuggestions]
            : [...streetPrompts, ...addressSuggestions, ...stationSuggestions];

        return {
            suggestions: combined.slice(0, 10),
            error: lookupError
        };
    }

    function renderDirectionsSuggestions(suggestions, field, query, lookupError) {
        const container = document.getElementById('directions-suggestions');
        if (!container) return;

        directionsState.lastSuggestions = Array.isArray(suggestions) ? suggestions : [];

        // Ubicar el desplegable justo debajo del campo activo (paso 1 o paso 2).
        const anchorId = field === 'origin' ? 'directions-origin-anchor' : 'directions-dest-anchor';
        const anchor = document.getElementById(anchorId);
        if (anchor && typeof anchor.appendChild === 'function' && container.parentElement !== anchor) {
            anchor.appendChild(container);
        }

        if (!suggestions || suggestions.length === 0) {
            const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
            const message = lookupError
                ? 'No se pudo consultar OpenStreetMap. Revisá tu conexión e intentá de nuevo.'
                : `No encontramos “${safeHtml(query)}” en el AMBA. Probá con una esquina o elegí el punto en el mapa.`;
            container.innerHTML = `<p class="directions-suggestions-empty" role="status">${message}</p>`;
            container.hidden = false;
            return;
        }

        const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');

        const suggestionHtml = suggestions.map((item, index) => `
            <button type="button" class="directions-suggestion-item ${item.type === 'street_prompt' ? 'is-street-prompt' : ''}" data-index="${index}">
                <span class="suggestion-icon" aria-hidden="true">${safeHtml(item.icon || '📍')}</span>
                <span class="suggestion-text">
                    <span class="suggestion-title">${safeHtml(item.title)}</span>
                    <span class="suggestion-subtitle">${safeHtml(item.subtitle || '')}</span>
                </span>
            </button>
        `).join('');
        const lookupNotice = lookupError
            ? '<p class="directions-suggestions-empty" role="status">No se pudieron buscar direcciones en OpenStreetMap.</p>'
            : '';
        container.innerHTML = suggestionHtml + lookupNotice;

        container.hidden = false;

        container.querySelectorAll('.directions-suggestion-item').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.index);
                const chosen = suggestions[idx];
                if (chosen) selectSuggestion(field, chosen);
            });
        });
    }

    function selectSuggestion(field, item) {
        // Si el usuario tocó una calle sin altura todavía, completamos el nombre para que escriba el número o esquina.
        if (item?.type === 'street_prompt') {
            const input = document.getElementById(field === 'origin' ? 'directions-origin' : 'directions-dest');
            if (input) {
                input.value = item.fillText || `${item.title} `;
                input.focus?.();
                try {
                    const end = input.value.length;
                    input.setSelectionRange?.(end, end);
                } catch {}
            }
            hideSuggestions();
            setFieldStatus(field, `Escribí la altura (ej. ${item.title} 535) o la calle de cruce.`, 'info');
            return;
        }

        hideSuggestions();
        const payload = {
            lat: item.lat,
            lon: item.lon,
            label: item.title
        };

        if (field === 'origin') {
            cancelOriginGpsLocate();
            directionsState.originManualEdited = true;
            directionsState.origin = payload;
            try {
                const stored = { lat: item.lat, lon: item.lon, label: item.title, timestamp: Date.now() };
                if (globalThis.cache) globalThis.cache.userLocation = stored;
                if (typeof persistUserLocation === 'function') persistUserLocation(stored);
            } catch {}
            setFieldStatus('origin', `Salida elegida: ${item.title} · Ajustá cuántas cuadras caminás y seguí.`, 'success');
            renderDirectionsInputs();
            drawDirectionsPreviewMarkers();
            centerMapOnDirectionsPoint(item.lat, item.lon, 15);
            syncDirectionsStepperUI();
        } else {
            directionsState.destination = payload;
            setFieldStatus('destination', `Destino elegido: ${item.title}.`, 'success');
            renderDirectionsInputs();
            if (directionsState.origin && directionsState.destination) {
                calculateDirectionsRoutes();
            } else {
                drawDirectionsPreviewMarkers();
                syncDirectionsStepperUI();
            }
        }
    }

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

    function getRouteBusLinesKey(route) {
        const busLegs = (route?.legs || []).filter(l => l.mode === 'bus');
        if (busLegs.length === 0) return route?.title || route?.id || 'bus';
        return busLegs.map(l => {
            const name = l.lineName || '';
            const digits = name.replace(/[^0-9]/g, '');
            return digits || name.toLowerCase().replace(/línea\s*/, '').trim();
        }).join('+');
    }

    function getBusFinalWalkMaxMeters() {
        return getMaxWalkPathMeters();
    }

    function getBusLegColor(leg) {
        const lineName = (leg?.lineName || '').replace(/^Línea\s*/i, '').trim();
        return typeof getColor === 'function'
            ? getColor('bus', lineName || leg?.lineName)
            : (leg?.color || '#4f46e5');
    }

    function colorBusLegs(route) {
        let summaryBusIndex = 0;
        const busLegColors = [];
        const legs = (route.legs || []).map(leg => {
            if (leg.mode !== 'bus') return leg;
            const color = getBusLegColor(leg);
            busLegColors.push(color);
            return { ...leg, color };
        });
        const summaryPills = (route.summaryPills || []).map(pill => {
            if (pill.icon !== '🚌') return pill;
            const color = busLegColors[summaryBusIndex];
            summaryBusIndex += 1;
            return color ? { ...pill, color } : pill;
        });
        return { ...route, legs, summaryPills };
    }

    function getBusLegEndpoint(leg) {
        const stops = Array.isArray(leg?.stops) ? leg.stops : [];
        const alightStop = [...stops].reverse().find(stop => stop.role === 'alight');
        if (Number.isFinite(Number(alightStop?.lat)) && Number.isFinite(Number(alightStop?.lon))) {
            return [Number(alightStop.lat), Number(alightStop.lon)];
        }
        const lastCoordinate = Array.isArray(leg?.coords) ? leg.coords[leg.coords.length - 1] : null;
        if (Array.isArray(lastCoordinate) && Number.isFinite(Number(lastCoordinate[0])) &&
            Number.isFinite(Number(lastCoordinate[1]))) {
            return [Number(lastCoordinate[0]), Number(lastCoordinate[1])];
        }
        return null;
    }

    function getBusEgressWalkDistance(leg, destination) {
        const endpoint = getBusLegEndpoint(leg);
        if (!endpoint) return Infinity;
        return Math.round(haversineMeters(destination.lat, destination.lon, endpoint[0], endpoint[1]) * 1.25);
    }

    function getNearbySingleBusRoute(route, destination) {
        const busLegs = (route.legs || []).filter(leg => leg.mode === 'bus');
        if (busLegs.length === 0) return null;

        const firstBusIndex = route.legs.findIndex(leg => leg.mode === 'bus');
        const firstBusLeg = route.legs[firstBusIndex];
        const egressDistance = getBusEgressWalkDistance(firstBusLeg, destination);
        const prefixLegs = route.legs.slice(0, firstBusIndex).filter(leg => leg.mode === 'walk');
        const prefixWalkDistance = prefixLegs.reduce((sum, leg) => sum + (Number(leg.distanceMeters) || 0), 0);
        if (prefixWalkDistance + egressDistance > getBusFinalWalkMaxMeters()) return null;
        if (busLegs.length === 1) return route;

        const endpoint = getBusLegEndpoint(firstBusLeg);
        if (!endpoint) return null;
        const endName = firstBusLeg.toName ||
            [...(firstBusLeg.stops || [])].reverse().find(stop => stop.role === 'alight')?.name ||
            'Parada de bajada';
        const walkDuration = egressDistance > 0 ? Math.max(1, Math.round(egressDistance / 80)) : 0;
        const finalWalk = egressDistance >= 30 ? {
            mode: 'walk',
            distanceMeters: egressDistance,
            durationMin: walkDuration,
            fromName: endName,
            toName: destination.label || 'Destino',
            coords: [endpoint, [destination.lat, destination.lon]]
        } : null;
        const legs = [
            ...prefixLegs,
            { ...firstBusLeg, toName: endName },
            ...(finalWalk ? [finalWalk] : [])
        ];
        const lineName = firstBusLeg.lineName || 'Colectivo';
        const busColor = firstBusLeg.color || getBusLegColor(firstBusLeg);
        const busStepIndex = (route.steps || []).findIndex(step => step.icon === '🚌');
        const steps = busStepIndex >= 0
            ? route.steps.slice(0, busStepIndex + 1).filter(step => step.icon !== '🔁')
            : [{ icon: '🚌', text: `Tomar ${lineName} hasta ${endName}` }];
        if (finalWalk) {
            steps.push({
                icon: '🚶',
                text: `Bajar en ${endName} y caminar ${formatDistanceText(egressDistance)} hasta destino (~${walkDuration} min)`
            });
        }

        const summaryPills = prefixLegs.map(leg => ({
            icon: '🚶',
            text: `${leg.durationMin || 1}m`,
            color: '#64748b'
        }));
        summaryPills.push({ icon: '🚌', text: lineName, color: busColor });
        if (finalWalk) summaryPills.push({ icon: '🚶', text: `${walkDuration}m`, color: '#64748b' });

        return {
            ...route,
            id: `${route.id || 'bus'}-walk-final`,
            title: lineName,
            durationMin: prefixLegs.reduce((total, leg) => total + (Number(leg.durationMin) || 0), 0)
                + (Number(firstBusLeg.durationMin) || 0) + 5 + walkDuration,
            distanceMeters: legs.reduce((total, leg) => total + (Number(leg.distanceMeters) || 0), 0),
            summaryPills,
            legs,
            steps
        };
    }

    async function computeRoutes(origin, destination) {
        const distDirect = typeof haversineMeters === 'function'
            ? haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon)
            : 1000;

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
            const busRoutes = (await findBusRouteOptions(origin, destination))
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

        routes.sort(compareDirectionsRoutes);

        // Quedarse solo con las 3 mejores opciones
        const topRoutes = routes.slice(0, 3);

        // Asignar etiquetas destacadas
        if (topRoutes.length > 0) {
            const fastestRoute = topRoutes.reduce((fastest, route) =>
                route.durationMin < fastest.durationMin ? route : fastest);
            fastestRoute.tag = 'Más rápido';
            fastestRoute.tagClass = 'card-tag-fastest';
        }
        for (let i = 1; i < topRoutes.length; i++) {
            if (topRoutes[i].type !== 'walk' && getRouteTransferCount(topRoutes[i]) === 0) {
                topRoutes[i].tag = 'Directo';
                topRoutes[i].tagClass = 'card-tag-direct';
                break;
            }
        }

        return topRoutes;
    }

    // Penaliza caminar frente a viajar en transporte (~1.2 min equivalentes por cuadra caminada)
    // para priorizar rutas más cómodas cuando los tiempos totales son parecidos.
    function getRouteRankingScore(route) {
        const durationMin = Number(route?.durationMin) || 0;
        if (route?.type === 'walk') return durationMin;
        const walkMeters = getRouteTotalWalkMeters(route);
        return durationMin + (walkMeters / 100) * 1.2;
    }

    function compareDirectionsRoutes(a, b) {
        return getRouteTransferCount(a) - getRouteTransferCount(b)
            || getRouteRankingScore(a) - getRouteRankingScore(b)
            || getRouteTotalWalkMeters(a) - getRouteTotalWalkMeters(b)
            || (Number(a?.durationMin) || 0) - (Number(b?.durationMin) || 0);
    }

    function getRouteTransferCount(route) {
        if (route.type === 'walk') {
            return route.durationMin > 20 ? 1 : 0;
        }
        const transitLegCount = (route.legs || []).filter(leg => leg.mode !== 'walk').length;
        return Math.max(0, transitLegCount - 1);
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
                const dO = typeof haversineMeters === 'function' ? haversineMeters(origin.lat, origin.lon, st.lat, st.lon) : 9999;
                const dD = typeof haversineMeters === 'function' ? haversineMeters(destination.lat, destination.lon, st.lat, st.lon) : 9999;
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

    const bikeRouteNetworkCache = new WeakMap();
    const BIKE_ROUTE_SNAP_DISTANCE_M = 400;

    function getBikeRouteNetwork(source) {
        if (!source || typeof source !== 'object' || !Array.isArray(source.features)) return null;
        const cached = bikeRouteNetworkCache.get(source);
        if (cached) return cached;

        const coordinates = [];
        const adjacency = [];
        const edges = [];
        const nodeIds = new Map();
        const edgeIds = new Set();

        function getNodeId(coordinate) {
            const lon = Number(coordinate?.[0]);
            const lat = Number(coordinate?.[1]);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return -1;
            const key = `${Math.round(lon * 100000)}:${Math.round(lat * 100000)}`;
            if (nodeIds.has(key)) return nodeIds.get(key);
            const id = coordinates.length;
            nodeIds.set(key, id);
            coordinates.push([lat, lon]);
            adjacency.push([]);
            return id;
        }

        function addLine(line) {
            if (!Array.isArray(line)) return;
            let previousId = -1;
            for (const coordinate of line) {
                const currentId = getNodeId(coordinate);
                if (currentId < 0) {
                    previousId = -1;
                    continue;
                }
                if (previousId >= 0 && previousId !== currentId) {
                    const edgeKey = `${Math.min(previousId, currentId)}:${Math.max(previousId, currentId)}`;
                    if (!edgeIds.has(edgeKey)) {
                        const from = coordinates[previousId];
                        const to = coordinates[currentId];
                        const distance = haversineMeters(from[0], from[1], to[0], to[1]);
                        if (distance > 0) {
                            edgeIds.add(edgeKey);
                            edges.push({ from: previousId, to: currentId, distance });
                            adjacency[previousId].push({ to: currentId, distance });
                            adjacency[currentId].push({ to: previousId, distance });
                        }
                    }
                }
                previousId = currentId;
            }
        }

        source.features.forEach(feature => {
            const geometry = feature?.geometry;
            if (geometry?.type === 'LineString') {
                addLine(geometry.coordinates);
            } else if (geometry?.type === 'MultiLineString') {
                geometry.coordinates?.forEach(addLine);
            }
        });

        const network = { coordinates, adjacency, edges };
        bikeRouteNetworkCache.set(source, network);
        return network;
    }

    function findNearestBikeRoutePoint(network, point) {
        const latitudeScale = 110540;
        const longitudeScale = 111320 * Math.cos(point.lat * Math.PI / 180);
        let nearest = null;

        network.edges.forEach(edge => {
            const from = network.coordinates[edge.from];
            const to = network.coordinates[edge.to];
            const dx = (to[1] - from[1]) * longitudeScale;
            const dy = (to[0] - from[0]) * latitudeScale;
            const lengthSquared = dx * dx + dy * dy;
            if (lengthSquared === 0) return;

            const px = (point.lon - from[1]) * longitudeScale;
            const py = (point.lat - from[0]) * latitudeScale;
            const fraction = Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared));
            const lat = from[0] + (to[0] - from[0]) * fraction;
            const lon = from[1] + (to[1] - from[1]) * fraction;
            const distance = haversineMeters(point.lat, point.lon, lat, lon);
            if (distance <= BIKE_ROUTE_SNAP_DISTANCE_M && (!nearest || distance < nearest.distance)) {
                nearest = { edge, fraction, coordinate: [lat, lon], distance };
            }
        });

        return nearest;
    }

    function findBikeLanePath(network, startPoint, endPoint) {
        if (!network?.edges.length) return null;
        const start = findNearestBikeRoutePoint(network, startPoint);
        const end = findNearestBikeRoutePoint(network, endPoint);
        if (!start || !end) return null;

        const startId = network.coordinates.length;
        const endId = startId + 1;
        const adjacency = network.adjacency.slice();
        adjacency.push([], []);
        const addTemporaryEdge = (from, to, distance) => {
            adjacency[from].push({ to, distance });
            adjacency[to].push({ to: from, distance });
        };

        addTemporaryEdge(startId, start.edge.from, start.edge.distance * start.fraction);
        addTemporaryEdge(startId, start.edge.to, start.edge.distance * (1 - start.fraction));
        addTemporaryEdge(endId, end.edge.from, end.edge.distance * end.fraction);
        addTemporaryEdge(endId, end.edge.to, end.edge.distance * (1 - end.fraction));
        if (start.edge.from === end.edge.from && start.edge.to === end.edge.to ||
            start.edge.from === end.edge.to && start.edge.to === end.edge.from) {
            addTemporaryEdge(startId, endId, start.edge.distance * Math.abs(start.fraction - end.fraction));
        }

        const distances = new Float64Array(adjacency.length);
        distances.fill(Infinity);
        const previous = new Int32Array(adjacency.length);
        previous.fill(-1);
        const heap = [];
        const push = (item) => {
            heap.push(item);
            let index = heap.length - 1;
            while (index > 0) {
                const parent = Math.floor((index - 1) / 2);
                if (heap[parent].distance <= item.distance) break;
                heap[index] = heap[parent];
                index = parent;
            }
            heap[index] = item;
        };
        const pop = () => {
            const first = heap[0];
            const last = heap.pop();
            if (heap.length > 0) {
                let index = 0;
                while (true) {
                    const left = index * 2 + 1;
                    const right = left + 1;
                    if (left >= heap.length) break;
                    const child = right < heap.length && heap[right].distance < heap[left].distance ? right : left;
                    if (heap[child].distance >= last.distance) break;
                    heap[index] = heap[child];
                    index = child;
                }
                heap[index] = last;
            }
            return first;
        };

        distances[startId] = 0;
        push({ id: startId, distance: 0 });
        while (heap.length > 0) {
            const current = pop();
            if (current.distance !== distances[current.id]) continue;
            if (current.id === endId) break;
            adjacency[current.id].forEach(edge => {
                const distance = current.distance + edge.distance;
                if (distance < distances[edge.to]) {
                    distances[edge.to] = distance;
                    previous[edge.to] = current.id;
                    push({ id: edge.to, distance });
                }
            });
        }
        if (!Number.isFinite(distances[endId])) return null;

        const path = [];
        for (let id = endId; id >= 0; id = previous[id]) {
            path.push(id);
            if (id === startId) break;
        }
        if (path[path.length - 1] !== startId) return null;
        path.reverse();

        const pathCoordinates = path.map(id => id === startId
            ? start.coordinate
            : id === endId ? end.coordinate : network.coordinates[id]);
        const routeCoordinates = [[startPoint.lat, startPoint.lon], ...pathCoordinates, [endPoint.lat, endPoint.lon]];
        const compactCoordinates = routeCoordinates.filter((coordinate, index) => {
            if (index === 0) return true;
            const previousCoordinate = routeCoordinates[index - 1];
            return haversineMeters(
                coordinate[0], coordinate[1],
                previousCoordinate[0], previousCoordinate[1]
            ) >= 0.5;
        });
        let distanceMeters = 0;
        for (let index = 1; index < compactCoordinates.length; index += 1) {
            distanceMeters += haversineMeters(
                compactCoordinates[index - 1][0], compactCoordinates[index - 1][1],
                compactCoordinates[index][0], compactCoordinates[index][1]
            );
        }
        return { coords: compactCoordinates, distanceMeters };
    }

    function findBikeRoute(origin, destination, distDirect) {
        const bikes = Array.isArray(globalThis.cache?.bike) ? globalThis.cache.bike : [];
        if (bikes.length === 0) return null;

        // Estaciones dentro del máximo de cuadras elegido (alrededor del origen y del destino)
        const maxWalkRadius = getMaxWalkRadiusMeters();
        const nearOrigin = bikes
            .map(b => ({ ...b, d: haversineMeters(origin.lat, origin.lon, b.lat, b.lon) }))
            .filter(b => b.d <= maxWalkRadius)
            .sort((a, b) => a.d - b.d);

        const nearDest = bikes
            .map(b => ({ ...b, d: haversineMeters(destination.lat, destination.lon, b.lat, b.lon) }))
            .filter(b => b.d <= maxWalkRadius)
            .sort((a, b) => a.d - b.d);

        if (nearOrigin.length === 0 || nearDest.length === 0) return null;

        // Priorizar estación con bicis disponibles en origen; si ninguna tiene, tomar la más cercana
        const originWithBikes = nearOrigin.filter(b => Number(b.num_bikes_available || 0) > 0);
        const stO = originWithBikes.length > 0 ? originWithBikes[0] : nearOrigin[0];

        // Priorizar estación con anclajes disponibles en destino; si ninguna tiene, tomar la más cercana
        const destWithDocks = nearDest.filter(b => Number(b.num_docks_available || 0) > 0);
        const stD = destWithDocks.length > 0 ? destWithDocks[0] : nearDest[0];

        if (stO.station_id === stD.station_id) return null;
        if (stO.d + stD.d > maxWalkRadius) return null;

        const walk1Dist = Math.round(stO.d * 1.25);
        const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
        const walk2Dist = Math.round(stD.d * 1.25);
        const walk2Min = Math.max(1, Math.round(walk2Dist / 80));

        const network = getBikeRouteNetwork(globalThis.cache?.bikeRoutes);
        const bikePath = findBikeLanePath(network, stO, stD);
        if (!bikePath) return null;
        const bikeRouteCoords = bikePath.coords;
        const bikeDist = Math.round(bikePath.distanceMeters);
        const bikeMin = Math.max(2, Math.round(bikeDist / 230)); // ~14 km/h en bici

        const bikeStops = [
            { id: stO.station_id, name: stO.name, lat: stO.lat, lon: stO.lon, role: 'board' },
            { id: stD.station_id, name: stD.name, lat: stD.lat, lon: stD.lon, role: 'alight' }
        ];

        const totalDurationMin = walk1Min + 2 + bikeMin + walk2Min; // 2 min desbloqueo

        return {
            id: 'ecobici',
            type: 'bike',
            title: 'Ecobici',
            durationMin: totalDurationMin,
            distanceMeters: walk1Dist + bikeDist + walk2Dist,
            summaryPills: [
                { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                { icon: '🚲', text: `Ecobici (${Math.round(bikeDist / 1000 * 10) / 10} km)`, color: '#10b981' },
                { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
            ],
            legs: [
                {
                    mode: 'walk',
                    distanceMeters: walk1Dist,
                    durationMin: walk1Min,
                    fromName: origin.label || 'Origen',
                    toName: `Estación ${stO.name}`,
                    coords: [[origin.lat, origin.lon], [stO.lat, stO.lon]]
                },
                {
                    mode: 'bike',
                    color: '#10b981',
                    fromName: stO.name,
                    toName: stD.name,
                    durationMin: bikeMin,
                    distanceMeters: bikeDist,
                    coords: bikeRouteCoords,
                    stops: bikeStops
                },
                {
                    mode: 'walk',
                    distanceMeters: walk2Dist,
                    durationMin: walk2Min,
                    fromName: `Estación ${stD.name}`,
                    toName: destination.label || 'Destino',
                    coords: [[stD.lat, stD.lon], [destination.lat, destination.lon]]
                }
            ],
            steps: [
                { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} a Estación Ecobici ${stO.name}` },
                { icon: '🚲', text: `Pedalear ${formatDistanceText(bikeDist)} por ciclovías hasta Estación ${stD.name} (~${bikeMin} min)` },
                { icon: '🚶', text: `Anclar bici y caminar ${formatDistanceText(walk2Dist)} hasta destino` }
            ]
        };
    }

    // ─── Búsqueda de colectivos usando recorridos GTFS estáticos ────────────────
    // Usa loadStaticRouteFile y decodeStaticPolyline de markers-bus-overlay.js.
    // Fallback a estimación si los archivos estáticos no están disponibles.

    // Mínima fracción del recorrido (0-1) que debe haber entre el punto de subida y bajada.
    // Evita rutas donde origen y destino están en el mismo segmento extremo del recorrido.
    const BUS_MIN_COVERAGE = 0.05;
    // Máximo de líneas candidatas a evaluar (por performance)
    const BUS_MAX_CANDIDATES = 60;
    // Máximo de líneas en el resultado
    const BUS_MAX_RESULTS = 2;

    // Encuentra el índice del punto del shape más cercano a un punto geográfico,
    // dentro del radio dado. Devuelve -1 si ningún punto está en rango.
    function findNearestShapePoint(shape, lat, lon, radiusM) {
        let bestIdx = -1;
        let bestDist = radiusM;
        for (let i = 0; i < shape.length; i++) {
            const pt = shape[i];
            const d = haversineMeters(lat, lon, pt.lat, pt.lon);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        return { idx: bestIdx, dist: bestDist };
    }

    // Calcula la distancia acumulada en metros de un segmento del shape (de idxA a idxB inclusive).
    function shapeSegmentLengthM(shape, idxA, idxB) {
        let total = 0;
        const start = Math.min(idxA, idxB);
        const end = Math.max(idxA, idxB);
        for (let i = start; i < end; i++) {
            total += haversineMeters(shape[i].lat, shape[i].lon, shape[i + 1].lat, shape[i + 1].lon);
        }
        return total;
    }

    // Intenta encontrar líneas de colectivo con recorridos reales que conecten origen y destino.
    // Devuelve array de opciones (puede ser vacío si los estáticos no están disponibles).
    async function findBusRoutesFromStatic(origin, destination) {
        // Verificar que las funciones de markers-bus-overlay.js están disponibles
        if (typeof loadStaticRouteFile !== 'function' ||
            typeof decodeStaticPolyline !== 'function' ||
            typeof getStaticRouteFileBase !== 'function') {
            return [];
        }

        // Verificar que los recorridos estáticos están disponibles (HEAD a index.json)
        let available = false;
        try {
            available = await areStaticRoutesAvailable();
        } catch {
            return [];
        }
        if (!available) return [];

        // Leer el index para obtener la lista de líneas
        let indexData = null;
        try {
            const result = await fetchStaticRouteResource('index.json');
            if (result.ok && result.data && typeof result.data.lines === 'object') {
                indexData = result.data;
            }
        } catch {
            return [];
        }
        if (!indexData) return [];

        const lineNames = Object.keys(indexData.lines || {});
        // Limitar candidatos para no hacer demasiados fetch
        const candidates = lineNames.slice(0, BUS_MAX_CANDIDATES);

        // Archivos únicos a cargar (varias líneas pueden compartir archivo por número base)
        const fileBases = new Set(candidates.map(name => {
            const info = indexData.lines[name];
            return info && info.file ? info.file : getStaticRouteFileBase(name);
        }));

        const results = [];

        for (const base of fileBases) {
            if (results.length >= BUS_MAX_RESULTS) break;
            let file = null;
            try {
                file = await loadStaticRouteFile(base);
            } catch {
                continue;
            }
            if (!file || !file.variants) continue;

            // Evaluar cada variante del archivo
            for (const [variantId, variant] of Object.entries(file.variants)) {
                if (results.length >= BUS_MAX_RESULTS) break;
                const encoded = variant.shape;
                if (!encoded) continue;

                // Decodificar shape (cacheado en _decodedShape por adaptStaticRouteVariant)
                if (!variant._decodedShape) {
                    variant._decodedShape = decodeStaticPolyline(encoded);
                }
                const shape = variant._decodedShape;
                if (!shape || shape.length < 4) continue;

                // Buscar punto del shape más cercano al origen (dentro del máximo de cuadras elegido)
                const busStopRadius = getMaxWalkRadiusMeters();
                const nearO = findNearestShapePoint(shape, origin.lat, origin.lon, busStopRadius);
                if (nearO.idx === -1) continue;

                // Buscar punto del shape más cercano al destino
                const nearD = findNearestShapePoint(shape, destination.lat, destination.lon, busStopRadius);
                if (nearD.idx === -1) continue;
                if (nearO.dist + nearD.dist > busStopRadius) continue;

                // El colectivo debe recorrer el trayecto en la dirección correcta
                // (el índice de bajada debe ser mayor que el de subida)
                if (nearD.idx <= nearO.idx) continue;

                // Verificar que hay suficiente recorrido entre los dos puntos
                const coverage = (nearD.idx - nearO.idx) / (shape.length - 1);
                if (coverage < BUS_MIN_COVERAGE) continue;

                // Calcular distancias y tiempos
                const walk1Dist = Math.round(nearO.dist * 1.25);
                const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
                const walk2Dist = Math.round(nearD.dist * 1.25);
                const walk2Min = Math.max(1, Math.round(walk2Dist / 80));

                // Distancia real del recorrido en colectivo (siguiendo el shape)
                const busDist = Math.round(shapeSegmentLengthM(shape, nearO.idx, nearD.idx) * 1.05);
                const busMin = Math.max(3, Math.round(busDist / 220)); // ~13 km/h promedio en CABA

                const totalDurationMin = walk1Min + 5 + busMin + walk2Min; // 5 min espera promedio

                const lineShort = variant.short || base;
                const headsign = variant.headsign || '';

                // Coordenadas reales del tramo en colectivo (subconjunto del shape)
                const busCoords = shape.slice(nearO.idx, nearD.idx + 1).map(pt => [pt.lat, pt.lon]);

                // Punto de subida (parada más cercana al origen, o punto del shape)
                const boardPt = shape[nearO.idx];
                // Punto de bajada
                const alightPt = shape[nearD.idx];

                // Buscar paradas del variant cerca del punto de subida y bajada
                let boardStop = null;
                let alightStop = null;
                if (Array.isArray(variant.stops) && file.stops) {
                    // Encontrar parada más cercana al punto nearO.idx
                    let bestBoardDist = 300;
                    let bestAlightDist = 300;
                    for (const stopId of variant.stops) {
                        const stopData = file.stops[stopId];
                        if (!Array.isArray(stopData) || stopData.length < 3) continue;
                        const sLat = stopData[1];
                        const sLon = stopData[2];
                        const dBoard = haversineMeters(boardPt.lat, boardPt.lon, sLat, sLon);
                        const dAlight = haversineMeters(alightPt.lat, alightPt.lon, sLat, sLon);
                        if (dBoard < bestBoardDist) {
                            bestBoardDist = dBoard;
                            boardStop = { name: stopData[0], lat: sLat, lon: sLon };
                        }
                        if (dAlight < bestAlightDist) {
                            bestAlightDist = dAlight;
                            alightStop = { name: stopData[0], lat: sLat, lon: sLon };
                        }
                    }
                }

                const boardName = boardStop?.name || `Parada ${lineShort}`;
                const alightName = alightStop?.name || `Parada ${lineShort} (bajada)`;
                const boardLatLon = boardStop ? [boardStop.lat, boardStop.lon] : [boardPt.lat, boardPt.lon];
                const alightLatLon = alightStop ? [alightStop.lat, alightStop.lon] : [alightPt.lat, alightPt.lon];

                // Color de la línea (desde cache activo de colectivos si está disponible)
                let badgeColor = '#4f46e5';
                if (typeof getColor === 'function') badgeColor = getColor('bus', lineShort);

                // Evitar duplicados: si ya hay una variante de la misma línea base, saltear
                const lineBase = lineShort.replace(/[^0-9]/g, '') || lineShort;
                const alreadyAdded = results.some(r => (r._lineBase || '') === lineBase);
                if (alreadyAdded) continue;

                // Tramo previo del shape (hasta 6 km antes de la parada) para estimar colectivos acercándose
                const approachCoords = [];
                if (nearO.idx > 0) {
                    let approachAcc = 0;
                    let prevPt = { lat: boardLatLon[0], lon: boardLatLon[1] };
                    approachCoords.push(boardLatLon);
                    for (let i = nearO.idx; i >= 0; i -= 1) {
                        const sPt = shape[i];
                        const stepM = haversineMeters(sPt.lat, sPt.lon, prevPt.lat, prevPt.lon);
                        if (stepM < 1) continue;
                        approachCoords.push([sPt.lat, sPt.lon]);
                        approachAcc += stepM;
                        prevPt = sPt;
                        if (approachAcc >= 6000) break;
                    }
                    approachCoords.reverse();
                }

                const route = {
                    id: `bus-${variantId}`,
                    type: 'bus',
                    title: `Línea ${lineShort}`,
                    _lineBase: lineBase,
                    durationMin: totalDurationMin,
                    distanceMeters: walk1Dist + busDist + walk2Dist,
                    summaryPills: [
                        { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
                        { icon: '🚌', text: `Línea ${lineShort}${headsign ? ` → ${headsign}` : ''}`, color: badgeColor },
                        { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
                    ],
                    legs: [
                        {
                            mode: 'walk',
                            distanceMeters: walk1Dist,
                            durationMin: walk1Min,
                            fromName: origin.label || 'Origen',
                            toName: boardName,
                            coords: [[origin.lat, origin.lon], boardLatLon]
                        },
                        {
                            mode: 'bus',
                            lineName: `Línea ${lineShort}`,
                            color: badgeColor,
                            durationMin: busMin,
                            distanceMeters: busDist,
                            headsign,
                            ...(Number.isFinite(Number(variant.dir)) ? { directionId: Number(variant.dir) } : {}),
                            ...(approachCoords.length >= 2 ? { approachCoords } : {}),
                            fromName: boardName,
                            toName: alightName,
                            coords: busCoords,
                            stops: [
                                boardStop ? { name: boardStop.name, lat: boardStop.lat, lon: boardStop.lon, role: 'board' } : null,
                                alightStop ? { name: alightStop.name, lat: alightStop.lat, lon: alightStop.lon, role: 'alight' } : null
                            ].filter(Boolean)
                        },
                        {
                            mode: 'walk',
                            distanceMeters: walk2Dist,
                            durationMin: walk2Min,
                            fromName: alightName,
                            toName: destination.label || 'Destino',
                            coords: [alightLatLon, [destination.lat, destination.lon]]
                        }
                    ],
                    steps: [
                        { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} hasta la parada de Línea ${lineShort} (~${walk1Min} min)` },
                        { icon: '🚌', text: `Tomar Línea ${lineShort}${headsign ? ` hacia ${headsign}` : ''} (~${busMin} min, ${formatDistanceText(busDist)})` },
                        { icon: '🚶', text: `Bajar en ${alightName} y caminar ${formatDistanceText(walk2Dist)} hasta destino (~${walk2Min} min)` }
                    ]
                };

                results.push(route);
            }
        }

        // Limpiar campo interno antes de devolver
        results.forEach(r => { delete r._lineBase; });
        return results;
    }

    async function findBusRouteOptions(origin, destination) {
        const useStaticFallback = async () => {
            try {
                return await findBusRoutesFromStatic(origin, destination);
            } catch (error) {
                console.warn('No se pudieron cargar recorridos estáticos de colectivos:', error);
                return [];
            }
        };
        if (typeof fetchAPI !== 'function') return useStaticFallback();

        const path = globalThis.APP_CONFIG?.PATHS?.busRoutePlan || '/planificar-colectivo';
        const endpoint = `${path}?origin_lat=${encodeURIComponent(origin.lat)}&origin_lon=${encodeURIComponent(origin.lon)}`
            + `&destination_lat=${encodeURIComponent(destination.lat)}&destination_lon=${encodeURIComponent(destination.lon)}`
            + `&max_walk=${getMaxWalkRadiusMeters()}`;
        const response = await fetchAPI(endpoint);
        if (!response?.success) return useStaticFallback();
        if (!Array.isArray(response.data?.routes)) {
            console.warn('El Worker respondió con un formato inválido al planificar colectivos.');
            return useStaticFallback();
        }

        const rawRoutes = response.data.routes
            .filter(route => route?.type === 'bus' && Number.isFinite(route.durationMin) &&
                Array.isArray(route.legs) && Array.isArray(route.steps) && Array.isArray(route.summaryPills))
            .map(route => {
                const normalized = { ...route, legs: route.legs.map(leg => ({ ...leg })) };
                const firstWalk = normalized.legs.find(leg => leg.mode === 'walk');
                const lastWalk = [...normalized.legs].reverse().find(leg => leg.mode === 'walk');
                if (firstWalk) firstWalk.fromName = origin.label || 'Origen';
                if (lastWalk) lastWalk.toName = destination.label || 'Destino';
                return normalized;
            });

        // Agrupar ramales del mismo conjunto de líneas: conservar el mejor por menos transbordos, menos caminata y duración
        const seenLineBases = new Map();
        for (const route of rawRoutes) {
            const key = getRouteBusLinesKey(route);
            const existing = seenLineBases.get(key);
            if (!existing || compareDirectionsRoutes(route, existing) < 0) {
                seenLineBases.set(key, route);
            }
        }
        return Array.from(seenLineBases.values());
    }

    function formatDistanceText(meters) {
        if (!Number.isFinite(meters) || meters <= 0) return '0 m';
        if (meters < 1000) return `${Math.round(meters)} m`;
        return `${(meters / 1000).toFixed(1)} km`;
    }

    // ─── Arribos en vivo y cálculo de "cuándo salir para llegar justo" ───────────

    const BUS_COMMERCIAL_SPEED_MS = 220 / 60; // ~13.2 km/h promedio AMBA (consistente con el planificador)
    const BUS_APPROACH_MAX_OFFSET_M = 250;
    const BUS_APPROACH_MAX_DISTANCE_M = 6000;
    const BUS_NEAR_FOCUS_DISTANCE_M = 2500;
    const BUS_NEAR_FOCUS_MAX_ETA_MIN = 10;
    const BUS_PASSED_TOLERANCE_M = 60;
    const DIRECTIONS_TIMING_TICK_MS = 15000;

    function normalizeDirectionStationKey(name) {
        if (typeof canonicalStationKey === 'function') return canonicalStationKey(name);
        return typeof normalizeText === 'function' ? normalizeText(name) : String(name || '').toLowerCase().trim();
    }

    function stationDestinationMatchesList(destName, candidateNames) {
        if (!destName || !Array.isArray(candidateNames) || candidateNames.length === 0) return false;
        const destKey = normalizeDirectionStationKey(destName);
        if (!destKey || destKey === '-') return false;
        return candidateNames.some(candidate => {
            const candKey = normalizeDirectionStationKey(candidate);
            if (!candKey) return false;
            return destKey === candKey || destKey.includes(candKey) || candKey.includes(destKey);
        });
    }

    function filterArrivalsByDirection(rows, getDestination, downstreamStopNames, upstreamStopNames, headsign) {
        if (!Array.isArray(rows) || rows.length === 0) return [];
        const forwardTargets = [
            ...(Array.isArray(downstreamStopNames) ? downstreamStopNames : []),
            ...(headsign && headsign !== 'Cabecera' ? [headsign] : [])
        ];
        const backwardTargets = Array.isArray(upstreamStopNames) ? upstreamStopNames : [];
        if (forwardTargets.length === 0 && backwardTargets.length === 0) return rows;

        const forward = [];
        const unclassified = [];
        let backwardCount = 0;

        for (const row of rows) {
            const dest = getDestination(row);
            if (stationDestinationMatchesList(dest, forwardTargets)) {
                forward.push(row);
            } else if (stationDestinationMatchesList(dest, backwardTargets)) {
                backwardCount += 1;
            } else {
                unclassified.push(row);
            }
        }

        if (forward.length > 0) return forward;
        if (backwardCount > 0 && unclassified.length === 0) return [];
        return unclassified;
    }

    function getSubteLegArrivals(leg, nowTs) {
        const byBaseStop = globalThis.cache?.subteForecastByBaseStop || {};
        const byName = globalThis.cache?.subteForecastByName || {};
        const stopId = leg.boardStopId || leg.stops?.find(s => s.role === 'board')?.id || '';
        const rawStopName = leg.boardStopName || leg.stops?.find(s => s.role === 'board')?.name
            || (leg.fromName || '').replace(/^Estación\s+/i, '').trim();

        const baseId = stopId
            ? (typeof getBaseStopId === 'function' ? getBaseStopId(stopId) : String(stopId).replace(/[NSEO]$/i, ''))
            : '';
        const normName = typeof normalizeText === 'function' ? normalizeText(rawStopName) : rawStopName.toLowerCase();
        const rawList = (baseId && byBaseStop[baseId]?.length ? byBaseStop[baseId] : null)
            || (normName && byName[normName]?.length ? byName[normName] : null)
            || [];

        if (rawList.length === 0) return [];

        const lineId = leg.lineId || '';
        const lineShort = (leg.lineName || '').replace(/^Línea\s*/i, '').trim().toUpperCase();

        const lineFiltered = rawList.filter(item => {
            if (!item || !Number.isFinite(Number(item.arrivalTime))) return false;
            const arrivalTime = Number(item.arrivalTime);
            if (arrivalTime < nowTs - 30 || arrivalTime > nowTs + 7200) return false;
            if (lineId && item.routeId) return item.routeId === lineId;
            if (lineShort && item.routeShort) return String(item.routeShort).toUpperCase() === lineShort;
            if (lineShort && item.routeId) return String(item.routeId).toUpperCase().endsWith(lineShort);
            return true;
        });

        const dirFiltered = filterArrivalsByDirection(
            lineFiltered,
            item => item.destination,
            leg.downstreamStopNames,
            leg.upstreamStopNames,
            leg.headsign
        );

        const sorted = [...dirFiltered].sort((a, b) => a.arrivalTime - b.arrivalTime);
        const deduped = [];
        const seenTrips = new Set();
        for (const item of sorted) {
            const tripKey = item.tripId && item.tripId !== '-' ? item.tripId : `t:${item.arrivalTime}`;
            if (seenTrips.has(tripKey)) continue;
            seenTrips.add(tripKey);
            const etaSec = Math.max(0, Math.round(item.arrivalTime - nowTs));
            deduped.push({
                etaSec,
                etaMin: Math.max(0, Math.round(etaSec / 60)),
                arrivalTs: item.arrivalTime,
                destination: item.destination || leg.headsign || '',
                isAtPlatform: !!item.isAtPlatform || etaSec <= 20,
                source: 'live'
            });
            if (deduped.length >= 4) break;
        }
        return deduped;
    }

    function getTrainLegArrivals(leg, nowTs) {
        const arrivalsByStation = globalThis.cache?.trainArrivalsByStation || {};
        const stopId = leg.boardStopId || leg.stops?.find(s => s.role === 'board')?.id || '';
        const rawStopName = leg.boardStopName || leg.stops?.find(s => s.role === 'board')?.name
            || (leg.fromName || '').replace(/^Estación\s+/i, '').trim();

        let entry = (stopId && arrivalsByStation[stopId]) || (rawStopName && arrivalsByStation[rawStopName]) || null;
        if (!entry && rawStopName) {
            const targetKey = normalizeDirectionStationKey(rawStopName);
            for (const [k, v] of Object.entries(arrivalsByStation)) {
                const keyNorm = normalizeDirectionStationKey(k);
                if (keyNorm && targetKey && (keyNorm === targetKey || keyNorm.includes(targetKey) || targetKey.includes(keyNorm))) {
                    entry = v;
                    break;
                }
            }
        }
        const data = entry?.data;
        const rawArrivals = Array.isArray(data?.arrivals) ? data.arrivals : [];
        if (rawArrivals.length === 0) return [];

        const dataTs = Number(data?.timestamp);
        const validRows = [];
        for (const a of rawArrivals) {
            const estTs = Number(a.estimatedArrivalTs);
            const rawEta = Number(a.etaSeconds);
            let etaSec = Number.NaN;
            if (Number.isFinite(estTs) && estTs > 0) {
                etaSec = estTs - nowTs;
            } else if (Number.isFinite(rawEta)) {
                const ageOffset = (Number.isFinite(dataTs) && dataTs > 0 && Math.abs(nowTs - dataTs) <= 600)
                    ? Math.max(0, nowTs - dataTs)
                    : 0;
                etaSec = rawEta - ageOffset;
            }
            if (!Number.isFinite(etaSec) || etaSec < -30 || etaSec > 7200) continue;
            validRows.push({
                ...a,
                _etaSec: Math.max(0, Math.round(etaSec))
            });
        }

        const dirFiltered = filterArrivalsByDirection(
            validRows,
            item => item.destino,
            leg.downstreamStopNames,
            leg.upstreamStopNames,
            leg.headsign
        );

        return dirFiltered
            .sort((a, b) => a._etaSec - b._etaSec)
            .slice(0, 4)
            .map(item => ({
                etaSec: item._etaSec,
                etaMin: Math.max(0, Math.round(item._etaSec / 60)),
                arrivalTs: nowTs + item._etaSec,
                destination: item.destino || leg.headsign || '',
                plataforma: item.plataforma || '',
                isAtPlatform: item._etaSec <= 20,
                source: 'live'
            }));
    }

    function parseBusLineParts(rawName) {
        const cleaned = String(rawName || '').replace(/^Línea\s*/i, '').trim().toUpperCase();
        const match = cleaned.match(/^(\d{1,4})\s*([A-Z][A-Z0-9]{0,3})?/);
        if (match) {
            return { base: match[1], branch: match[2] || '' };
        }
        return { base: cleaned, branch: '' };
    }

    function computeBearingDeg(fromLat, fromLon, toLat, toLon) {
        const rad = deg => deg * Math.PI / 180;
        const dLon = rad(toLon - fromLon);
        const lat1 = rad(fromLat);
        const lat2 = rad(toLat);
        const y = Math.sin(dLon) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        if (x === 0 && y === 0) return null;
        return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
    }

    function angleDiffDeg(a, b) {
        const diff = Math.abs(a - b) % 360;
        return diff > 180 ? 360 - diff : diff;
    }

    // Proyecta un punto (lat, lon) sobre una polilínea de pares [lat, lon] y devuelve
    // la distancia perpendicular mínima, la distancia recorrida desde el inicio y el rumbo del segmento.
    function projectPointOntoPolyline(polyline, lat, lon) {
        if (!Array.isArray(polyline) || polyline.length < 2) return null;
        const kx = 111320 * Math.cos(lat * Math.PI / 180);
        const ky = 110540;
        let best = null;
        let cumulative = 0;

        for (let i = 0; i < polyline.length - 1; i += 1) {
            const a = polyline[i];
            const b = polyline[i + 1];
            const ax = (Number(a[1]) - lon) * kx;
            const ay = (Number(a[0]) - lat) * ky;
            const bx = (Number(b[1]) - lon) * kx;
            const by = (Number(b[0]) - lat) * ky;
            const dx = bx - ax;
            const dy = by - ay;
            const segLenSq = dx * dx + dy * dy;
            const segLen = Math.sqrt(segLenSq);
            const t = segLenSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / segLenSq)) : 0;
            const px = ax + t * dx;
            const py = ay + t * dy;
            const offsetMeters = Math.hypot(px, py);

            if (!best || offsetMeters < best.offsetMeters) {
                const segmentBearing = segLen > 0.5
                    ? ((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360
                    : null;
                best = {
                    offsetMeters,
                    distAlongMeters: cumulative + segLen * t,
                    segmentBearing
                };
            }
            cumulative += segLen;
        }
        return best;
    }

    function getBusLegArrivals(leg, nowTs) {
        const vehicles = Array.isArray(globalThis.cache?.bus) ? globalThis.cache.bus : [];
        if (vehicles.length === 0) return [];

        const boardStop = (leg.stops || []).find(s => s.role === 'board');
        const firstCoord = Array.isArray(leg.coords) && leg.coords.length > 0 ? leg.coords[0] : null;
        const boardLat = Number(boardStop?.lat ?? firstCoord?.[0]);
        const boardLon = Number(boardStop?.lon ?? firstCoord?.[1]);
        if (!Number.isFinite(boardLat) || !Number.isFinite(boardLon)) return [];

        const legParts = parseBusLineParts(leg.lineName);
        if (!legParts.base) return [];

        const hasLegDirection = leg.directionId !== null && leg.directionId !== undefined && Number.isFinite(Number(leg.directionId));
        const legDirection = hasLegDirection ? Number(leg.directionId) : null;

        // Preparar polilínea combinada (approachCoords + tramo de viaje) si está disponible
        const approachCoords = Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2
            ? leg.approachCoords
            : null;
        const downstreamCoords = Array.isArray(leg.coords) && leg.coords.length >= 2 ? leg.coords : null;

        let combinedPolyline = null;
        let boardDistFromStart = 0;
        if (approachCoords) {
            combinedPolyline = approachCoords.slice();
            for (let i = 1; i < combinedPolyline.length; i += 1) {
                boardDistFromStart += haversineMeters(
                    Number(combinedPolyline[i - 1][0]), Number(combinedPolyline[i - 1][1]),
                    Number(combinedPolyline[i][0]), Number(combinedPolyline[i][1])
                );
            }
            if (downstreamCoords) {
                // Agregar hasta 1.5 km aguas abajo para detectar y descartar colectivos que ya pasaron la parada
                let downAcc = 0;
                let prevPt = combinedPolyline[combinedPolyline.length - 1];
                for (let i = 0; i < downstreamCoords.length; i += 1) {
                    const pt = downstreamCoords[i];
                    const step = haversineMeters(Number(prevPt[0]), Number(prevPt[1]), Number(pt[0]), Number(pt[1]));
                    if (step < 1) continue;
                    combinedPolyline.push(pt);
                    downAcc += step;
                    prevPt = pt;
                    if (downAcc >= 1500) break;
                }
            }
        }

        // Rumbo inicial de respaldo si no tenemos approachCoords
        let fallbackForwardBearing = null;
        if (!combinedPolyline && downstreamCoords) {
            let targetPt = downstreamCoords[downstreamCoords.length - 1];
            for (let i = 1; i < downstreamCoords.length; i += 1) {
                const d = haversineMeters(boardLat, boardLon, Number(downstreamCoords[i][0]), Number(downstreamCoords[i][1]));
                if (d >= 80) {
                    targetPt = downstreamCoords[i];
                    break;
                }
            }
            fallbackForwardBearing = computeBearingDeg(boardLat, boardLon, Number(targetPt[0]), Number(targetPt[1]));
        }

        // Determinar timestamp máximo del feed para ignorar reportes viejos solo si el feed es actual
        let maxFeedTs = 0;
        for (const v of vehicles) {
            const ts = Number(v?.timestamp);
            if (Number.isFinite(ts) && ts > maxFeedTs) maxFeedTs = ts;
        }
        const feedIsCurrent = maxFeedTs > 0 && Math.abs(nowTs - maxFeedTs) <= 600;

        const candidates = [];
        const seenVehicles = new Set();

        for (const vehicle of vehicles) {
            const vLat = Number(vehicle?.latitude ?? vehicle?.vehicle?.position?.latitude);
            const vLon = Number(vehicle?.longitude ?? vehicle?.vehicle?.position?.longitude);
            if (!Number.isFinite(vLat) || !Number.isFinite(vLon)) continue;

            const vDisplay = typeof getBusDisplayLine === 'function'
                ? getBusDisplayLine(vehicle)
                : String(vehicle?.route_short_name || '');
            const vParts = parseBusLineParts(vDisplay);
            if (!vParts.base || vParts.base !== legParts.base) continue;
            const exactBranch = !legParts.branch || !vParts.branch || legParts.branch === vParts.branch;

            const vDir = vehicle?.direction;
            if (hasLegDirection && vDir !== null && vDir !== undefined && vDir !== '' && Number.isFinite(Number(vDir))) {
                if (Number(vDir) !== legDirection) continue;
            }

            const vTs = Number(vehicle?.timestamp);
            if (feedIsCurrent && Number.isFinite(vTs) && vTs > 0 && (nowTs - vTs) > 600) {
                continue;
            }

            const rawBearing = Number(vehicle?.bearing ?? vehicle?.vehicle?.position?.bearing ?? vehicle?._derivedBearing);
            const vBearing = Number.isFinite(rawBearing) ? ((rawBearing % 360) + 360) % 360 : null;

            let remainingMeters = null;

            if (combinedPolyline) {
                // Filtro rápido de caja para evitar proyectar colectivos a > 7 km
                if (haversineMeters(vLat, vLon, boardLat, boardLon) > BUS_APPROACH_MAX_DISTANCE_M + 1000) continue;
                const proj = projectPointOntoPolyline(combinedPolyline, vLat, vLon);
                if (!proj || proj.offsetMeters > BUS_APPROACH_MAX_OFFSET_M) continue;
                const delta = boardDistFromStart - proj.distAlongMeters;
                if (delta < -BUS_PASSED_TOLERANCE_M || delta > BUS_APPROACH_MAX_DISTANCE_M) continue;
                if (vBearing !== null && proj.segmentBearing !== null && angleDiffDeg(vBearing, proj.segmentBearing) > 105) {
                    continue;
                }
                remainingMeters = Math.max(0, delta);
            } else {
                const directDist = haversineMeters(vLat, vLon, boardLat, boardLon);
                if (directDist > 5000) continue;
                if (fallbackForwardBearing !== null) {
                    if (directDist > 120) {
                        const bearingToStop = computeBearingDeg(vLat, vLon, boardLat, boardLon);
                        if (bearingToStop === null || angleDiffDeg(bearingToStop, fallbackForwardBearing) > 75) {
                            continue;
                        }
                    }
                    if (vBearing !== null && angleDiffDeg(vBearing, fallbackForwardBearing) > 95) {
                        continue;
                    }
                }
                remainingMeters = Math.round(directDist * 1.25);
            }

            const vKey = String(vehicle?.id || vehicle?.vehicle?.id || `${vLat.toFixed(5)},${vLon.toFixed(5)}`);
            if (seenVehicles.has(vKey)) continue;
            seenVehicles.add(vKey);

            let etaSec;
            if (remainingMeters <= 80) {
                etaSec = 30;
            } else {
                const vSpeed = Number(vehicle?.speed);
                const effectiveSpeed = (Number.isFinite(vSpeed) && vSpeed > 2)
                    ? Math.min(6.0, Math.max(2.8, 0.7 * BUS_COMMERCIAL_SPEED_MS + 0.3 * vSpeed))
                    : BUS_COMMERCIAL_SPEED_MS;
                let rawEta = remainingMeters / effectiveSpeed;
                if (feedIsCurrent && Number.isFinite(vTs) && vTs > 0) {
                    const ageSec = Math.max(0, nowTs - vTs);
                    if (ageSec <= 180) rawEta = Math.max(0, rawEta - ageSec);
                }
                etaSec = Math.max(0, Math.round(rawEta));
            }

            candidates.push({
                etaSec,
                etaMin: Math.max(0, Math.round(etaSec / 60)),
                arrivalTs: nowTs + etaSec,
                remainingMeters: Math.round(remainingMeters),
                lat: vLat,
                lon: vLon,
                vehicleKey: vKey,
                destination: vehicle?.trip_headsign || leg.headsign || '',
                isAtPlatform: remainingMeters <= 80,
                source: 'gps',
                _exactBranch: exactBranch
            });
        }

        const exactMatches = candidates.filter(c => c._exactBranch);
        const pool = exactMatches.length > 0 ? exactMatches : candidates;
        return pool
            .sort((a, b) => a.etaSec - b.etaSec)
            .slice(0, 3)
            .map(({ _exactBranch, ...item }) => item);
    }

    function getLegUpcomingArrivals(leg, nowTs) {
        if (!leg) return { arrivals: [], source: 'none' };
        if (leg.mode === 'subte') {
            const arrivals = getSubteLegArrivals(leg, nowTs);
            return { arrivals, source: arrivals.length > 0 ? 'live' : 'none' };
        }
        if (leg.mode === 'train') {
            const arrivals = getTrainLegArrivals(leg, nowTs);
            return { arrivals, source: arrivals.length > 0 ? 'live' : 'none' };
        }
        if (leg.mode === 'bus') {
            const arrivals = getBusLegArrivals(leg, nowTs);
            return { arrivals, source: arrivals.length > 0 ? 'gps' : 'none' };
        }
        return { arrivals: [], source: 'none' };
    }

    function formatClockTimeAR(epochSeconds) {
        if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return '';
        if (typeof formatTimestamp === 'function') return formatTimestamp(epochSeconds);
        return new Date(epochSeconds * 1000).toLocaleTimeString('es-AR', {
            timeZone: 'America/Argentina/Buenos_Aires',
            hour12: false,
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function getAccessWalkMetrics(route, firstNonWalkIndex) {
        const legs = Array.isArray(route?.legs) ? route.legs : [];
        const walkLegs = firstNonWalkIndex > 0
            ? legs.slice(0, firstNonWalkIndex).filter(l => l && l.mode === 'walk')
            : [];
        if (walkLegs.length === 0) {
            return { walkToStopMeters: 0, walkToStopMin: 0 };
        }
        let walkToStopMeters = 0;
        let walkToStopMin = 0;
        for (const w of walkLegs) {
            const dist = Math.max(0, Number(w.distanceMeters) || 0);
            walkToStopMeters += dist;
            const dur = Number(w.durationMin);
            if (Number.isFinite(dur) && dur > 0) {
                walkToStopMin += Math.round(dur);
            } else if (dist >= 30) {
                walkToStopMin += Math.max(1, Math.round(dist / 80));
            }
        }
        if (walkToStopMeters > 0 && walkToStopMeters < 30 && walkToStopMin <= 0) {
            return { walkToStopMeters, walkToStopMin: 0 };
        }
        return {
            walkToStopMeters: Math.round(walkToStopMeters),
            walkToStopMin: Math.max(0, walkToStopMin)
        };
    }

    function formatArrivalEtaShort(minutes, source) {
        const prefix = source === 'gps' ? '~' : '';
        if (!Number.isFinite(minutes)) return '-';
        if (minutes <= 0) return source === 'gps' ? 'Llegando' : 'Ahora';
        return `${prefix}${minutes} min`;
    }

    // Calcula en cuánto viene el próximo transporte, cuánto tardás en llegar a la parada
    // y cuándo tenés que salir de donde estás para llegar justo.
    function computeRouteDepartureTiming(route, nowMs = Date.now()) {
        if (!route || route.type === 'walk') return null;
        const legs = Array.isArray(route.legs) ? route.legs : [];
        const firstTransitIndex = legs.findIndex(leg => leg && leg.mode !== 'walk');
        if (firstTransitIndex < 0) return null;

        const firstTransit = legs[firstTransitIndex];
        const { walkToStopMeters, walkToStopMin } = getAccessWalkMetrics(route, firstTransitIndex);
        const rawBoardName = firstTransit.boardStopName
            || firstTransit.stops?.find(s => s.role === 'board')?.name
            || firstTransit.fromName
            || 'la parada';
        const boardStopName = firstTransit.mode === 'bus' && typeof formatBusStopName === 'function'
            ? formatBusStopName(rawBoardName)
            : rawBoardName;

        if (firstTransit.mode === 'bike') {
            const originStopId = firstTransit.stops?.[0]?.id;
            const bikeStation = originStopId !== undefined && originStopId !== null
                ? (globalThis.cache?.bike || []).find(s => String(s.station_id) === String(originStopId))
                : null;
            const bikesAvailable = bikeStation ? Number(bikeStation.num_bikes_available) : null;
            return {
                kind: 'bike',
                mode: 'bike',
                walkToStopMin,
                walkToStopMeters,
                boardStopName,
                bikesAvailable: Number.isFinite(bikesAvailable) ? bikesAvailable : null,
                walkLabel: walkToStopMin === 0
                    ? 'Ya estás en la estación'
                    : `${walkToStopMin} min a la estación (${formatDistanceText(walkToStopMeters)})`
            };
        }

        const nowTs = Math.floor(nowMs / 1000);
        const { arrivals, source } = getLegUpcomingArrivals(firstTransit, nowTs);
        const walkLabel = walkToStopMin === 0
            ? 'Ya estás en la parada'
            : `${walkToStopMin} min${walkToStopMeters > 0 ? ` (${formatDistanceText(walkToStopMeters)})` : ''}`;

        if (arrivals.length === 0) {
            return {
                kind: 'transit',
                mode: firstTransit.mode,
                status: 'no-data',
                walkToStopMin,
                walkToStopMeters,
                boardStopName,
                source: 'none',
                arrivals: [],
                nextArrivalMin: null,
                catchableArrivalMin: null,
                followingArrivalMin: null,
                leaveInMin: null,
                leaveAtTs: null,
                leaveAtText: '',
                missedNext: false,
                headline: walkToStopMin === 0
                    ? 'Ya estás en la parada'
                    : `${walkToStopMin} min a pie hasta la parada`,
                subline: firstTransit.mode === 'bus'
                    ? 'Sin unidades acercándose en vivo'
                    : 'Sin horarios en vivo en este momento',
                nextLabel: firstTransit.mode === 'bus' ? 'Sin datos GPS' : 'Sin horarios en vivo',
                walkLabel
            };
        }

        const first = arrivals[0];
        const nextArrivalMin = first.etaMin;
        const nextText = formatArrivalEtaShort(nextArrivalMin, source);
        const catchableIndex = arrivals.findIndex(a => a.etaMin >= walkToStopMin);
        const firstWithCoords = arrivals.find(a => Number.isFinite(a?.lat) && Number.isFinite(a?.lon));
        const boardStopObj = firstTransit.stops?.find(s => s.role === 'board');
        const boardLat = Number(boardStopObj?.lat ?? firstTransit.coords?.[0]?.[0]);
        const boardLon = Number(boardStopObj?.lon ?? firstTransit.coords?.[0]?.[1]);
        const trackedVehicle = firstWithCoords ? {
            lat: firstWithCoords.lat,
            lon: firstWithCoords.lon,
            remainingMeters: firstWithCoords.remainingMeters,
            etaMin: firstWithCoords.etaMin,
            vehicleKey: firstWithCoords.vehicleKey || null,
            boardLat: Number.isFinite(boardLat) ? boardLat : null,
            boardLon: Number.isFinite(boardLon) ? boardLon : null
        } : null;

        // Caso 0: ya estás en la parada (< 30 m)
        if (walkToStopMin === 0) {
            const followingArrivalMin = arrivals[1] ? arrivals[1].etaMin : null;
            return {
                kind: 'transit',
                mode: firstTransit.mode,
                status: 'at-stop',
                walkToStopMin: 0,
                walkToStopMeters,
                boardStopName,
                source,
                arrivals,
                trackedVehicle,
                nextArrivalMin,
                catchableArrivalMin: nextArrivalMin,
                followingArrivalMin,
                leaveInMin: 0,
                leaveAtTs: nowTs,
                leaveAtText: formatClockTimeAR(nowTs),
                missedNext: false,
                headline: nextArrivalMin <= 0
                    ? 'Está llegando ahora'
                    : `Llega en ${nextText}`,
                subline: 'Ya estás en la parada',
                nextLabel: followingArrivalMin !== null
                    ? `${nextText} · sig. ${formatArrivalEtaShort(followingArrivalMin, source)}`
                    : nextText,
                walkLabel
            };
        }

        // Caso 1: llegás al primer transporte
        if (catchableIndex === 0) {
            const leaveInMin = Math.max(0, nextArrivalMin - walkToStopMin);
            const leaveAtTs = nowTs + leaveInMin * 60;
            const leaveAtText = formatClockTimeAR(leaveAtTs);
            const followingArrivalMin = arrivals[1] ? arrivals[1].etaMin : null;
            const status = leaveInMin === 0
                ? 'leave-now'
                : (leaveInMin <= 2 ? 'leave-soon' : 'leave-later');

            const headline = leaveInMin === 0
                ? 'Salí ahora'
                : `Salí en ${leaveInMin} min`;
            const subline = leaveInMin === 0
                ? 'Llegás justo a la parada'
                : `a las ${leaveAtText} para llegar justo`;
            const nextLabel = followingArrivalMin !== null
                ? `${nextText} · sig. ${formatArrivalEtaShort(followingArrivalMin, source)}`
                : nextText;

            return {
                kind: 'transit',
                mode: firstTransit.mode,
                status,
                walkToStopMin,
                walkToStopMeters,
                boardStopName,
                source,
                arrivals,
                trackedVehicle,
                nextArrivalMin,
                catchableArrivalMin: nextArrivalMin,
                followingArrivalMin,
                leaveInMin,
                leaveAtTs,
                leaveAtText,
                missedNext: false,
                headline,
                subline,
                nextLabel,
                walkLabel
            };
        }

        // Caso 2: viene uno muy pronto y ya figura uno siguiente alcanzable en vivo
        if (catchableIndex > 0) {
            const target = arrivals[catchableIndex];
            const catchableArrivalMin = target.etaMin;
            const catchableText = formatArrivalEtaShort(catchableArrivalMin, source);
            const leaveInMin = Math.max(0, catchableArrivalMin - walkToStopMin);
            const leaveAtTs = nowTs + leaveInMin * 60;
            const leaveAtText = formatClockTimeAR(leaveAtTs);
            const status = leaveInMin === 0 ? 'leave-now-next' : 'leave-later-next';

            const headline = leaveInMin === 0
                ? `Salí ahora (para el de ${catchableText})`
                : `Salí en ${leaveInMin} min`;
            const subline = leaveInMin === 0
                ? `Hay uno muy cerca (${nextText})`
                : `a las ${leaveAtText} · hay uno muy cerca (${nextText})`;
            const nextLabel = `${nextText} · sig. ${catchableText}`;

            return {
                kind: 'transit',
                mode: firstTransit.mode,
                status,
                walkToStopMin,
                walkToStopMeters,
                boardStopName,
                source,
                arrivals,
                trackedVehicle,
                nextArrivalMin,
                catchableArrivalMin,
                followingArrivalMin: catchableArrivalMin,
                leaveInMin,
                leaveAtTs,
                leaveAtText,
                missedNext: true,
                headline,
                subline,
                nextLabel,
                walkLabel
            };
        }

        // Caso 3: solo hay arribos antes de lo que tardás caminando
        const deficitMin = walkToStopMin - nextArrivalMin;
        if (deficitMin <= 1 && nextArrivalMin >= 1) {
            return {
                kind: 'transit',
                mode: firstTransit.mode,
                status: 'hurry',
                walkToStopMin,
                walkToStopMeters,
                boardStopName,
                source,
                arrivals,
                trackedVehicle,
                nextArrivalMin,
                catchableArrivalMin: nextArrivalMin,
                followingArrivalMin: null,
                leaveInMin: 0,
                leaveAtTs: nowTs,
                leaveAtText: formatClockTimeAR(nowTs),
                missedNext: false,
                headline: 'Salí ya · apurando llegás',
                subline: `Llega en ${nextText} y caminás ${walkToStopMin} min`,
                nextLabel: nextText,
                walkLabel
            };
        }

        const isBusWithDist = firstTransit.mode === 'bus' && Number.isFinite(first.remainingMeters);
        const busHeadline = nextArrivalMin <= 0
            ? 'Colectivo llegando a la parada'
            : `Colectivo a ${nextText} de tu parada`;
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'missed',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            arrivals,
            trackedVehicle,
            nextArrivalMin,
            catchableArrivalMin: null,
            followingArrivalMin: null,
            leaveInMin: 0,
            leaveAtTs: nowTs,
            leaveAtText: formatClockTimeAR(nowTs),
            missedNext: true,
            headline: isBusWithDist ? busHeadline : `Próximo en ${nextText}`,
            subline: isBusWithDist
                ? `Viene a ${formatDistanceText(first.remainingMeters)} · caminás ${walkToStopMin} min`
                : `Caminás ${walkToStopMin} min hasta la estación`,
            nextLabel: nextText,
            walkLabel
        };
    }

    function getTimingToneClass(status) {
        if (status === 'leave-now' || status === 'leave-now-next' || status === 'at-stop' || status === 'leave-soon') {
            return 'is-now';
        }
        if (status === 'leave-later' || status === 'leave-later-next') return 'is-planned';
        if (status === 'hurry') return 'is-hurry';
        if (status === 'missed') return 'is-missed';
        return 'is-unknown';
    }

    function isTrackedBusNearForFocus(timing) {
        const tv = timing?.trackedVehicle;
        if (!tv || !Number.isFinite(tv.lat) || !Number.isFinite(tv.lon)) return false;
        const dist = Number(tv.remainingMeters);
        const eta = Number(tv.etaMin);
        return (Number.isFinite(dist) && dist <= BUS_NEAR_FOCUS_DISTANCE_M)
            || (Number.isFinite(eta) && eta <= BUS_NEAR_FOCUS_MAX_ETA_MIN);
    }

    function buildRouteTimingHtml(timing, options = {}) {
        if (!timing) return '';
        const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
        const routeIndex = Number.isInteger(options.routeIndex) ? options.routeIndex : null;

        if (timing.kind === 'bike') {
            const bikesText = Number.isFinite(timing.bikesAvailable)
                ? `${timing.bikesAvailable} ${timing.bikesAvailable === 1 ? 'bici disponible' : 'bicis disponibles'}`
                : '';
            return `
                <div class="card-timing-box is-bike">
                    <div class="card-timing-details">
                        <span class="card-timing-item">🚶 <strong>${safeHtml(timing.walkLabel)}</strong></span>
                        ${bikesText ? `<span class="card-timing-sep" aria-hidden="true">·</span><span class="card-timing-item">🚲 <strong>${safeHtml(bikesText)}</strong></span>` : ''}
                    </div>
                </div>
            `;
        }

        const toneClass = getTimingToneClass(timing.status);
        const liveDot = timing.source === 'live'
            ? '<span class="timing-live-dot" title="Horario en vivo" aria-hidden="true"></span>'
            : (timing.source === 'gps' ? '<span class="timing-live-dot is-gps" title="Estimado por GPS en vivo" aria-hidden="true"></span>' : '');
        const nextPrefix = timing.source === 'gps' ? 'Próximo (GPS): ' : 'Próximo: ';
        const actionIcon = timing.status === 'no-data' ? '🚶'
            : (timing.status === 'missed' ? (timing.mode === 'bus' ? '🚌' : '⏱️')
                : (timing.status === 'hurry' ? '🏃' : '🚪'));
        const hasTrackedBus = timing.mode === 'bus'
            && timing.trackedVehicle
            && Number.isFinite(timing.trackedVehicle.lat)
            && Number.isFinite(timing.trackedVehicle.lon);
        const focusBtnHtml = hasTrackedBus
            ? `<button type="button" class="card-timing-focus-btn" onclick="event.stopPropagation(); focusDirectionsBusAndOrigin(${routeIndex !== null ? routeIndex : ''})">
                   <span aria-hidden="true">📍</span>
                   <span>Ver dónde viene el colectivo y tu ubicación</span>
               </button>`
            : '';

        return `
            <div class="card-timing-box ${toneClass}">
                <div class="card-timing-main">
                    <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(timing.headline)}</span>
                    ${timing.subline ? `<span class="card-timing-subline">${safeHtml(timing.subline)}</span>` : ''}
                </div>
                <div class="card-timing-details">
                    <span class="card-timing-item">
                        ${liveDot}${safeHtml(nextPrefix)}<strong>${safeHtml(timing.nextLabel)}</strong>
                    </span>
                    <span class="card-timing-sep" aria-hidden="true">·</span>
                    <span class="card-timing-item">
                        A la parada: <strong>${safeHtml(timing.walkLabel)}</strong>
                    </span>
                </div>
                ${focusBtnHtml}
            </div>
        `;
    }

    function refreshDirectionsTimings() {
        const routes = directionsState.routes;
        if (!Array.isArray(routes) || routes.length === 0) return;
        const container = document.getElementById('directions-results');
        if (!container || typeof container.querySelectorAll !== 'function') return;

        const nowMs = Date.now();
        const slots = container.querySelectorAll('[data-timing-slot]');
        slots.forEach(slot => {
            const idx = Number(slot.dataset?.timingSlot ?? slot.getAttribute?.('data-timing-slot'));
            const route = routes[idx];
            if (!route) return;
            const timing = computeRouteDepartureTiming(route, nowMs);
            route._timing = timing;
            slot.innerHTML = buildRouteTimingHtml(timing, { routeIndex: idx });
        });
    }

    function stopDirectionsTimingLoop() {
        if (directionsState.timingRefreshTimer) {
            clearInterval(directionsState.timingRefreshTimer);
            directionsState.timingRefreshTimer = null;
        }
    }

    function startDirectionsTimingLoop() {
        stopDirectionsTimingLoop();
        if (typeof setInterval !== 'function') return;
        const timer = setInterval(() => {
            if (!directionsState.isOpen || !Array.isArray(directionsState.routes) || directionsState.routes.length === 0) {
                stopDirectionsTimingLoop();
                return;
            }
            refreshDirectionsTimings();
        }, DIRECTIONS_TIMING_TICK_MS);
        timer?.unref?.();
        directionsState.timingRefreshTimer = timer;
    }

    function syncRouteAfterWalkEnrichment(route, walkLegIndex, routedDistanceMeters) {
        if (!route || !Number.isFinite(routedDistanceMeters) || routedDistanceMeters <= 0) return;
        const leg = route.legs?.[walkLegIndex];
        if (!leg || leg.mode !== 'walk') return;

        const oldDist = Number(leg.distanceMeters) || 0;
        const oldDur = Number(leg.durationMin) || 0;
        const newDist = Math.round(routedDistanceMeters);
        const newDur = Math.max(1, Math.round(newDist / 80));

        leg.distanceMeters = newDist;
        leg.durationMin = newDur;

        if (Number.isFinite(route.distanceMeters) && oldDist > 0) {
            route.distanceMeters = Math.max(newDist, route.distanceMeters - oldDist + newDist);
        }
        if (Number.isFinite(route.durationMin) && oldDur > 0) {
            route.durationMin = Math.max(1, route.durationMin - oldDur + newDur);
        }

        // Actualizar la píldora de caminata correspondiente si existe
        if (Array.isArray(route.summaryPills)) {
            const walkLegOrdinal = route.legs
                .slice(0, walkLegIndex + 1)
                .filter(l => l && l.mode === 'walk').length - 1;
            let seenWalkPills = 0;
            for (const pill of route.summaryPills) {
                if (pill.icon === '🚶') {
                    if (seenWalkPills === walkLegOrdinal) {
                        pill.text = route.type === 'walk' ? `${newDur} min` : `${newDur}m`;
                        break;
                    }
                    seenWalkPills += 1;
                }
            }
        }
    }

    function enrichAccessWalkingLegsForRoutes(extraRoutes, routingId) {
        if (!Array.isArray(extraRoutes) || extraRoutes.length === 0) return;
        Promise.all(extraRoutes.map(async route => {
            if (!route || !Array.isArray(route.legs)) return false;
            const firstTransitIndex = route.legs.findIndex(leg => leg && leg.mode !== 'walk');
            if (firstTransitIndex <= 0) return false;
            const accessLeg = route.legs[0];
            if (!accessLeg || accessLeg.mode !== 'walk' || accessLeg._walkRouted) return false;
            if (!Array.isArray(accessLeg.coords) || accessLeg.coords.length < 2) return false;

            const start = accessLeg.coords[0];
            const end = accessLeg.coords[accessLeg.coords.length - 1];
            const routed = await fetchWalkingStreetPath(
                Number(start[0]), Number(start[1]),
                Number(end[0]), Number(end[1])
            );
            if (routed && Array.isArray(routed.coords) && routed.coords.length >= 2) {
                accessLeg.coords = routed.coords;
                accessLeg._walkRouted = true;
                if (routed.distanceMeters) {
                    syncRouteAfterWalkEnrichment(route, 0, routed.distanceMeters);
                }
                return true;
            }
            return false;
        })).then(results => {
            if (!results.some(Boolean)) return;
            if (directionsState.routingRequestId !== routingId) return;
            if (!directionsState.isOpen) return;
            refreshDirectionsTimings();
        }).catch(() => {});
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
            card.addEventListener('click', () => {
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
                    <button type="button" id="directions-back-options" onclick="backToDirectionsOptions()" class="dir-route-back-btn">
                        <span aria-hidden="true">←</span>
                        <span>${directionsState.routes.length > 1 ? `Ver las ${directionsState.routes.length} opciones` : 'Volver a opciones'}</span>
                    </button>
                    <button type="button" onclick="focusDirectionsFullRoute()" class="dir-route-map-btn">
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

                <button type="button" onclick="resetDirectionsForm()" class="dir-new-trip-btn">
                    <span>Planificar otro viaje</span>
                </button>
            </div>
        `;
    }

    // ─── Ruteo peatonal por calles (OSRM foot / OpenStreetMap) ───────────────────

    const WALK_ROUTER_DEFAULT_URL = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
    const WALK_ROUTE_TIMEOUT_MS = 4000;
    const WALK_ROUTE_CACHE_MAX = 200;
    const WALK_ROUTE_MIN_METERS = 15;
    const walkRouteCache = new Map();
    const walkRouteInflight = new Map();

    function getWalkRouterBaseUrl() {
        return (globalThis.APP_CONFIG?.API?.walkRouterBaseUrl || WALK_ROUTER_DEFAULT_URL).replace(/\/+$/, '');
    }

    function walkCacheKey(fromLat, fromLon, toLat, toLon) {
        return `${fromLat.toFixed(5)},${fromLon.toFixed(5)}->${toLat.toFixed(5)},${toLon.toFixed(5)}`;
    }

    function setWalkCacheEntry(key, value) {
        if (walkRouteCache.size >= WALK_ROUTE_CACHE_MAX) {
            const oldestKey = walkRouteCache.keys().next().value;
            if (oldestKey !== undefined) walkRouteCache.delete(oldestKey);
        }
        walkRouteCache.set(key, value);
    }

    function anchorWalkEndpoints(routedCoords, fromLat, fromLon, toLat, toLon) {
        const result = routedCoords.slice();
        const distFn = typeof haversineMeters === 'function' ? haversineMeters : null;
        const first = result[0];
        if (!distFn || distFn(fromLat, fromLon, first[0], first[1]) > 2) {
            result.unshift([fromLat, fromLon]);
        }
        const last = result[result.length - 1];
        if (!distFn || distFn(toLat, toLon, last[0], last[1]) > 2) {
            result.push([toLat, toLon]);
        }
        return result;
    }

    async function fetchWalkingStreetPath(fromLat, fromLon, toLat, toLon) {
        if (typeof fetch !== 'function') return null;
        if (!Number.isFinite(fromLat) || !Number.isFinite(fromLon) ||
            !Number.isFinite(toLat) || !Number.isFinite(toLon)) {
            return null;
        }
        if (typeof haversineMeters === 'function' &&
            haversineMeters(fromLat, fromLon, toLat, toLon) < WALK_ROUTE_MIN_METERS) {
            return null;
        }

        const key = walkCacheKey(fromLat, fromLon, toLat, toLon);
        if (walkRouteCache.has(key)) return walkRouteCache.get(key);
        if (walkRouteInflight.has(key)) return walkRouteInflight.get(key);

        const requestPromise = (async () => {
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = controller && typeof setTimeout === 'function'
                ? setTimeout(() => controller.abort(), WALK_ROUTE_TIMEOUT_MS)
                : null;
            try {
                const url = `${getWalkRouterBaseUrl()}/${fromLon},${fromLat};${toLon},${toLat}?overview=full&geometries=geojson&steps=false`;
                const response = await fetch(url, controller ? { signal: controller.signal } : undefined);
                if (!response?.ok) return null;
                const data = await response.json();
                const route = data?.code === 'Ok' && Array.isArray(data.routes) ? data.routes[0] : null;
                const rawCoords = route?.geometry?.coordinates;
                if (!Array.isArray(rawCoords) || rawCoords.length < 2) return null;

                const latLngs = rawCoords
                    .map(pt => (Array.isArray(pt) && pt.length >= 2 ? [Number(pt[1]), Number(pt[0])] : null))
                    .filter(pt => pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
                if (latLngs.length < 2) return null;

                const coords = anchorWalkEndpoints(latLngs, fromLat, fromLon, toLat, toLon);
                const distanceMeters = Number.isFinite(Number(route.distance)) && Number(route.distance) > 0
                    ? Math.round(Number(route.distance))
                    : null;
                const result = { coords, distanceMeters };
                setWalkCacheEntry(key, result);
                return result;
            } catch {
                return null;
            } finally {
                if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
            }
        })();

        walkRouteInflight.set(key, requestPromise);
        try {
            return await requestPromise;
        } finally {
            walkRouteInflight.delete(key);
        }
    }

    async function enrichRouteWalkingLegs(route) {
        if (!route || !Array.isArray(route.legs)) return false;
        const pendingLegs = route.legs.filter(leg =>
            leg && leg.mode === 'walk' && !leg._walkRouted &&
            Array.isArray(leg.coords) && leg.coords.length >= 2
        );
        if (pendingLegs.length === 0) return false;

        let updated = false;
        await Promise.all(pendingLegs.map(async leg => {
            const legIndex = route.legs.indexOf(leg);
            const start = leg.coords[0];
            const end = leg.coords[leg.coords.length - 1];
            if (!Array.isArray(start) || !Array.isArray(end)) return;
            const routed = await fetchWalkingStreetPath(
                Number(start[0]), Number(start[1]),
                Number(end[0]), Number(end[1])
            );
            if (routed && Array.isArray(routed.coords) && routed.coords.length >= 2) {
                leg.coords = routed.coords;
                leg._walkRouted = true;
                if (routed.distanceMeters && legIndex >= 0) {
                    syncRouteAfterWalkEnrichment(route, legIndex, routed.distanceMeters);
                }
                updated = true;
            }
        }));
        return updated;
    }

    function selectDirectionsRoute(index) {
        const route = directionsState.routes[index];
        if (!route) return;
        directionsState.selectedRouteIndex = index;
        directionsState.step = 'route';
        stopDirectionsMapPick();

        renderSelectedRouteDetail(route, index);
        syncDirectionsStepperUI();

        if (isMobileSheetViewport() && typeof setSheetState === 'function') {
            setSheetState('half', { silent: true });
        }

        // Dibujar el recorrido elegido en el mapa
        drawDirectionsRoute(route);

        // Enriquecer tramos a pie por calles si aún no fueron ruteados
        const routingId = directionsState.routingRequestId;
        enrichRouteWalkingLegs(route).then(updated => {
            if (!updated) return;
            if (!directionsState.isOpen) return;
            if (directionsState.routingRequestId !== routingId) return;
            if (directionsState.routes[directionsState.selectedRouteIndex] !== route) return;
            if (directionsState.step !== 'route') return;
            refreshDirectionsTimings();
            drawDirectionsRoute(route, { fitBounds: false });
        }).catch(() => {});
    }

    // ─── Dibujo en el mapa con Leaflet ──────────────────────────────────────────

    // Extrae los identificadores de líneas de la ruta activa para filtrar el mapa en tiempo real.
    // Devuelve { busLines, busLineDirections, busLinesWithoutDirection, subteLines, trainLines, hasBike, ... }
    function getActiveRouteTransitIds(route, allRoutes) {
        const busLines = new Set();
        const busLineDirections = new Map();
        const busLinesWithoutDirection = new Set();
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
                    const base = leg.lineName.replace(/[^0-9]/g, '') || short;
                    busLines.add(base);
                    busLines.add(short);
                    const rawDir = leg.directionId;
                    const hasDir = rawDir !== null && rawDir !== undefined && rawDir !== '' && Number.isFinite(Number(rawDir));
                    if (hasDir) {
                        const dirNum = Number(rawDir);
                        for (const key of [base, short]) {
                            if (!busLineDirections.has(key)) busLineDirections.set(key, new Set());
                            busLineDirections.get(key).add(dirNum);
                        }
                    } else {
                        busLinesWithoutDirection.add(base);
                        busLinesWithoutDirection.add(short);
                    }
                } else if (leg.mode === 'subte' && leg.lineName) {
                    const sShort = leg.lineName.replace(/Línea\s*/i, '').trim();
                    subteLines.add(sShort);
                    subteLines.add(`Linea${sShort}`);
                } else if (leg.mode === 'train' && leg.lineName) {
                    const tName = leg.lineName.trim();
                    trainLines.add(tName);
                    const clean = tName.toLowerCase().replace(/^tren\s*/, '');
                    trainLines.add(clean);
                }
            }
        }
        return {
            busLines,
            busLineDirections,
            busLinesWithoutDirection,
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

    function drawDirectionsRoute(route, { fitBounds = true } = {}) {
        const layer = getDirectionsLayer();
        if (!layer) return;
        layer.clearLayers();

        if (!route || !Array.isArray(route.legs)) {
            // Sin ruta activa: restaurar renderizado completo del mapa
            globalThis._directionsActiveTransit = null;
            if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });
            return;
        }

        // Guardar los identificadores de la ruta activa para que renderMarkers pueda filtrar
        globalThis._directionsActiveTransit = getActiveRouteTransitIds(route, directionsState.routes);
        if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });

        const allLatLngs = [];

        // 1. Dibujar piernas de ruta
        route.legs.forEach(leg => {
            const coords = leg.coords || [];
            if (coords.length < 2) return;

            coords.forEach(pt => allLatLngs.push(pt));

            if (leg.mode === 'walk') {
                L.polyline(coords, {
                    color: '#64748b',
                    weight: 4,
                    dashArray: '6, 8',
                    lineJoin: 'round',
                    lineCap: 'round',
                    opacity: 0.9
                }).addTo(layer);
            } else {
                // Transit leg (subte, train, bus, bike)
                const color = leg.color || '#4f46e5';
                L.polyline(coords, {
                    color,
                    weight: 6,
                    opacity: 0.95
                }).addTo(layer);

                // Si tiene paradas intermedias/cabeceras
                if (Array.isArray(leg.stops) && leg.mode !== 'subte' && leg.mode !== 'train') {
                    leg.stops.forEach(st => {
                        const isWaypoint = st.role === 'waypoint';
                        const marker = L.circleMarker([st.lat, st.lon], {
                            radius: isWaypoint ? 4 : 6,
                            fillColor: isWaypoint ? color : '#ffffff',
                            color,
                            weight: isWaypoint ? 1.5 : 2.5,
                            fillOpacity: isWaypoint ? 0.7 : 1,
                            opacity: isWaypoint ? 0.8 : 1
                        }).addTo(layer);
                        const label = isWaypoint
                            ? `Estación Ecobici ${st.name}`
                            : `<b>Estación ${st.name}</b>`;
                        marker.bindTooltip(label, { direction: 'top', offset: [0, -6] });
                    });
                }

                // ── Estaciones de subte/tren con horarios en tiempo real ────────────────
                if ((leg.mode === 'subte' || leg.mode === 'train') && Array.isArray(leg.stops)) {
                    leg.stops.forEach(st => {
                        const lineId = leg.mode === 'subte'
                            ? (leg.lineName || '').replace(/Línea\s*/i, '').trim()
                            : null;
                        const baseIconSpec = typeof getMarkerIconSpec === 'function'
                            ? getMarkerIconSpec(leg.mode, st.name, color, st)
                            : null;
                        const stationIcon = baseIconSpec && typeof buildMarkerIcon === 'function'
                            ? buildMarkerIcon(leg.mode, st.name, color, { ...baseIconSpec, dot: false })
                            : L.divIcon({
                                className: '',
                                html: `<div class="marker-container"><div class="vehicle-label">${escapeHtml(st.name)}</div></div>`,
                                iconSize: [36, 24],
                                iconAnchor: [18, 12]
                            });
                        const stationMarker = L.marker([st.lat, st.lon], {
                            icon: stationIcon,
                            zIndexOffset: 100
                        }).addTo(layer);
                        stationMarker.bindTooltip(
                            () => buildStationScheduleHtml(leg.mode, st.name, st.id, lineId),
                            { className: 'tooltip-dark directions-station-tooltip', direction: 'top', offset: [0, -12], sticky: false }
                        );
                    });
                }
            }
        });

        // 2. Marcador Origen (A)
        const origin = directionsState.origin;
        if (origin) {
            allLatLngs.push([origin.lat, origin.lon]);
            const originMarker = L.marker([origin.lat, origin.lon], {
                icon: L.divIcon({
                    className: 'directions-pin-origin',
                    html: '<div style="background:#10b981; color:#fff; font-weight:800; font-size:12px; width:26px; height:26px; border-radius:50%; display:grid; place-items:center; box-shadow:0 2px 6px rgba(0,0,0,0.3); border:2px solid #fff;">A</div>',
                    iconSize: [26, 26],
                    iconAnchor: [13, 13]
                })
            }).addTo(layer);
            originMarker.bindTooltip(`<b>Origen:</b> ${origin.label || 'Inicio'}`, { direction: 'top', offset: [0, -14] });
        }

        // 3. Marcador Destino (B)
        const dest = directionsState.destination;
        if (dest) {
            allLatLngs.push([dest.lat, dest.lon]);
            const destMarker = L.marker([dest.lat, dest.lon], {
                icon: L.divIcon({
                    className: 'directions-pin-dest',
                    html: '<div style="background:#e11d48; color:#fff; font-weight:800; font-size:12px; width:26px; height:26px; border-radius:50%; display:grid; place-items:center; box-shadow:0 2px 6px rgba(0,0,0,0.3); border:2px solid #fff;">B</div>',
                    iconSize: [26, 26],
                    iconAnchor: [13, 13]
                })
            }).addTo(layer);
            destMarker.bindTooltip(`<b>Destino:</b> ${dest.label || 'Llegada'}`, { direction: 'top', offset: [0, -14] });
        }

        // 3b. Si viene un colectivo cerca, trazar línea punteada suave desde el colectivo hasta la parada
        const routeTiming = route._timing || computeRouteDepartureTiming(route, Date.now());
        route._timing = routeTiming;
        const firstBusLeg = route.legs.find(leg => leg && leg.mode === 'bus');
        const tv = routeTiming?.trackedVehicle;
        if (firstBusLeg && tv && isTrackedBusNearForFocus(routeTiming) && typeof L?.polyline === 'function') {
            let approachSegment = null;
            if (Array.isArray(firstBusLeg.approachCoords) && firstBusLeg.approachCoords.length >= 2) {
                let bestIdx = 0;
                let bestDist = Infinity;
                for (let i = 0; i < firstBusLeg.approachCoords.length; i += 1) {
                    const pt = firstBusLeg.approachCoords[i];
                    const d = haversineMeters(tv.lat, tv.lon, Number(pt[0]), Number(pt[1]));
                    if (d < bestDist) {
                        bestDist = d;
                        bestIdx = i;
                    }
                }
                approachSegment = [[tv.lat, tv.lon], ...firstBusLeg.approachCoords.slice(bestIdx)];
            } else if (Number.isFinite(tv.boardLat) && Number.isFinite(tv.boardLon)) {
                approachSegment = [[tv.lat, tv.lon], [tv.boardLat, tv.boardLon]];
            }
            if (approachSegment && approachSegment.length >= 2) {
                L.polyline(approachSegment, {
                    color: firstBusLeg.color || '#f59e0b',
                    weight: 4,
                    dashArray: '4, 7',
                    lineCap: 'round',
                    opacity: 0.65
                }).addTo(layer);
            }
        }

        // 4. Ajustar vista del mapa: si viene un colectivo cerca, enfocamos colectivo + parada + origen;
        // si no, encuadramos todo el trayecto A -> B.
        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (fitBounds && mapInstance && allLatLngs.length > 0) {
            const focusPoints = getBusApproachFocusPoints(route, routeTiming);
            try {
                if (focusPoints && isTrackedBusNearForFocus(routeTiming)) {
                    const bounds = L.latLngBounds(focusPoints);
                    mapInstance.fitBounds(bounds, { ...getMapFitPadding(), maxZoom: 16 });
                } else {
                    const bounds = L.latLngBounds(allLatLngs);
                    mapInstance.fitBounds(bounds, getMapFitPadding());
                }
            } catch {}
        }
    }

    function getBusApproachFocusPoints(route, timing) {
        const tv = timing?.trackedVehicle;
        if (!tv || !Number.isFinite(tv.lat) || !Number.isFinite(tv.lon)) return null;
        const points = [[tv.lat, tv.lon]];
        if (directionsState.origin && Number.isFinite(directionsState.origin.lat) && Number.isFinite(directionsState.origin.lon)) {
            points.push([directionsState.origin.lat, directionsState.origin.lon]);
        }
        if (Number.isFinite(tv.boardLat) && Number.isFinite(tv.boardLon)) {
            points.push([tv.boardLat, tv.boardLon]);
        }
        return points.length >= 2 ? points : null;
    }

    function focusDirectionsBusAndOrigin(routeIndex) {
        const idx = Number.isInteger(routeIndex) ? routeIndex : directionsState.selectedRouteIndex;
        const route = Number.isInteger(idx) ? directionsState.routes[idx] : null;
        if (!route) return false;
        if (directionsState.selectedRouteIndex !== idx || directionsState.step !== 'route') {
            selectDirectionsRoute(idx);
        }
        const timing = computeRouteDepartureTiming(route, Date.now());
        route._timing = timing;
        const points = getBusApproachFocusPoints(route, timing);
        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (!points || !mapInstance) return false;
        if (typeof setSheetState === 'function' && window.innerWidth < 768) {
            setSheetState('peek');
        }
        try {
            const bounds = L.latLngBounds(points);
            mapInstance.fitBounds(bounds, { ...getMapFitPadding(), maxZoom: 16 });
            return true;
        } catch {
            return false;
        }
    }

    function focusDirectionsFullRoute() {
        const route = Number.isInteger(directionsState.selectedRouteIndex)
            ? directionsState.routes[directionsState.selectedRouteIndex]
            : null;
        const mapInstance = typeof map !== 'undefined' ? map : null;
        if (!route || !mapInstance) return false;
        const pts = [];
        for (const leg of (route.legs || [])) {
            for (const pt of (leg.coords || [])) pts.push(pt);
        }
        if (directionsState.origin) pts.push([directionsState.origin.lat, directionsState.origin.lon]);
        if (directionsState.destination) pts.push([directionsState.destination.lat, directionsState.destination.lon]);
        if (pts.length === 0) return false;
        if (typeof setSheetState === 'function' && window.innerWidth < 768) {
            setSheetState('peek');
        }
        try {
            mapInstance.fitBounds(L.latLngBounds(pts), getMapFitPadding());
            return true;
        } catch {
            return false;
        }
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
})();
