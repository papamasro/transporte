let deferredInstallPrompt = null;
const USER_LOCATION_STORAGE_KEY = 'radaramba.user-location-v1';
const USER_LOCATION_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
// Privacidad: una ubicación guardada más vieja que esto se borra del localStorage.
const USER_LOCATION_STORAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function setDashboardActionActive(actionKey, isActive) {
    const actionMap = {
        live: 'action-live',
        search: 'action-search',
        alerts: 'action-alerts',
        nearby: 'action-nearby',
        refresh: 'action-refresh',
        directions: 'action-directions'
    };

    const buttonId = actionMap[actionKey];
    if (!buttonId) return;

    const button = document.getElementById(buttonId);
    if (!button) return;
    button.classList.toggle('is-active', !!isActive);
}

function setInstallButtonState({ label, disabled = false, ready = false, title = '' } = {}) {
    const installBtn = document.getElementById('install-app-btn');
    const installLabel = document.getElementById('install-app-label');
    if (!installBtn || !installLabel) return;

    installBtn.disabled = !!disabled;
    installBtn.classList.toggle('install-ready', !!ready);
    if (title) installBtn.title = title;
    installLabel.innerText = label || 'Instalar app';
}

// iPadOS 13+ se presenta como "Macintosh" en el user agent; se distingue por el touch.
function isIosDevice() {
    const ua = navigator.userAgent || '';
    if (/iphone|ipad|ipod/i.test(ua)) return true;
    return Number(navigator.maxTouchPoints) > 1 && /Mac/.test(ua);
}

function setInstallButtonWaitingForPrompt() {
    setInstallButtonState({
        label: 'Instalar app',
        disabled: true,
        ready: false,
        title: 'El navegador volverá a ofrecer la instalación más adelante'
    });
}

function setupInstallPrompt() {
    const installBtn = document.getElementById('install-app-btn');
    if (!installBtn) return;

    const isSupportedOrigin = globalThis.location.protocol === 'http:' || globalThis.location.protocol === 'https:';
    if (!isSupportedOrigin) {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: true,
            ready: false,
            title: 'Disponible solo desde HTTP/HTTPS'
        });
        return;
    }

    const isIos = isIosDevice();
    const isAndroid = /android/i.test(navigator.userAgent);
    const isStandalone = globalThis.matchMedia('(display-mode: standalone)').matches || globalThis.navigator.standalone;

    globalThis.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        deferredInstallPrompt = event;
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Instalar aplicación'
        });
    });

    globalThis.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        setInstallButtonState({
            label: 'App instalada',
            disabled: true,
            ready: false,
            title: 'La app ya está instalada'
        });
    });

    if (isStandalone) {
        setInstallButtonState({
            label: 'App instalada',
            disabled: true,
            ready: false,
            title: 'La app ya está instalada'
        });
        return;
    }

    if (isIos && !isStandalone) {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Agregar a pantalla de inicio'
        });
        return;
    }

    if (isAndroid && !isStandalone) {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Instalar aplicación'
        });
        return;
    }

    setInstallButtonState({
        label: 'Instalar app',
        disabled: false,
        ready: false,
        title: 'Ver cómo instalar en este navegador'
    });
}

async function installApp() {
    const isSupportedOrigin = globalThis.location.protocol === 'http:' || globalThis.location.protocol === 'https:';
    if (!isSupportedOrigin) {
        alert('Para instalar la app, abrila desde un servidor local o HTTPS (no file://).');
        return;
    }

    const isIos = isIosDevice();
    const isAndroid = /android/i.test(navigator.userAgent);
    const isStandalone = globalThis.matchMedia('(display-mode: standalone)').matches || globalThis.navigator.standalone;

    if (deferredInstallPrompt) {
        // prompt() solo se puede usar una vez por evento: se descarta siempre y el botón queda
        // deshabilitado hasta un nuevo beforeinstallprompt (o appinstalled).
        const promptEvent = deferredInstallPrompt;
        deferredInstallPrompt = null;
        let choice = null;
        try {
            promptEvent.prompt();
            choice = await promptEvent.userChoice;
        } catch (error) {
            console.warn('No se pudo mostrar el prompt de instalación', error);
        }
        if (choice?.outcome === 'accepted') {
            setInstallButtonState({
                label: 'App instalada',
                disabled: true,
                ready: false,
                title: 'La app ya está instalada'
            });
        } else {
            if (choice) console.log('Instalación cancelada por el usuario');
            if (!deferredInstallPrompt) setInstallButtonWaitingForPrompt();
        }
        return;
    }

    if (isIos && !isStandalone) {
        alert('Para instalar: tocá Compartir y luego “Agregar a pantalla de inicio”.');
        return;
    }

    if (isAndroid && !isStandalone) {
        alert('Para instalar en Android: abrí el menú del navegador (⋮) y elegí “Instalar app” o “Agregar a pantalla principal”.');
        return;
    }

    alert('Para instalar en compu: abrí el menú del navegador y buscá la opción “Instalar app” (o el ícono de instalación junto a la barra de direcciones).');
}

// Estado interno (LIVE | CARGANDO | ERROR) separado del texto visible: la lógica compara el estado
// (data-status / getStatus()), nunca la etiqueta. Sin conexión, todo lo que no sea CARGANDO es OFFLINE.
const STATUS_BADGES = {
    LIVE: { label: 'EN VIVO', tone: 'is-live' },
    CARGANDO: { label: 'CARGANDO', tone: 'is-loading' },
    ERROR: { label: 'ERROR', tone: 'is-error' },
    OFFLINE: { label: 'SIN CONEXIÓN', tone: 'is-offline' }
};
let requestedStatus = 'CARGANDO';

function getStatus() {
    const offline = typeof isAppOffline === 'function' && isAppOffline();
    return offline && requestedStatus !== 'CARGANDO' ? 'OFFLINE' : requestedStatus;
}

function renderStatusBadge() {
    const dot = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    if (!dot || !text) return;
    const state = getStatus();
    const badge = STATUS_BADGES[state];
    dot.className = `status-badge ${badge.tone}`;
    dot.dataset.status = state;
    // #status-text es aria-live: solo se reescribe si cambia, para no repetir el anuncio.
    if (text.textContent !== badge.label) text.textContent = badge.label;
}

function setStatus(state) {
    requestedStatus = Object.hasOwn(STATUS_BADGES, state) && state !== 'OFFLINE' ? state : 'LIVE';
    renderStatusBadge();
}

function buildUserLocationTooltip(position) {
    const coords = position?.coords || {};
    const latitude = Number(coords.latitude || 0);
    const longitude = Number(coords.longitude || 0);
    const latFixed = latitude.toFixed(6);
    const lonFixed = longitude.toFixed(6);

    return `
        <div class="glass p-2.5 rounded-2xl shadow-xl border border-white/50 min-w-[210px]">
            <div class="text-[9px] font-black text-indigo-700 uppercase tracking-wide mb-1">Tu ubicación</div>
            <div class="text-[10px] font-black text-slate-800 leading-tight">${latFixed}, ${lonFixed}</div>
        </div>`;
}

function drawUserMarker(lat, lon, tooltipPosition = null) {
    if (!userLayer) return null;
    userLayer.clearLayers();
    const userMarker = L.marker([lat, lon], {
        draggable: true,
        icon: L.divIcon({
            className: 'user-location-icon',
            html: '<div class="user-person-marker"><div class="user-person-pulse"></div><div class="user-person-body">🧍</div></div>',
            iconSize: [38, 38],
            iconAnchor: [19, 19]
        })
    }).addTo(userLayer);

    const tooltipData = tooltipPosition || { coords: { latitude: lat, longitude: lon } };
    userMarker.bindTooltip(buildUserLocationTooltip(tooltipData), {
        className: 'custom-tooltip',
        direction: 'top',
        offset: [0, -20],
        opacity: 1
    });

    userMarker.bindPopup(`
        <div class="user-marker-popup p-1 text-center">
            <p class="font-bold text-xs text-slate-800 dark:text-white mb-1">🧍 Tu ubicación</p>
            <p class="text-[11px] text-slate-600 dark:text-slate-300 mb-2">Arrastrá el muñequito para moverlo o tocalo para reubicarlo.</p>
            <button type="button" onclick="startRelocateUser()" class="btn-reubicar-popup text-xs font-semibold px-2.5 py-1 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors">Cambiar ubicación</button>
        </div>
    `, { className: 'custom-popup', offset: [0, -15] });

    userMarker.on('dragend', () => {
        const pos = userMarker.getLatLng();
        const payload = {
            lat: pos.lat,
            lon: pos.lng,
            timestamp: Date.now()
        };
        globalThis.cache.userLocation = payload;
        persistUserLocation(payload);
        userMarker.setTooltipContent(buildUserLocationTooltip({ coords: { latitude: pos.lat, longitude: pos.lng } }));
        try {
            if (typeof activateNearbyFromLocation === 'function') {
                activateNearbyFromLocation().catch(() => {});
            }
        } catch {}
    });

    return userMarker;
}

function readStoredUserLocation() {
    try {
        const raw = globalThis.localStorage?.getItem(USER_LOCATION_STORAGE_KEY);
        if (!raw) return null;

        const parsed = JSON.parse(raw);
        const lat = Number(parsed?.lat);
        const lon = Number(parsed?.lon);
        const timestamp = Number(parsed?.timestamp || 0);
        const isExpired = !Number.isFinite(timestamp) || timestamp <= 0
            || (Date.now() - timestamp) > USER_LOCATION_STORAGE_MAX_AGE_MS;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || isExpired) {
            globalThis.localStorage?.removeItem(USER_LOCATION_STORAGE_KEY);
            return null;
        }

        return { lat, lon, timestamp };
    } catch {
        return null;
    }
}

// Al cargar: purga la ubicación guardada si venció (readStoredUserLocation la borra).
function purgeExpiredStoredUserLocation() {
    readStoredUserLocation();
}

function persistUserLocation(location) {
    const lat = Number(location?.lat);
    const lon = Number(location?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const payload = {
        lat,
        lon,
        timestamp: Number(location?.timestamp || Date.now())
    };

    try {
        globalThis.localStorage?.setItem(USER_LOCATION_STORAGE_KEY, JSON.stringify(payload));
    } catch {
        // ignore storage failures
    }
}

function getKnownUserLocation() {
    const memory = globalThis.cache?.userLocation;
    if (Number.isFinite(Number(memory?.lat)) && Number.isFinite(Number(memory?.lon))) {
        return {
            lat: Number(memory.lat),
            lon: Number(memory.lon),
            timestamp: Number(memory.timestamp || Date.now())
        };
    }

    const stored = readStoredUserLocation();
    if (stored) {
        if (globalThis.cache) globalThis.cache.userLocation = stored;
        return stored;
    }

    return null;
}

function isLocationCacheFresh(location, maxAgeMs = USER_LOCATION_CACHE_MAX_AGE_MS) {
    const timestamp = Number(location?.timestamp || 0);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    return (Date.now() - timestamp) <= maxAgeMs;
}

async function getGeolocationPermissionState() {
    if (!navigator?.permissions?.query) return null;

    try {
        const permissionStatus = await navigator.permissions.query({ name: 'geolocation' });
        return permissionStatus?.state || null;
    } catch {
        return null;
    }
}

const LOCATION_GPS_DESIRED_ACCURACY_M = 65;
const LOCATION_GPS_MAX_USABLE_ACCURACY_M = 2000;
const LOCATION_GPS_REFINE_MS = 5000;
const AMBA_BOUNDS = { minLat: -35.2, maxLat: -34.1, minLon: -59.2, maxLon: -57.7 };

function _isInsideAmba(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon)
        && lat >= AMBA_BOUNDS.minLat && lat <= AMBA_BOUNDS.maxLat
        && lon >= AMBA_BOUNDS.minLon && lon <= AMBA_BOUNDS.maxLon;
}

function _isBetterPositionSample(candidate, currentBest) {
    if (!candidate) return false;
    if (!currentBest) return true;
    const candAcc = Number(candidate.coords?.accuracy);
    const bestAcc = Number(currentBest.coords?.accuracy);
    if (Number.isFinite(candAcc) && Number.isFinite(bestAcc)) return candAcc < bestAcc;
    return Number.isFinite(candAcc) && !Number.isFinite(bestAcc);
}

// Usa watchPosition (maximumAge: 0) para afinar la primera lectura: si llega una posición precisa
// (<= 65 m) resuelve enseguida; si la primera es aproximada (Wi-Fi/antena), espera unos segundos
// quedándose con la de menor error. Devuelve una función para cancelar.
function _watchPrecisePosition({
    timeoutMs = 12000,
    refineMs = LOCATION_GPS_REFINE_MS,
    desiredAccuracy = LOCATION_GPS_DESIRED_ACCURACY_M,
    onUpdate = null,
    onDone,
    onError
}) {
    if (!navigator.geolocation) {
        onError?.({ code: 2 });
        return () => {};
    }

    let settled = false;
    let best = null;
    let watchId = null;
    let refineTimer = null;
    let hardTimer = null;

    const cleanup = () => {
        if (watchId !== null && typeof navigator.geolocation.clearWatch === 'function') {
            try { navigator.geolocation.clearWatch(watchId); } catch {}
        }
        watchId = null;
        clearTimeout(refineTimer);
        clearTimeout(hardTimer);
        refineTimer = null;
        hardTimer = null;
    };

    const finishWithBest = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (best) onDone?.(best);
        else onError?.({ code: 3 });
    };

    const handlePosition = (pos) => {
        if (settled) return;
        const lat = Number(pos?.coords?.latitude);
        const lon = Number(pos?.coords?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const accuracy = Number(pos?.coords?.accuracy);

        if (_isBetterPositionSample(pos, best)) {
            best = pos;
            onUpdate?.(pos);
        }

        if (!Number.isFinite(accuracy) || accuracy <= desiredAccuracy) {
            finishWithBest();
            return;
        }

        if (!refineTimer) {
            refineTimer = setTimeout(finishWithBest, refineMs);
        }
    };

    const handleError = (err) => {
        if (settled) return;
        // Si ya tenemos una lectura previa y luego falla/vence una actualización, devolvemos la mejor.
        if (best && err?.code !== 1) {
            finishWithBest();
            return;
        }
        settled = true;
        cleanup();
        onError?.(err);
    };

    hardTimer = setTimeout(() => {
        if (best) finishWithBest();
        else handleError({ code: 3 });
    }, timeoutMs + 2500);

    const geoOptions = { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 };
    try {
        if (typeof navigator.geolocation.watchPosition === 'function') {
            const id = navigator.geolocation.watchPosition(handlePosition, handleError, geoOptions);
            if (settled) {
                if (typeof navigator.geolocation.clearWatch === 'function') {
                    try { navigator.geolocation.clearWatch(id); } catch {}
                }
            } else {
                watchId = id;
            }
        } else {
            navigator.geolocation.getCurrentPosition(handlePosition, handleError, geoOptions);
        }
    } catch (err) {
        handleError(err);
    }

    return () => {
        if (settled) return;
        settled = true;
        cleanup();
    };
}

async function locateUser(options = {}) {
    const {
        autoActivateNearby = true,
        refreshNearby = true,
        skipPromptIfCached = false,
        maxCachedAgeMs = USER_LOCATION_CACHE_MAX_AGE_MS
    } = options;

    const applyUserLocation = async (location, tooltipPosition, shouldPersist) => {
        const lat = Number(location?.lat);
        const lon = Number(location?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

        const payload = {
            lat,
            lon,
            timestamp: Number(location?.timestamp || Date.now())
        };

        globalThis.cache.userLocation = payload;
        if (shouldPersist) {
            persistUserLocation(payload);
        }

        drawUserMarker(lat, lon, tooltipPosition);

        map?.stop?.();
        moveMapTo(map, getVisibleMapCenter([lat, lon], 15), 15, {
            animate: true,
            duration: 1.05,
            easeLinearity: 0.15,
            noMoveStart: true
        });

        try {
            if (autoActivateNearby && typeof activateNearbyFromLocation === 'function') {
                await activateNearbyFromLocation();
            } else if (refreshNearby && globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
                await refreshNearbyTransport({ silent: true });
            }
        } catch {
            // geolocation should still resolve even if nearby refresh fails
        }

        return { lat, lon };
    };

    const knownLocation = getKnownUserLocation();
    const permissionState = await getGeolocationPermissionState();

    if (skipPromptIfCached && knownLocation) {
        const isFresh = isLocationCacheFresh(knownLocation, maxCachedAgeMs);
        const canRefreshWithoutPrompt = permissionState === 'granted';

        if (isFresh || !canRefreshWithoutPrompt) {
            const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
            return applyUserLocation(knownLocation, tooltipData, false);
        }
    }

    if (!navigator.geolocation) {
        if (!knownLocation) return null;
        const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
        return applyUserLocation(knownLocation, tooltipData, false);
    }

    return new Promise(resolve => {
        _watchPrecisePosition({
            timeoutMs: 10000,
            onDone: async pos => {
                const { latitude, longitude, accuracy } = pos.coords;
                const latNum = Number(latitude);
                const lonNum = Number(longitude);
                const accNum = Number(accuracy);
                const unusable = !_isInsideAmba(latNum, lonNum)
                    || (Number.isFinite(accNum) && accNum > LOCATION_GPS_MAX_USABLE_ACCURACY_M);
                if (unusable && knownLocation) {
                    const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
                    const restored = await applyUserLocation(knownLocation, tooltipData, false);
                    resolve(restored);
                    return;
                }
                const liveLocation = {
                    lat: latNum,
                    lon: lonNum,
                    timestamp: Date.now()
                };

                const resolvedLocation = await applyUserLocation(liveLocation, pos, true);
                resolve(resolvedLocation);
            },
            onError: async (err) => {
                console.warn('Geolocation error', err);

                if (knownLocation) {
                    const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
                    const restored = await applyUserLocation(knownLocation, tooltipData, false);
                    resolve(restored);
                    return;
                }

                resolve(null);
            }
        });
    });
}

// --- Location prompt flow ---
// Tarjeta no bloqueante sobre el mapa: el usuario marca su posición (GPS, toque/clic en el mapa o
// arrastrando el pin) y la confirma. Cada apertura es una "sesión": los callbacks de GPS de sesiones
// viejas se ignoran, y cada pedido de GPS tiene su propio watchdog para que la UI nunca quede trabada
// si el navegador no responde (p. ej. el cartel de permiso queda sin contestar).

const LOCATION_PROMPT_GPS_TIMEOUT_MS = 12000;
const LOCATION_PROMPT_GPS_WATCHDOG_MS = LOCATION_PROMPT_GPS_TIMEOUT_MS + 3000;
const LOCATION_PROMPT_PICK_ZOOM = 16;
const LOCATION_PROMPT_COPY = {
    initial: { title: '¿Dónde estás?', subtitle: 'Así te mostramos el transporte que tenés cerca.' },
    relocate: { title: 'Cambiar tu ubicación', subtitle: 'Elegí el nuevo punto en el mapa y confirmalo.' }
};

const _locationPrompt = {
    session: 0,
    mode: 'initial',
    marker: null,
    accuracyCircle: null,
    picked: null,
    accuracy: null,
    manual: false, // el usuario tocó o arrastró: un GPS automático tardío no lo pisa
    mapHandler: null,
    resolve: null,
    returnFocus: null,
    restoreSheetState: null,
    gpsToken: 0,
    gpsWatchdog: null,
    gpsCancel: null,
    gpsLoading: false,
    gpsTried: false
};

function _lpEl(suffix) {
    return document.getElementById(`location-prompt-${suffix}`);
}

function _lpIsTouch() {
    return !globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches;
}

// "Tocá el mapa" en pantallas táctiles, "Hacé clic en el mapa" con mouse.
function _lpMapAction(capitalized = true) {
    const text = _lpIsTouch() ? 'tocá el mapa' : 'hacé clic en el mapa';
    return capitalized ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function _formatLocationAccuracy(meters) {
    if (!Number.isFinite(meters)) return '';
    return meters < 1000 ? `${Math.max(1, Math.round(meters))} m` : `${(meters / 1000).toFixed(1)} km`;
}

function _getLocationPromptFocusables() {
    const modal = _lpEl('modal');
    if (!modal) return [];
    return Array.from(modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter(el => !el.disabled && el.getClientRects().length > 0);
}

function _isLocationPromptVisible() {
    const overlay = _lpEl('overlay');
    return !!overlay && !overlay.classList.contains('hidden');
}

function _setLocationPromptMessage(text, tone = 'info') {
    const el = _lpEl('text');
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
}

// Refleja el estado interno en la tarjeta (pasos, botones, coordenadas). Idempotente.
function _syncLocationPromptUI() {
    const state = _locationPrompt;
    const hasPin = !!state.picked;
    const modal = _lpEl('modal');
    if (modal) {
        modal.dataset.state = hasPin ? 'picked' : (state.gpsLoading ? 'locating' : 'waiting');
        modal.dataset.mode = state.mode;
    }

    const confirmBtn = _lpEl('confirm');
    if (confirmBtn) confirmBtn.disabled = !hasPin;

    const gpsBtn = _lpEl('gps');
    if (gpsBtn) {
        gpsBtn.classList.toggle('is-loading', state.gpsLoading);
        gpsBtn.setAttribute('aria-busy', String(state.gpsLoading));
    }
    const gpsLabel = _lpEl('gps-label');
    if (gpsLabel) {
        gpsLabel.textContent = state.gpsLoading ? 'Buscando…' : (state.gpsTried ? 'Reintentar GPS' : 'Usar mi GPS');
    }

    const coordsEl = _lpEl('coords');
    if (coordsEl) {
        if (hasPin) {
            const accuracy = _formatLocationAccuracy(state.accuracy);
            coordsEl.textContent = `${state.picked.lat.toFixed(5)}, ${state.picked.lon.toFixed(5)}${accuracy ? ` · precisión ±${accuracy}` : ''}`;
            coordsEl.hidden = false;
        } else {
            coordsEl.textContent = '';
            coordsEl.hidden = true;
        }
    }

    const stepStatus = {
        1: hasPin ? 'done' : 'current',
        2: !hasPin ? 'todo' : (state.manual ? 'done' : 'current'),
        3: hasPin ? 'current' : 'todo'
    };
    modal?.querySelectorAll('[data-step]').forEach(step => {
        const status = stepStatus[step.dataset.step] || 'todo';
        step.dataset.status = status;
        if (status === 'current') step.setAttribute('aria-current', 'step');
        else step.removeAttribute('aria-current');
    });
}

function _showLocationPromptOverlay(show) {
    const overlay = _lpEl('overlay');
    if (!overlay) return;
    const wasVisible = _isLocationPromptVisible();
    overlay.inert = !show;
    if (show) {
        overlay.classList.remove('hidden');
        if (!wasVisible) _lpEl('modal')?.focus({ preventScroll: true });
        return;
    }
    overlay.classList.add('hidden');
    if (!wasVisible) return;
    const returnTo = _locationPrompt.returnFocus;
    _locationPrompt.returnFocus = null;
    const active = document.activeElement;
    // Solo se mueve el foco si quedó dentro de la tarjeta (o se perdió): no se le roba a quien ya siguió.
    if (active && active !== document.body && !overlay.contains(active)) return;
    if (returnTo?.isConnected && returnTo.getClientRects().length > 0 && !returnTo.closest('[inert]')) {
        returnTo.focus({ preventScroll: true });
    } else if (typeof focusAppHome === 'function') {
        focusAppHome();
    }
}

function _trapLocationPromptTab(e) {
    const focusables = _getLocationPromptFocusables();
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables.at(-1);
    const modal = _lpEl('modal');
    const active = document.activeElement;
    if (!modal?.contains(active) || active === modal) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
    }
}

// Centra el punto en la parte del mapa que queda libre entre la tarjeta (arriba) y la hoja (abajo).
function _centerMapOnPick(lat, lon, zoom = LOCATION_PROMPT_PICK_ZOOM) {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    try {
        const targetZoom = Math.max(map.getZoom?.() || 0, zoom);
        const bottomInset = (typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets().bottom : 0) || 0;
        let topInset = 0;
        const modal = _lpEl('modal');
        if (modal && _isLocationPromptVisible()) {
            const mapTop = map.getContainer().getBoundingClientRect().top;
            topInset = Math.max(0, modal.getBoundingClientRect().bottom - mapTop);
        }
        const point = map.project(L.latLng(lat, lon), targetZoom).add([0, (bottomInset - topInset) / 2]);
        moveMapTo(map, map.unproject(point, targetZoom), targetZoom, { animate: true, duration: 0.8 });
    } catch (err) {
        console.warn('Location prompt: no se pudo centrar el mapa', err);
    }
}

function _updatePickAccuracyCircle(lat, lon, accuracy) {
    const shouldShow = map && Number.isFinite(accuracy) && accuracy >= 15 && accuracy <= 3000;
    if (!shouldShow) {
        if (_locationPrompt.accuracyCircle) map?.removeLayer(_locationPrompt.accuracyCircle);
        _locationPrompt.accuracyCircle = null;
        return;
    }
    if (_locationPrompt.accuracyCircle) {
        _locationPrompt.accuracyCircle.setLatLng([lat, lon]).setRadius(accuracy);
        return;
    }
    _locationPrompt.accuracyCircle = L.circle([lat, lon], {
        radius: accuracy,
        interactive: false,
        className: 'location-pick-accuracy',
        color: '#6366f1',
        weight: 1,
        opacity: 0.6,
        fillColor: '#6366f1',
        fillOpacity: 0.12
    }).addTo(map);
}

function _placePickMarker(lat, lon, { accuracy = null, manual = false } = {}) {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (_locationPrompt.marker) {
        _locationPrompt.marker.setLatLng([lat, lon]);
    } else {
        const marker = L.marker([lat, lon], {
            draggable: true,
            autoPan: true,
            keyboard: true,
            zIndexOffset: 1000,
            title: 'Tu ubicación: arrastrá para ajustar',
            alt: 'Pin de tu ubicación',
            icon: L.divIcon({
                className: 'location-pick-marker',
                html: '<div class="location-pick-pin"><span class="location-pick-pin-head"></span></div><span class="location-pick-pin-shadow"></span>',
                iconSize: [40, 48],
                iconAnchor: [20, 42]
            })
        }).addTo(map);

        marker.on('dragstart', () => {
            marker.getElement()?.classList.add('is-dragging');
            _cancelPromptGPS();
        });
        marker.on('dragend', () => {
            marker.getElement()?.classList.remove('is-dragging');
            const pos = marker.getLatLng();
            _placePickMarker(pos.lat, pos.lng, { manual: true });
            _setLocationPromptMessage('¡Listo! Si el pin está bien, confirmá tu ubicación.', 'success');
        });
        _locationPrompt.marker = marker;
    }

    _locationPrompt.picked = { lat, lon };
    _locationPrompt.accuracy = Number.isFinite(accuracy) ? accuracy : null;
    if (manual) _locationPrompt.manual = true;
    _updatePickAccuracyCircle(lat, lon, _locationPrompt.accuracy);
    _syncLocationPromptUI();
}

function _removePickMarker() {
    if (_locationPrompt.marker) map?.removeLayer(_locationPrompt.marker);
    if (_locationPrompt.accuracyCircle) map?.removeLayer(_locationPrompt.accuracyCircle);
    _locationPrompt.marker = null;
    _locationPrompt.accuracyCircle = null;
    _locationPrompt.picked = null;
    _locationPrompt.accuracy = null;
}

function _enableMapPick() {
    if (_locationPrompt.mapHandler || !map) return;
    _locationPrompt.mapHandler = (e) => {
        if (!_isLocationPromptVisible()) return;
        _cancelPromptGPS();
        _placePickMarker(e.latlng.lat, e.latlng.lng, { manual: true });
        _setLocationPromptMessage('Marcaste tu ubicación. Podés arrastrar el pin para ajustarla o confirmarla.', 'success');
    };
    map.on('click', _locationPrompt.mapHandler);
}

function _disableMapPick() {
    if (_locationPrompt.mapHandler && map) map.off('click', _locationPrompt.mapHandler);
    _locationPrompt.mapHandler = null;
}

// Invalida el pedido de GPS en curso (su callback se ignora) y libera el botón.
function _cancelPromptGPS() {
    _locationPrompt.gpsToken += 1;
    clearTimeout(_locationPrompt.gpsWatchdog);
    _locationPrompt.gpsWatchdog = null;
    if (typeof _locationPrompt.gpsCancel === 'function') {
        try { _locationPrompt.gpsCancel(); } catch {}
    }
    _locationPrompt.gpsCancel = null;
    if (_locationPrompt.gpsLoading) {
        _locationPrompt.gpsLoading = false;
        _syncLocationPromptUI();
    }
}

function _describeLocationError(err, hasPin) {
    if (hasPin) {
        return err?.code === 1
            ? 'No tenemos permiso para usar el GPS. Podés arrastrar el pin hasta donde estás y confirmar.'
            : 'No pudimos actualizar con el GPS. Podés arrastrar el pin hasta donde estás y confirmar.';
    }
    if (err?.code === 1) return `No tenemos permiso para usar tu ubicación. Activalo en el navegador o ${_lpMapAction(false)} para marcarla.`;
    if (err?.code === 3) return `El GPS está tardando demasiado. Reintentá o ${_lpMapAction(false)} para marcar dónde estás.`;
    return `No pudimos detectar tu ubicación. ${_lpMapAction()} para marcar dónde estás.`;
}

function _requestPromptGPS({ auto = false } = {}) {
    if (_locationPrompt.gpsLoading) return; // ya hay uno en curso: el botón no "rebota"
    if (!navigator.geolocation) {
        _locationPrompt.gpsTried = true;
        _setLocationPromptMessage(`Tu dispositivo no permite usar el GPS. ${_lpMapAction()} para marcar dónde estás.`, 'warning');
        _syncLocationPromptUI();
        return;
    }

    const session = _locationPrompt.session;
    const token = ++_locationPrompt.gpsToken;
    _locationPrompt.gpsLoading = true;
    _locationPrompt.gpsTried = true;
    _setLocationPromptMessage(
        auto && _locationPrompt.picked
            ? 'Mostramos tu última ubicación guardada mientras buscamos una más precisa…'
            : `Buscando tu ubicación… También podés ${_lpMapAction(false)}.`,
        'info'
    );
    _syncLocationPromptUI();

    const isCurrent = () => session === _locationPrompt.session && token === _locationPrompt.gpsToken;
    const finish = () => {
        clearTimeout(_locationPrompt.gpsWatchdog);
        _locationPrompt.gpsWatchdog = null;
        _locationPrompt.gpsCancel = null;
        _locationPrompt.gpsLoading = false;
    };

    const getPickZoomForAccuracy = (accuracy) => {
        if (!Number.isFinite(accuracy) || accuracy <= 150) return LOCATION_PROMPT_PICK_ZOOM;
        if (accuracy <= 600) return 15;
        if (accuracy <= LOCATION_GPS_MAX_USABLE_ACCURACY_M) return 14;
        return 13;
    };

    const onUpdate = (pos) => {
        if (!isCurrent() || (auto && _locationPrompt.manual)) return;
        const latitude = Number(pos?.coords?.latitude);
        const longitude = Number(pos?.coords?.longitude);
        const accuracy = Number(pos?.coords?.accuracy);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
        if (!_isInsideAmba(latitude, longitude)) return;
        // Si la lectura es demasiado imprecisa (> 2 km, típica de IP/antena), esperamos unos segundos antes de fijarla.
        if (Number.isFinite(accuracy) && accuracy > LOCATION_GPS_MAX_USABLE_ACCURACY_M) {
            _setLocationPromptMessage(
                `Señal muy aproximada (±${_formatLocationAccuracy(accuracy)}). Buscando mejor precisión… también podés ${_lpMapAction(false)}.`,
                'info'
            );
            return;
        }
        _locationPrompt.manual = false;
        _placePickMarker(latitude, longitude, { accuracy });
        _centerMapOnPick(latitude, longitude, getPickZoomForAccuracy(accuracy));
        if (Number.isFinite(accuracy) && accuracy > LOCATION_GPS_DESIRED_ACCURACY_M) {
            _setLocationPromptMessage(
                `Afinando tu ubicación (±${_formatLocationAccuracy(accuracy)})… También podés arrastrar el pin.`,
                'info'
            );
        }
    };

    const onSuccess = (pos) => {
        if (!isCurrent()) return;
        finish();
        const latitude = Number(pos?.coords?.latitude);
        const longitude = Number(pos?.coords?.longitude);
        const accuracy = Number(pos?.coords?.accuracy);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || (auto && _locationPrompt.manual)) {
            _syncLocationPromptUI();
            return;
        }
        if (!_isInsideAmba(latitude, longitude)) {
            // Nunca teletransportar el pin fuera de AMBA por una IP mal geolocalizada.
            if (!_locationPrompt.picked) {
                const center = (typeof getVisibleViewCenter === 'function' ? getVisibleViewCenter() : null) || map?.getCenter?.();
                if (center) _placePickMarker(center.lat, center.lng);
            }
            _setLocationPromptMessage(
                `Tu dispositivo devolvió una ubicación fuera de AMBA. Arrastrá el pin o ${_lpMapAction(false)} para marcar dónde estás.`,
                'warning'
            );
            _syncLocationPromptUI();
            return;
        }
        _locationPrompt.manual = false;
        _placePickMarker(latitude, longitude, { accuracy });
        _centerMapOnPick(latitude, longitude, getPickZoomForAccuracy(accuracy));
        const precise = !Number.isFinite(accuracy) || accuracy <= 150;
        _setLocationPromptMessage(
            precise
                ? '¡Te encontramos! Revisá que el pin esté bien y confirmá.'
                : `Ubicación aproximada (±${_formatLocationAccuracy(accuracy)}). Arrastrá el pin o ${_lpMapAction(false)} para corregirla.`,
            precise ? 'success' : 'warning'
        );
        // Teclado: si el usuario pidió el GPS desde la tarjeta, el siguiente paso natural es confirmar.
        const modal = _lpEl('modal');
        if (!auto && modal?.contains(document.activeElement)) _lpEl('confirm')?.focus({ preventScroll: true });
    };

    const onError = (err) => {
        if (!isCurrent()) return;
        finish();
        if (err?.code !== 1) console.warn('Location prompt GPS error', err);
        _setLocationPromptMessage(_describeLocationError(err, !!_locationPrompt.picked), 'warning');
        _syncLocationPromptUI();
    };

    // El timeout de la API no corre mientras el cartel de permiso está abierto: watchdog propio.
    _locationPrompt.gpsWatchdog = setTimeout(() => {
        if (typeof _locationPrompt.gpsCancel === 'function') {
            try { _locationPrompt.gpsCancel(); } catch {}
        }
        onError({ code: 3 });
    }, LOCATION_PROMPT_GPS_WATCHDOG_MS);

    _locationPrompt.gpsCancel = _watchPrecisePosition({
        timeoutMs: LOCATION_PROMPT_GPS_TIMEOUT_MS,
        refineMs: LOCATION_GPS_REFINE_MS,
        desiredAccuracy: LOCATION_GPS_DESIRED_ACCURACY_M,
        onUpdate,
        onDone: onSuccess,
        onError
    });
}

function _isSheetLayout() {
    return globalThis.matchMedia?.('(max-width: 767px)')?.matches === true;
}

function _openLocationPrompt(mode) {
    const state = _locationPrompt;
    if (!_isLocationPromptVisible()) {
        const active = document.activeElement;
        state.returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
    }

    _cancelPromptGPS();
    state.session += 1;
    state.mode = LOCATION_PROMPT_COPY[mode] ? mode : 'initial';
    state.manual = false;
    state.gpsTried = false;
    _removePickMarker();

    const copy = LOCATION_PROMPT_COPY[state.mode];
    const titleEl = _lpEl('title');
    const subtitleEl = _lpEl('subtitle');
    if (titleEl) titleEl.textContent = copy.title;
    if (subtitleEl) subtitleEl.textContent = copy.subtitle;

    try { if (typeof closeAppMenu === 'function') closeAppMenu(); } catch {}
    try { map?.closePopup?.(); } catch {}

    // Mobile: se baja la hoja para dejar mapa libre donde marcar; al cerrar vuelve como estaba.
    if (_isSheetLayout() && typeof getSheetState === 'function' && typeof setSheetState === 'function') {
        const current = getSheetState();
        if (current && current !== 'peek') {
            state.restoreSheetState = state.restoreSheetState || current;
            setSheetState('peek', { silent: true });
        }
    }

    document.body.classList.add('is-picking-location');
    _enableMapPick();
    _syncLocationPromptUI();
    _showLocationPromptOverlay(true);
    try { createLucideIconsIn(_lpEl('modal')); } catch {}
}

function _cleanupLocationPrompt() {
    const state = _locationPrompt;
    _cancelPromptGPS();
    state.session += 1;
    _disableMapPick();
    _removePickMarker();
    state.manual = false;
    state.gpsTried = false;
    document.body.classList.remove('is-picking-location');
    _syncLocationPromptUI();
    _showLocationPromptOverlay(false);

    const restore = state.restoreSheetState;
    state.restoreSheetState = null;
    if (restore && _isSheetLayout() && typeof getSheetState === 'function' && getSheetState() === 'peek') {
        try { setSheetState(restore, { silent: true }); } catch {}
    }
}

function _settleLocationPrompt(value) {
    const resolve = _locationPrompt.resolve;
    _locationPrompt.resolve = null;
    if (resolve) resolve(value);
}

function locationPromptUseGPS() {
    _requestPromptGPS({ auto: false });
}

function locationPromptConfirm() {
    const picked = _locationPrompt.picked;
    if (!picked) {
        _setLocationPromptMessage(`Primero marcá tu ubicación: usá el GPS o ${_lpMapAction(false)}.`, 'warning');
        return;
    }

    const location = { lat: picked.lat, lon: picked.lon, timestamp: Date.now() };

    // Primero se cierra la tarjeta: aunque algo de lo siguiente falle, nunca queda colgada.
    _cleanupLocationPrompt();

    try {
        globalThis.cache.userLocation = location;
        persistUserLocation(location);
        drawUserMarker(location.lat, location.lon);
        moveMapTo(map, getVisibleMapCenter([location.lat, location.lon], 15), 15, { animate: true, duration: 1.05, easeLinearity: 0.15 });
    } catch (err) {
        console.warn('Location prompt: error aplicando la ubicación', err);
    }

    try { if (typeof announce === 'function') announce('Ubicación confirmada'); } catch {}

    try {
        if (typeof activateNearbyFromLocation === 'function') {
            Promise.resolve(activateNearbyFromLocation()).catch(() => {});
        }
    } catch {}

    _settleLocationPrompt(location);
}

function locationPromptDismiss() {
    _cleanupLocationPrompt();
    _settleLocationPrompt(null);
}

function startRelocateUser() {
    // Ya abierta (p. ej. el prompt inicial): no se reinicia, solo se lleva el foco a la tarjeta.
    if (_isLocationPromptVisible()) {
        _lpEl('modal')?.focus({ preventScroll: true });
        return;
    }

    _openLocationPrompt('relocate');

    const known = getKnownUserLocation();
    if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
        _placePickMarker(known.lat, known.lon);
        _centerMapOnPick(known.lat, known.lon, 15);
    } else {
        const center = (typeof getVisibleViewCenter === 'function' ? getVisibleViewCenter() : null) || map?.getCenter?.();
        if (center) _placePickMarker(center.lat, center.lng);
    }
    _setLocationPromptMessage(`${_lpMapAction()} o arrastrá el pin hasta tu nueva ubicación, y confirmá.`, 'info');
}

function showLocationPrompt() {
    const knownLocation = getKnownUserLocation();
    if (knownLocation && isLocationCacheFresh(knownLocation)) {
        return locateUser({ skipPromptIfCached: true })
            .catch(() => null)
            .then(() => knownLocation);
    }

    return new Promise((resolve) => {
        // Una promesa anterior sin responder se da por omitida: nunca quedan dos esperando.
        _settleLocationPrompt(null);
        _locationPrompt.resolve = resolve;

        // La tarjeta aparece enseguida (antes se esperaba al GPS y parecía colgada).
        _openLocationPrompt('initial');

        if (knownLocation && Number.isFinite(knownLocation.lat) && Number.isFinite(knownLocation.lon)) {
            _placePickMarker(knownLocation.lat, knownLocation.lon);
            _centerMapOnPick(knownLocation.lat, knownLocation.lon, 15);
        }

        _requestPromptGPS({ auto: true });
    });
}

// Escape equivale a "Omitir por ahora"; Tab queda atrapado dentro de la tarjeta mientras está visible.
globalThis.addEventListener('keydown', (e) => {
    if (!_isLocationPromptVisible()) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        locationPromptDismiss();
    } else if (e.key === 'Tab') {
        _trapLocationPromptTab(e);
    }
});

globalThis.startRelocateUser = startRelocateUser;
globalThis._watchPrecisePosition = _watchPrecisePosition;

purgeExpiredStoredUserLocation();
