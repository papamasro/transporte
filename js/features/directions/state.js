// Estado compartido del asistente inicial y Cómo llegar, preferencia de cuadras y helpers de viewport/encuadre.
// Asistente guiado: dónde estás -> qué querés hacer (cerca / en vivo / ir a un destino) -> a dónde vas -> cuánto caminás -> opciones -> recorrido.
const DIRECTIONS_STEPS = ['origin', 'intent', 'destination', 'walk', 'options', 'route'];
const DIRECTIONS_WIZARD_STEPS = ['origin', 'intent', 'destination', 'walk'];

const directionsState = {
    isOpen: false,
    step: 'origin', // 'origin' | 'intent' | 'destination' | 'walk' | 'options' | 'route'
    chosenIntent: null, // null | 'directions'
    origin: null, // { lat: number, lon: number, label: string, isUserLocation?: boolean, accuracy?: number }
    destination: null, // { lat: number, lon: number, label: string }
    routes: [],
    selectedRouteIndex: null,
    modeFilter: 'all', // 'all' | 'bus' | 'subte' | 'train' | 'bike' | 'walk'
    visibleCount: 8,
    comparedRouteIndices: new Set(),
    optionsOpen: false,
    activeField: null,
    mapPickField: null,
    mapPickHandler: null,
    mapInteractionCancelHandler: null,
    originGpsCancel: null,
    originGpsLoading: false,
    originAutoAttempted: false,
    originManualEdited: false,
    mapPickExplicit: false, // el usuario tocó "Elegir en el mapa": hoja abajo y aviso flotante
    autoAdvanceTimer: null,
    originStatus: { text: '', tone: 'info' },
    destStatus: { text: '', tone: 'info' },
    reverseAbort: { origin: null, destination: null },
    searchDebounceTimer: null,
    searchAbortController: null,
    searchRequestId: 0,
    lastSuggestions: [],
    isRouting: false,
    walkBlocks: 10, // cuadras máximas a caminar en total (origen + destino)
    timingRefreshTimer: null,
    cameraMode: 'boarding', // 'boarding' | 'buses' | 'full' | 'alighting'
    userMovedCamera: false,
    programmaticMoveUntil: 0,
    cameraGuardBound: false,
    pendingPreferredBranch: null
};

// ─── Máximo a caminar en total (en cuadras) ───────────────────────────────────
// Una cuadra ≈ 100 m en línea recta. El límite es la suma de todos los tramos a pie
// del viaje (ej. 20 cuadras pueden ser 12 para tomar el colectivo + 8 al bajar).
const WALK_BLOCK_OPTIONS = [5, 10, 20];
const WALK_BLOCK_LABELS = { 5: 'Poco', 10: 'Normal', 20: 'Bastante' };
const WALK_BLOCK_MAX_LEGACY = 30; // valores viejos guardados (15, 25, 30) se acercan a la opción más próxima
const WALK_BLOCK_DEFAULT = 10;
const WALK_BLOCK_METERS = 100;
const WALK_DETOUR_FACTOR = 1.25;
const WALK_BLOCKS_STORAGE_KEY = 'radaramba.walk-blocks-v1';

function normalizeWalkBlocks(value) {
    const blocks = Number(value);
    if (WALK_BLOCK_OPTIONS.includes(blocks)) return blocks;
    if (value === null || value === '' || !Number.isFinite(blocks) || blocks <= 0 || blocks > WALK_BLOCK_MAX_LEGACY) {
        return WALK_BLOCK_DEFAULT;
    }
    // En empate se queda con la opción más alta (quien eligió 15 prefería caminar más que 10).
    return WALK_BLOCK_OPTIONS.reduce((best, option) =>
        Math.abs(option - blocks) <= Math.abs(best - blocks) ? option : best, WALK_BLOCK_OPTIONS[0]);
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
    directionsState.liveOverlayLayer = null;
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

function getMapFitPadding(options = {}) {
    const maxZoom = Number.isFinite(Number(options?.maxZoom)) ? Number(options.maxZoom) : 16;
    const isMobile = isMobileSheetViewport();
    const camBar = typeof document !== 'undefined' ? document.getElementById?.('directions-camera-bar') : null;
    const hasCamBar = !!(camBar && !camBar.hidden);
    if (isMobile) {
        const insets = typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets() : { top: 0, bottom: 0 };
        const camExtra = hasCamBar ? 42 : 0;
        return {
            paddingTopLeft: [28, 18 + (insets.top || 0) + camExtra],
            paddingBottomRight: [28, 18 + (insets.bottom || 0)],
            maxZoom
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
        paddingTopLeft: [leftPad, hasCamBar ? 68 : 52],
        paddingBottomRight: [44, 44],
        maxZoom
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

Object.assign(globalThis, { normalizeWalkBlocks, readStoredWalkBlocks, writeStoredWalkBlocks, getMaxWalkRadiusMeters, getMaxWalkPathMeters, getRouteTotalWalkMeters, getDirectionsLayer, clearDirectionsMapOverlay, isMobileSheetViewport, isTouchPointer, mapTapVerb, getMapFitPadding, centerMapOnDirectionsPoint, DIRECTIONS_STEPS, DIRECTIONS_WIZARD_STEPS, directionsState, WALK_BLOCK_OPTIONS, WALK_BLOCK_LABELS, WALK_BLOCK_MAX_LEGACY, WALK_BLOCK_DEFAULT, WALK_BLOCK_METERS, WALK_DETOUR_FACTOR, WALK_BLOCKS_STORAGE_KEY, SUBTE_FALLBACK_COLORS, TRAIN_FALLBACK_COLORS, SUBTE_TRANSFER_HUBS });
export { normalizeWalkBlocks, readStoredWalkBlocks, writeStoredWalkBlocks, getMaxWalkRadiusMeters, getMaxWalkPathMeters, getRouteTotalWalkMeters, getDirectionsLayer, clearDirectionsMapOverlay, isMobileSheetViewport, isTouchPointer, mapTapVerb, getMapFitPadding, centerMapOnDirectionsPoint, DIRECTIONS_STEPS, DIRECTIONS_WIZARD_STEPS, directionsState, WALK_BLOCK_OPTIONS, WALK_BLOCK_LABELS, WALK_BLOCK_MAX_LEGACY, WALK_BLOCK_DEFAULT, WALK_BLOCK_METERS, WALK_DETOUR_FACTOR, WALK_BLOCKS_STORAGE_KEY, SUBTE_FALLBACK_COLORS, TRAIN_FALLBACK_COLORS, SUBTE_TRANSFER_HUBS };
