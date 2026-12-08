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
    if (typeof formatLocationAccuracy === 'function' && formatLocationAccuracy !== _formatLocationAccuracy) {
        return formatLocationAccuracy(meters);
    }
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
    if (err?.insecure) {
        return 'El navegador bloquea el GPS sin HTTPS. Abrí la app por HTTPS o localhost, o marcá tu punto en el mapa.';
    }
    if (hasPin) {
        return err?.code === 1
            ? 'No tenemos permiso para usar el GPS. Podés arrastrar el pin hasta donde estás y confirmar.'
            : 'No pudimos actualizar con el GPS. Podés arrastrar el pin hasta donde estás y confirmar.';
    }
    if (err?.code === 1) return `No tenemos permiso para usar tu ubicación. Activalo en el navegador o ${_lpMapAction(false)} para marcarla.`;
    if (err?.code === 3) return `El GPS está tardando demasiado. Reintentá o ${_lpMapAction(false)} para marcar dónde estás.`;
    return `No pudimos detectar tu ubicación. Verificá que la ubicación del dispositivo esté activa o ${_lpMapAction(false)}.`;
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

    // No movemos el mapa ni ponemos pins en lecturas intermedias: esperamos una única mejor posición.
    const onUpdate = null;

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
            _setLocationPromptMessage(
                `Tu dispositivo devolvió una ubicación fuera de AMBA. ${_lpMapAction()} para marcar dónde estás.`,
                'warning'
            );
            _syncLocationPromptUI();
            return;
        }
        const maxAllowed = auto ? LOCATION_GPS_AUTO_MAX_ACCURACY_M : LOCATION_GPS_MAX_USABLE_ACCURACY_M;
        if (Number.isFinite(accuracy) && accuracy > maxAllowed) {
            _setLocationPromptMessage(
                `La señal GPS es muy aproximada (±${_formatLocationAccuracy(accuracy)}). ${_lpMapAction()} para marcar tu esquina exacta.`,
                'warning'
            );
            _syncLocationPromptUI();
            return;
        }
        _locationPrompt.manual = false;
        _placePickMarker(latitude, longitude, { accuracy });
        _centerMapOnPick(latitude, longitude, getPickZoomForAccuracy(accuracy));
        const precise = !Number.isFinite(accuracy) || accuracy <= 180;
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
        if (globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
            Promise.resolve(refreshNearbyTransport({ silent: true })).catch(() => {});
        }
    } catch {}

    _settleLocationPrompt(location);
}

function locationPromptDismiss() {
    _cleanupLocationPrompt();
    _settleLocationPrompt(null);
}

function startRelocateUser() {
    if (globalThis.directionsState?.isOpen && typeof goToDirectionsStep === 'function') {
        goToDirectionsStep('origin');
        if (typeof startDirectionsMapPick === 'function') startDirectionsMapPick('origin');
        return;
    }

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
globalThis.formatLocationAccuracy = _formatLocationAccuracy;

Object.assign(globalThis, { _lpEl, _lpIsTouch, _lpMapAction, _formatLocationAccuracy, _getLocationPromptFocusables, _isLocationPromptVisible, _setLocationPromptMessage, _syncLocationPromptUI, _showLocationPromptOverlay, _trapLocationPromptTab, _centerMapOnPick, _updatePickAccuracyCircle, _placePickMarker, _removePickMarker, _enableMapPick, _disableMapPick, _cancelPromptGPS, _describeLocationError, _requestPromptGPS, _isSheetLayout, _openLocationPrompt, _cleanupLocationPrompt, _settleLocationPrompt, locationPromptUseGPS, locationPromptConfirm, locationPromptDismiss, startRelocateUser, showLocationPrompt, LOCATION_PROMPT_GPS_TIMEOUT_MS, LOCATION_PROMPT_GPS_WATCHDOG_MS, LOCATION_PROMPT_PICK_ZOOM, LOCATION_PROMPT_COPY, _locationPrompt });
export { _lpEl, _lpIsTouch, _lpMapAction, _formatLocationAccuracy, _getLocationPromptFocusables, _isLocationPromptVisible, _setLocationPromptMessage, _syncLocationPromptUI, _showLocationPromptOverlay, _trapLocationPromptTab, _centerMapOnPick, _updatePickAccuracyCircle, _placePickMarker, _removePickMarker, _enableMapPick, _disableMapPick, _cancelPromptGPS, _describeLocationError, _requestPromptGPS, _isSheetLayout, _openLocationPrompt, _cleanupLocationPrompt, _settleLocationPrompt, locationPromptUseGPS, locationPromptConfirm, locationPromptDismiss, startRelocateUser, showLocationPrompt, LOCATION_PROMPT_GPS_TIMEOUT_MS, LOCATION_PROMPT_GPS_WATCHDOG_MS, LOCATION_PROMPT_PICK_ZOOM, LOCATION_PROMPT_COPY, _locationPrompt };
