// Geolocalización GPS/red, persistencia local de ubicación y marcador de usuario.
const USER_LOCATION_STORAGE_KEY = 'radaramba.user-location-v1';
const USER_LOCATION_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
// Privacidad: una ubicación guardada más vieja que esto se borra del localStorage.
const USER_LOCATION_STORAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function activateNearbyIfExploring() {
    if (globalThis.directionsState?.isOpen) return;
    if (typeof activateNearbyFromLocation === 'function') {
        Promise.resolve(activateNearbyFromLocation()).catch(() => {});
    }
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
            <button type="button" data-action="relocate-user" class="btn-reubicar-popup text-xs font-semibold px-2.5 py-1 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors">Cambiar ubicación</button>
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
            activateNearbyIfExploring();
        } catch {}
    });

    return userMarker;
}

function drawApproximateUserArea(lat, lon, accuracy = 800) {
    if (!userLayer || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    userLayer.clearLayers();
    const radius = Math.min(Math.max(Number(accuracy) || 500, 120), 2500);
    const halo = L.circle([lat, lon], {
        radius,
        color: '#4f46e5',
        weight: 1.5,
        opacity: 0.45,
        fillColor: '#6366f1',
        fillOpacity: 0.12,
        interactive: false
    }).addTo(userLayer);

    const approxMarker = L.marker([lat, lon], {
        draggable: true,
        autoPan: true,
        icon: L.divIcon({
            className: 'user-approx-location-icon',
            html: '<div class="user-approx-marker"><div class="user-person-pulse"></div><div class="user-approx-dot"></div></div>',
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        })
    }).addTo(userLayer);

    approxMarker.bindTooltip(
        '<div class="user-approx-hint">Ubicación aproximada · Arrastrá a tu ubicación</div>',
        {
            className: 'custom-tooltip',
            direction: 'top',
            offset: [0, -16],
            opacity: 1,
            permanent: true,
            interactive: false
        }
    );

    const accLabel = typeof _formatLocationAccuracy === 'function'
        ? _formatLocationAccuracy(accuracy)
        : (radius >= 1000 ? `${(radius / 1000).toFixed(1)} km` : `${Math.round(radius)} m`);
    approxMarker.bindPopup(`
        <div class="user-marker-popup p-1 text-center">
            <p class="font-bold text-xs text-slate-800 dark:text-white mb-1">Ubicación aproximada (±${accLabel})</p>
            <p class="text-[11px] text-slate-600 dark:text-slate-300 mb-2">Arrastrá el punto azul hasta tu ubicación exacta o tocalo para elegir en el mapa.</p>
            <button type="button" data-action="relocate-user" class="btn-reubicar-popup text-xs font-semibold px-2.5 py-1 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors">Marcar ubicación exacta</button>
        </div>
    `, { className: 'custom-popup', offset: [0, -12] });

    approxMarker.on('dragstart', () => {
        try { approxMarker.closeTooltip?.(); } catch {}
        try { approxMarker.closePopup?.(); } catch {}
        try { halo.remove?.(); } catch {}
    });

    approxMarker.on('dragend', () => {
        const pos = approxMarker.getLatLng();
        const payload = {
            lat: pos.lat,
            lon: pos.lng,
            timestamp: Date.now()
        };
        globalThis.cache.userLocation = payload;
        persistUserLocation(payload);
        drawUserMarker(pos.lat, pos.lng);
        if (typeof showToast === 'function') {
            showToast('Ubicación guardada', { id: 'geo-saved' });
        }
        if (typeof preloadServicesForLocation === 'function') {
            preloadServicesForLocation(payload);
        }
        try {
            activateNearbyIfExploring();
        } catch {}
    });

    return approxMarker;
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

        const label = typeof parsed?.label === 'string' ? parsed.label.trim().slice(0, 120) : '';
        return label ? { lat, lon, timestamp, label } : { lat, lon, timestamp };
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

    const label = typeof location?.label === 'string' ? location.label.trim().slice(0, 120) : '';
    const payload = {
        lat,
        lon,
        timestamp: Number(location?.timestamp || Date.now()),
        ...(label ? { label } : {})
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
        const label = typeof memory?.label === 'string' ? memory.label.trim().slice(0, 120) : '';
        return {
            lat: Number(memory.lat),
            lon: Number(memory.lon),
            timestamp: Number(memory.timestamp || Date.now()),
            ...(label ? { label } : {})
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
const LOCATION_GPS_AUTO_MAX_ACCURACY_M = 250;
const LOCATION_GPS_MAX_USABLE_ACCURACY_M = 5000;
const LOCATION_GPS_REFINE_MS = 2800;

function _isGeolocationContextSecure() {
    if (typeof globalThis.isSecureContext === 'boolean') return globalThis.isSecureContext;
    return true;
}

function _isInsideAmba(lat, lon) {
    if (typeof isInsideAmba === 'function') return isInsideAmba(lat, lon);
    return Number.isFinite(lat) && Number.isFinite(lon)
        && lat >= -35.2 && lat <= -34.1
        && lon >= -59.2 && lon <= -57.7;
}

function _isBetterPositionSample(candidate, currentBest) {
    if (!candidate) return false;
    if (!currentBest) return true;
    const candAcc = Number(candidate.coords?.accuracy);
    const bestAcc = Number(currentBest.coords?.accuracy);
    if (Number.isFinite(candAcc) && Number.isFinite(bestAcc)) return candAcc < bestAcc;
    return Number.isFinite(candAcc) && !Number.isFinite(bestAcc);
}

// Usa watchPosition para afinar la primera lectura: si llega una posición precisa (<= 65 m)
// resuelve enseguida; si la primera es aproximada (Wi-Fi/antena), espera unos segundos quedándose
// con la de menor error. Si alta precisión falla o vence (típico en escritorio o interiores),
// reintenta automáticamente con ubicación por red (enableHighAccuracy: false).
function _watchPrecisePosition({
    timeoutMs = 12000,
    refineMs = LOCATION_GPS_REFINE_MS,
    desiredAccuracy = LOCATION_GPS_DESIRED_ACCURACY_M,
    onUpdate = null,
    onDone,
    onError
}) {
    if (!_isGeolocationContextSecure()) {
        onError?.({ code: 1, insecure: true });
        return () => {};
    }
    if (!navigator.geolocation) {
        onError?.({ code: 2 });
        return () => {};
    }

    let settled = false;
    let best = null;
    let watchId = null;
    let refineTimer = null;
    let hardTimer = null;
    let triedLowAccuracyFallback = false;

    const clearCurrentWatch = () => {
        if (watchId !== null && typeof navigator.geolocation.clearWatch === 'function') {
            try { navigator.geolocation.clearWatch(watchId); } catch {}
        }
        watchId = null;
    };

    const cleanup = () => {
        clearCurrentWatch();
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

        // Si ya venimos del fallback de baja precisión, aceptamos de inmediato sin esperar afinado GPS.
        if (triedLowAccuracyFallback || !Number.isFinite(accuracy) || accuracy <= desiredAccuracy) {
            finishWithBest();
            return;
        }

        if (!refineTimer) {
            refineTimer = setTimeout(finishWithBest, refineMs);
        }
    };

    const startLowAccuracyFallback = () => {
        if (settled || triedLowAccuracyFallback) return false;
        if (typeof navigator.geolocation.getCurrentPosition !== 'function') return false;
        triedLowAccuracyFallback = true;
        clearCurrentWatch();
        clearTimeout(hardTimer);
        const fallbackTimeout = Math.max(4000, Math.min(8000, timeoutMs));
        hardTimer = setTimeout(() => {
            if (best) finishWithBest();
            else handleError({ code: 3 });
        }, fallbackTimeout + 1500);
        try {
            navigator.geolocation.getCurrentPosition(handlePosition, handleError, {
                enableHighAccuracy: false,
                timeout: fallbackTimeout,
                maximumAge: 120000
            });
            return true;
        } catch {
            return false;
        }
    };

    const handleError = (err) => {
        if (settled) return;
        // Si ya tenemos una lectura previa y luego falla/vence una actualización, devolvemos la mejor.
        if (best && err?.code !== 1) {
            finishWithBest();
            return;
        }
        // En escritorio o interiores el GPS de alta precisión suele fallar (code 2) o vencer (code 3):
        // probamos una lectura por Wi-Fi/red antes de rendirnos.
        if (err?.code !== 1 && startLowAccuracyFallback()) {
            return;
        }
        settled = true;
        cleanup();
        onError?.(err);
    };

    const hasFallback = typeof navigator.geolocation.getCurrentPosition === 'function';
    const highAccTimeout = hasFallback ? Math.min(timeoutMs, 6500) : timeoutMs;

    hardTimer = setTimeout(() => {
        if (best) finishWithBest();
        else if (!startLowAccuracyFallback()) handleError({ code: 3 });
    }, highAccTimeout + 2000);

    // maximumAge: 0 en alta precisión evita que el navegador devuelva un fix viejo y grueso (±2 km) al instante.
    const geoOptions = { enableHighAccuracy: true, timeout: highAccTimeout, maximumAge: 0 };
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

// Toma una única lectura confiable de ubicación sin mover el mapa en lecturas intermedias.
// Devuelve { promise, cancel }. Al resolver, entrega { ok, lat, lon, accuracy, precision } o
// { ok: false, reason, accuracy }.
function acquireUserLocationOnce({
    auto = false,
    timeoutMs = 10000,
    refineMs = LOCATION_GPS_REFINE_MS,
    desiredAccuracy = LOCATION_GPS_DESIRED_ACCURACY_M,
    maxAcceptableAccuracy = auto ? LOCATION_GPS_AUTO_MAX_ACCURACY_M : LOCATION_GPS_MAX_USABLE_ACCURACY_M
} = {}) {
    if (!_isGeolocationContextSecure()) {
        return {
            promise: Promise.resolve({ ok: false, reason: 'insecure', accuracy: null }),
            cancel: () => {}
        };
    }
    if (!navigator?.geolocation) {
        return {
            promise: Promise.resolve({ ok: false, reason: 'unavailable', accuracy: null }),
            cancel: () => {}
        };
    }

    let cancelled = false;
    let stopWatch = () => {};
    let resolvePromise = () => {};

    const promise = new Promise(resolve => {
        resolvePromise = resolve;
        stopWatch = _watchPrecisePosition({
            timeoutMs,
            refineMs,
            desiredAccuracy,
            onUpdate: null,
            onDone: (pos) => {
                if (cancelled) return;
                const lat = Number(pos?.coords?.latitude);
                const lon = Number(pos?.coords?.longitude);
                const rawAcc = pos?.coords?.accuracy;
                const accuracy = Number.isFinite(Number(rawAcc)) ? Number(rawAcc) : null;

                if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
                    resolve({ ok: false, reason: 'unavailable', accuracy: null });
                    return;
                }
                if (!_isInsideAmba(lat, lon)) {
                    resolve({ ok: false, reason: 'outside-amba', accuracy });
                    return;
                }
                if (accuracy !== null && accuracy > maxAcceptableAccuracy) {
                    resolve({ ok: false, reason: 'imprecise', lat, lon, accuracy });
                    return;
                }
                const precision = (accuracy === null || accuracy <= 180) ? 'exact' : 'approximate';
                resolve({ ok: true, lat, lon, accuracy, precision });
            },
            onError: (err) => {
                if (cancelled) return;
                const reason = err?.insecure
                    ? 'insecure'
                    : (err?.code === 1 ? 'denied' : (err?.code === 3 ? 'timeout' : 'unavailable'));
                resolve({ ok: false, reason, accuracy: null });
            }
        });
    });

    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        try { stopWatch(); } catch {}
        resolvePromise({ ok: false, reason: 'cancelled', accuracy: null });
    };

    return { promise, cancel };
}

async function locateUser(options = {}) {
    if (!options.fromDirections
        && globalThis.directionsState?.isOpen
        && (globalThis.directionsState.step === 'origin' || !globalThis.directionsState.origin)
        && typeof setOriginToCurrentLocation === 'function') {
        setOriginToCurrentLocation();
        return null;
    }

    const {
        autoActivateNearby = !options.fromDirections,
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
            duration: 0.9,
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

    const locateBtn = document.getElementById('map-locate-fab');
    locateBtn?.classList.add('is-loading');
    const { promise } = acquireUserLocationOnce({
        auto: false,
        timeoutMs: 12000,
        maxAcceptableAccuracy: LOCATION_GPS_AUTO_MAX_ACCURACY_M
    });
    let result;
    try {
        result = await promise;
    } finally {
        locateBtn?.classList.remove('is-loading');
    }
    if (!result.ok) {
        if (result.reason === 'imprecise' && Number.isFinite(result.lat) && Number.isFinite(result.lon) && map) {
            try {
                moveMapTo(map, getVisibleMapCenter([result.lat, result.lon], 14), 14, { animate: true, duration: 0.8 });
            } catch {}
        }
        if (typeof showToast === 'function') {
            if (result.reason === 'insecure') {
                showToast('El GPS requiere abrir la app por HTTPS o localhost.', { id: 'geo-warn' });
            } else if (result.reason === 'imprecise') {
                showToast(`Ubicación aproximada (±${_formatLocationAccuracy(result.accuracy)}). Marcá tu punto exacto en el mapa.`, { id: 'geo-warn' });
            } else if (result.reason === 'denied') {
                showToast('Sin permiso de ubicación. Activalo en el navegador o marcá tu punto en el mapa.', { id: 'geo-warn' });
            } else if (result.reason === 'outside-amba') {
                showToast('Tu ubicación aparece fuera del AMBA. Marcá un punto en el mapa.', { id: 'geo-warn' });
            } else if (result.reason === 'timeout') {
                showToast('El GPS tardó demasiado en responder. Reintentá o marcá tu ubicación en el mapa.', { id: 'geo-warn' });
            } else {
                showToast('No pudimos obtener tu ubicación GPS. Activá la ubicación del dispositivo o marcá en el mapa.', { id: 'geo-warn' });
            }
        }
        if (knownLocation) {
            const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
            return applyUserLocation(knownLocation, tooltipData, false);
        }
        if (!options.skipRelocatePrompt && (result.reason === 'imprecise' || result.reason === 'denied' || result.reason === 'timeout' || result.reason === 'unavailable')
            && typeof startRelocateUser === 'function') {
            startRelocateUser();
        }
        return null;
    }

    const liveLocation = {
        lat: result.lat,
        lon: result.lon,
        timestamp: Date.now()
    };
    const pos = { coords: { latitude: result.lat, longitude: result.lon, accuracy: result.accuracy } };
    return applyUserLocation(liveLocation, pos, true);
}

globalThis._watchPrecisePosition = _watchPrecisePosition;
globalThis.acquireUserLocationOnce = acquireUserLocationOnce;
purgeExpiredStoredUserLocation();

Object.assign(globalThis, { activateNearbyIfExploring, buildUserLocationTooltip, drawUserMarker, drawApproximateUserArea, readStoredUserLocation, purgeExpiredStoredUserLocation, persistUserLocation, getKnownUserLocation, isLocationCacheFresh, getGeolocationPermissionState, _isGeolocationContextSecure, _isInsideAmba, _isBetterPositionSample, _watchPrecisePosition, acquireUserLocationOnce, locateUser, USER_LOCATION_STORAGE_KEY, USER_LOCATION_CACHE_MAX_AGE_MS, USER_LOCATION_STORAGE_MAX_AGE_MS, LOCATION_GPS_DESIRED_ACCURACY_M, LOCATION_GPS_AUTO_MAX_ACCURACY_M, LOCATION_GPS_MAX_USABLE_ACCURACY_M, LOCATION_GPS_REFINE_MS });
export { activateNearbyIfExploring, buildUserLocationTooltip, drawUserMarker, drawApproximateUserArea, readStoredUserLocation, purgeExpiredStoredUserLocation, persistUserLocation, getKnownUserLocation, isLocationCacheFresh, getGeolocationPermissionState, _isGeolocationContextSecure, _isInsideAmba, _isBetterPositionSample, _watchPrecisePosition, acquireUserLocationOnce, locateUser, USER_LOCATION_STORAGE_KEY, USER_LOCATION_CACHE_MAX_AGE_MS, USER_LOCATION_STORAGE_MAX_AGE_MS, LOCATION_GPS_DESIRED_ACCURACY_M, LOCATION_GPS_AUTO_MAX_ACCURACY_M, LOCATION_GPS_MAX_USABLE_ACCURACY_M, LOCATION_GPS_REFINE_MS };
