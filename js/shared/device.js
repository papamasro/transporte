// Helpers de capacidades del dispositivo, viewport y movimiento seguro del mapa.

function prefersReducedMotion() {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

function isTouchDevice() {
    return globalThis.matchMedia?.('(pointer: coarse)')?.matches === true
        || (globalThis.navigator?.maxTouchPoints || 0) > 0;
}

function isMobileViewport() {
    return typeof globalThis.innerWidth === 'number' && globalThis.innerWidth < 768;
}

// flyTo anima un zoom/paneo largo: con "reducir movimiento" se salta directo a la vista.
function moveMapTo(targetMap, latLng, zoom, flyOptions = {}) {
    if (!targetMap) return;
    if (prefersReducedMotion() || typeof targetMap.flyTo !== 'function') {
        targetMap.setView(latLng, zoom, { animate: false });
        return;
    }
    targetMap.flyTo(latLng, zoom, flyOptions);
}

globalThis.prefersReducedMotion = prefersReducedMotion;
globalThis.isTouchDevice = isTouchDevice;
globalThis.isMobileViewport = isMobileViewport;
globalThis.moveMapTo = moveMapTo;

Object.assign(globalThis, { prefersReducedMotion, isTouchDevice, isMobileViewport, moveMapTo });
export { prefersReducedMotion, isTouchDevice, isMobileViewport, moveMapTo };
