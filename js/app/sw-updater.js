// Registro y actualización automática del Service Worker (detección en primer plano, cooldown y banner).
const SW_UPDATE_MIN_INTERVAL_MS = 60 * 1000;
const SW_UPDATE_PERIODIC_MS = 30 * 60 * 1000;
const SW_RELOAD_COOLDOWN_MS = 15 * 1000;
const SW_RELOAD_STORAGE_KEY = 'radar-amba:sw-reloaded-at';

const swUpdateState = {
    registration: null,
    hadController: false,
    lastCheckAt: 0,
    reloading: false,
    pendingReloadOnVisible: false,
    periodicTimer: null,
    controllerChangeBound: false
};

function isUserActivelyTyping() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = (active.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!active.isContentEditable;
}

function canAutoReloadForSwUpdate(now = Date.now()) {
    try {
        const raw = globalThis.sessionStorage?.getItem(SW_RELOAD_STORAGE_KEY);
        const last = Number(raw);
        if (Number.isFinite(last) && last > 0 && (now - last) < SW_RELOAD_COOLDOWN_MS) return false;
    } catch {
        // sessionStorage bloqueado: permitimos la recarga protegida por swUpdateState.reloading.
    }
    return true;
}

function recordSwAutoReload(now = Date.now()) {
    try {
        globalThis.sessionStorage?.setItem(SW_RELOAD_STORAGE_KEY, String(now));
    } catch {
        // Ignorar si el almacenamiento de sesión no está disponible.
    }
}

function applyAppUpdateReload() {
    if (swUpdateState.reloading) return;
    const waiting = swUpdateState.registration?.waiting;
    if (waiting && typeof waiting.postMessage === 'function') {
        try {
            waiting.postMessage({ type: 'SKIP_WAITING' });
        } catch {
            // Continuamos con la recarga igualmente.
        }
    }
    swUpdateState.reloading = true;
    swUpdateState.pendingReloadOnVisible = false;
    recordSwAutoReload();
    globalThis.location.reload();
}

function handleSwControllerChange() {
    // Primera instalación del SW (sin controlador previo): la página ya cargó fresca de red.
    if (!swUpdateState.hadController) {
        swUpdateState.hadController = true;
        return;
    }
    if (swUpdateState.reloading) return;
    // Si la PWA está en segundo plano (iOS/Android), recargamos apenas el usuario vuelva a abrirla.
    if (document.hidden) {
        swUpdateState.pendingReloadOnVisible = true;
        return;
    }
    // Si está escribiendo en un campo o ya recargamos recién, mostramos aviso en vez de interrumpir.
    if (isUserActivelyTyping() || !canAutoReloadForSwUpdate()) {
        if (typeof reportAppUpdateAvailable === 'function') {
            reportAppUpdateAvailable(() => applyAppUpdateReload());
        }
        return;
    }
    applyAppUpdateReload();
}

function nudgeWaitingServiceWorker(registration) {
    const waiting = registration?.waiting;
    if (!waiting || !swUpdateState.hadController) return;
    if (typeof waiting.postMessage === 'function') {
        waiting.postMessage({ type: 'SKIP_WAITING' });
    }
}

function watchServiceWorkerRegistration(registration) {
    if (!registration) return;
    swUpdateState.registration = registration;
    nudgeWaitingServiceWorker(registration);
    registration.addEventListener?.('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener?.('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker?.controller) {
                nudgeWaitingServiceWorker(registration);
            }
        });
    });
}

async function checkForAppUpdate({ force = false } = {}) {
    const registration = swUpdateState.registration;
    if (!registration || typeof registration.update !== 'function') return false;
    if (typeof isAppOffline === 'function' && isAppOffline()) return false;
    const now = Date.now();
    if (!force && (now - swUpdateState.lastCheckAt) < SW_UPDATE_MIN_INTERVAL_MS) return false;
    swUpdateState.lastCheckAt = now;
    try {
        await registration.update();
        nudgeWaitingServiceWorker(registration);
        return true;
    } catch {
        return false;
    }
}

function setupServiceWorker() {
    const isSupportedOrigin = globalThis.location?.protocol === 'http:' || globalThis.location?.protocol === 'https:';
    if (!('serviceWorker' in navigator) || !isSupportedOrigin || !isFeatureEnabled('serviceWorker')) return null;

    swUpdateState.hadController = !!navigator.serviceWorker.controller;
    if (!swUpdateState.controllerChangeBound) {
        swUpdateState.controllerChangeBound = true;
        navigator.serviceWorker.addEventListener?.('controllerchange', handleSwControllerChange);
    }

    // Ruta y scope relativos: funciona en la raíz o bajo un subpath (GitHub Pages /<repo>/).
    // updateViaCache 'none': el chequeo de sw.js nuevo no usa el cache HTTP.
    return navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
        .then(registration => {
            watchServiceWorkerRegistration(registration);
            swUpdateState.lastCheckAt = Date.now();
            if (swUpdateState.hadController) {
                checkForAppUpdate({ force: true });
            }
            if (!swUpdateState.periodicTimer) {
                swUpdateState.periodicTimer = setInterval(() => {
                    if (!document.hidden) checkForAppUpdate();
                }, SW_UPDATE_PERIODIC_MS);
            }
            return registration;
        })
        .catch(err => {
            console.log('SW setup skipped:', err);
            return null;
        });
}

Object.assign(globalThis, { isUserActivelyTyping, canAutoReloadForSwUpdate, recordSwAutoReload, applyAppUpdateReload, handleSwControllerChange, nudgeWaitingServiceWorker, watchServiceWorkerRegistration, checkForAppUpdate, setupServiceWorker, SW_UPDATE_MIN_INTERVAL_MS, SW_UPDATE_PERIODIC_MS, SW_RELOAD_COOLDOWN_MS, SW_RELOAD_STORAGE_KEY, swUpdateState });
export { isUserActivelyTyping, canAutoReloadForSwUpdate, recordSwAutoReload, applyAppUpdateReload, handleSwControllerChange, nudgeWaitingServiceWorker, watchServiceWorkerRegistration, checkForAppUpdate, setupServiceWorker, SW_UPDATE_MIN_INTERVAL_MS, SW_UPDATE_PERIODIC_MS, SW_RELOAD_COOLDOWN_MS, SW_RELOAD_STORAGE_KEY, swUpdateState };
