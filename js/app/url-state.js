// Estado compartible en la URL (history.replaceState, sin recargar):
//   ?@=lat,lng,zoom   centro visible y zoom del mapa
//   &capa=subte|tren|ecobici|ninguna   capa única (formato anterior, se sigue aceptando)
//   &capas=colectivos,subte,tren,ecobici   combinación de capas activas
//   &q=60  (o &linea=60)   búsqueda confirmada
//   &est=subte:LineaA:A1   estación con el popup abierto
// Todo lo que llega por URL es no confiable: se valida contra listas y rangos, y la búsqueda pasa por
// los mismos caminos que lo escrito a mano (que escapan al dibujar).

const URL_STATE_WRITE_DEBOUNCE_MS = 500;
const URL_STATE_QUERY_MAX = 40;
const URL_STATE_LABEL_MAX = 80;
const URL_STATE_BRANCH_PATTERN = /^[\p{L}\p{N} _.-]{1,24}$/u;
const URL_STATE_WALK_BLOCKS = [5, 10, 20];
const URL_STATE_ZOOM_RANGE = [3, 19];
const URL_STATE_TYPE_ALIASES = {
    bus: 'bus', colectivo: 'bus', colectivos: 'bus',
    subte: 'subte',
    train: 'train', tren: 'train', trenes: 'train',
    bike: 'bike', bici: 'bike', ecobici: 'bike',
    none: 'none', ninguna: 'none'
};
const URL_STATE_TYPE_PARAMS = { subte: 'subte', train: 'tren', bike: 'ecobici', none: 'ninguna' };
const URL_STATE_MULTI_TYPE_PARAMS = { bus: 'colectivos', subte: 'subte', train: 'tren', bike: 'ecobici' };
const URL_STATE_STATION_TYPES = { subte: 'subte', tren: 'train', train: 'train', ecobici: 'bike', bike: 'bike' };
const URL_STATE_STATION_ID_PATTERN = /^[\p{L}\p{N} _.:,-]{1,64}$/u;

const urlState = {
    ready: false,
    writeTimer: 0,
    openStation: null,
    lastSearch: null
};

function parseShareView(value) {
    if (!value) return null;
    const parts = value.split(',').map(part => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some(part => !/^-?\d{1,3}(?:\.\d+)?$/.test(part))) return null;
    const [lat, lng] = parts.map(Number);
    const zoom = parts.length === 3 ? Number(parts[2]) : 15;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (zoom < URL_STATE_ZOOM_RANGE[0] || zoom > URL_STATE_ZOOM_RANGE[1]) return null;
    return { lat, lng, zoom: Math.round(zoom * 10) / 10 };
}

function cleanShareQuery(value) {
    if (typeof value !== 'string') return '';
    return value.replaceAll(/[\u0000-\u001f\u007f]/g, '').replaceAll(/\s+/g, ' ').trim().slice(0, URL_STATE_QUERY_MAX);
}

function parseShareStation(value) {
    if (typeof value !== 'string') return null;
    const separator = value.indexOf(':');
    if (separator <= 0) return null;
    const type = URL_STATE_STATION_TYPES[value.slice(0, separator).toLowerCase()];
    const id = value.slice(separator + 1);
    if (!type || !URL_STATE_STATION_ID_PATTERN.test(id)) return null;
    return { type, id };
}

function parseShareTypes(value) {
    if (typeof value !== 'string') return null;
    const tokens = value.toLowerCase().split(',').map(token => token.trim()).filter(Boolean);
    if (tokens.length === 1 && URL_STATE_TYPE_ALIASES[tokens[0]] === 'none') return [];
    const types = [...new Set(tokens
        .map(token => URL_STATE_TYPE_ALIASES[token])
        .filter(type => type && type !== 'none' && URL_STATE_MULTI_TYPE_PARAMS[type]))];
    return types.length ? types : null;
}

function parseShareCoordPair(value) {
    if (typeof value !== 'string' || !value) return null;
    const parts = value.split(',').map(p => p.trim());
    if (parts.length !== 2 || parts.some(p => !/^-?\d{1,3}(?:\.\d+)?$/.test(p))) return null;
    const lat = Number(parts[0]);
    const lon = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
}

function cleanShareLabel(value, fallback) {
    if (typeof value !== 'string') return fallback;
    const clean = value.replaceAll(/[\u0000-\u001f\u007f]/g, '').replaceAll(/\s+/g, ' ').trim().slice(0, URL_STATE_LABEL_MAX);
    return clean || fallback;
}

function parseShareTrip(params) {
    if (!params) return null;
    const oCoord = parseShareCoordPair(params.get('de'));
    const dCoord = parseShareCoordPair(params.get('a'));
    if (!oCoord || !dCoord) return null;
    const origin = { ...oCoord, label: cleanShareLabel(params.get('de_txt'), 'Salida') };
    const destination = { ...dCoord, label: cleanShareLabel(params.get('a_txt'), 'Destino') };
    const rawBlocks = Number(params.get('cuadras'));
    const walkBlocks = URL_STATE_WALK_BLOCKS.includes(rawBlocks) ? rawBlocks : null;
    const rawBranch = cleanShareLabel(params.get('ramal'), '');
    const rawTier = (params.get('tier') || '').trim().toLowerCase();
    const serviceTier = rawTier === 'fast' || rawTier === 'common' ? rawTier : '';
    let preferredBranch = null;
    if (rawBranch && URL_STATE_BRANCH_PATTERN.test(rawBranch)) {
        preferredBranch = {
            line: rawBranch,
            lineBase: rawBranch.replace(/[^0-9]/g, '') || rawBranch,
            ...(serviceTier ? { serviceTier } : {})
        };
    }
    return {
        origin,
        destination,
        ...(walkBlocks ? { walkBlocks } : {}),
        ...(preferredBranch ? { preferredBranch } : {})
    };
}

// Función pura (tests unitarios): ignora todo parámetro inválido o desconocido.
function parseShareParams(search) {
    let params;
    try {
        params = new URLSearchParams(search || '');
    } catch {
        return { view: null, type: null, types: null, query: '', station: null, trip: null };
    }
    const type = URL_STATE_TYPE_ALIASES[(params.get('capa') || '').toLowerCase()] || null;
    const trip = parseShareTrip(params);
    return {
        view: parseShareView(params.get('@')),
        type,
        types: params.has('capas') ? parseShareTypes(params.get('capas')) : null,
        query: cleanShareQuery(params.get('q') ?? params.get('linea') ?? ''),
        station: parseShareStation(params.get('est')),
        ...(trip ? { trip } : {})
    };
}

function formatShareNumber(value, decimals) {
    return Number(value.toFixed(decimals)).toString();
}

// Función pura: '' si no hay nada que escribir.
function buildShareSearch(state) {
    const parts = [];
    const view = state?.view;
    if (view && Number.isFinite(view.lat) && Number.isFinite(view.lng) && Number.isFinite(view.zoom)) {
        parts.push(`@=${formatShareNumber(view.lat, 5)},${formatShareNumber(view.lng, 5)},${formatShareNumber(view.zoom, 1)}`);
    }
    if (Array.isArray(state?.types)) {
        const types = [...new Set(state.types.filter(type => URL_STATE_MULTI_TYPE_PARAMS[type]))];
        if (types.length === 0) parts.push('capa=ninguna');
        else if (types.length === 1) {
            if (types[0] !== 'bus') parts.push(`capa=${URL_STATE_MULTI_TYPE_PARAMS[types[0]]}`);
        } else {
            parts.push(`capas=${types.map(type => URL_STATE_MULTI_TYPE_PARAMS[type]).join(',')}`);
        }
    } else if (state?.type && URL_STATE_TYPE_PARAMS[state.type]) {
        parts.push(`capa=${URL_STATE_TYPE_PARAMS[state.type]}`);
    }
    const query = cleanShareQuery(state?.query || '');
    if (query) parts.push(`q=${encodeURIComponent(query)}`);
    const station = state?.station;
    if (station && URL_STATE_TYPE_PARAMS[station.type] && URL_STATE_STATION_ID_PATTERN.test(station.id || '')) {
        parts.push(`est=${URL_STATE_TYPE_PARAMS[station.type]}:${encodeURIComponent(station.id)}`);
    }
    const trip = state?.trip;
    if (trip?.origin && trip?.destination
        && Number.isFinite(trip.origin.lat) && Number.isFinite(trip.origin.lon)
        && Number.isFinite(trip.destination.lat) && Number.isFinite(trip.destination.lon)) {
        parts.push(`de=${formatShareNumber(trip.origin.lat, 5)},${formatShareNumber(trip.origin.lon, 5)}`);
        parts.push(`a=${formatShareNumber(trip.destination.lat, 5)},${formatShareNumber(trip.destination.lon, 5)}`);
        const oLabel = cleanShareLabel(trip.origin.label, '');
        const dLabel = cleanShareLabel(trip.destination.label, '');
        if (oLabel && oLabel !== 'Salida') parts.push(`de_txt=${encodeURIComponent(oLabel)}`);
        if (dLabel && dLabel !== 'Destino') parts.push(`a_txt=${encodeURIComponent(dLabel)}`);
        const blocks = Number(trip.walkBlocks);
        if (URL_STATE_WALK_BLOCKS.includes(blocks) && blocks !== 10) {
            parts.push(`cuadras=${blocks}`);
        }
        const bLine = cleanShareLabel(trip.preferredBranch?.line, '');
        if (bLine && URL_STATE_BRANCH_PATTERN.test(bLine)) {
            parts.push(`ramal=${encodeURIComponent(bLine)}`);
        }
        const tier = trip.preferredBranch?.serviceTier;
        if (tier === 'fast' || tier === 'common') {
            parts.push(`tier=${tier}`);
        }
    }
    return parts.length > 0 ? `?${parts.join('&')}` : '';
}

// ─── Estado actual de la app ─────────────────────────────────────────────────

function getActiveShareTypes() {
    // Con cercanos abierto las capas principales están apagadas a propósito: no se comparte eso.
    if (globalThis.nearbyState?.active) return null;
    return Object.keys(activeTypes).filter(type => activeTypes[type]);
}

function getCurrentDirectionsShareTrip() {
    const ds = globalThis.directionsState;
    if (!ds?.isOpen || !ds.origin || !ds.destination) return null;
    if (!Number.isFinite(ds.origin.lat) || !Number.isFinite(ds.origin.lon)
        || !Number.isFinite(ds.destination.lat) || !Number.isFinite(ds.destination.lon)) {
        return null;
    }
    const branchMeta = typeof globalThis.getActiveSelectedBusBranchMeta === 'function'
        ? globalThis.getActiveSelectedBusBranchMeta()
        : null;
    return {
        origin: { lat: ds.origin.lat, lon: ds.origin.lon, label: ds.origin.label || 'Salida' },
        destination: { lat: ds.destination.lat, lon: ds.destination.lon, label: ds.destination.label || 'Destino' },
        walkBlocks: ds.walkBlocks || 10,
        ...(branchMeta ? { preferredBranch: branchMeta } : {})
    };
}

function getCurrentShareState() {
    const trip = getCurrentDirectionsShareTrip();
    if (trip) {
        return { trip };
    }
    const center = typeof getVisibleViewCenter === 'function' ? getVisibleViewCenter() : map?.getCenter();
    return {
        view: center && map ? { lat: center.lat, lng: center.lng, zoom: map.getZoom() } : null,
        types: getActiveShareTypes(),
        query: document.getElementById('search')?.value || '',
        station: urlState.openStation
    };
}

function writeUrlStateNow() {
    if (typeof clearTimeout === 'function') clearTimeout(urlState.writeTimer);
    urlState.writeTimer = 0;
    if (!urlState.ready || !globalThis.history?.replaceState) return;
    const search = buildShareSearch(getCurrentShareState());
    if (search === urlState.lastSearch && search === globalThis.location.search) return;
    urlState.lastSearch = search;
    try {
        history.replaceState(history.state, '', `${globalThis.location.pathname}${search}${globalThis.location.hash}`);
    } catch {}
}

function scheduleUrlStateWrite() {
    if (!urlState.ready) return;
    clearTimeout(urlState.writeTimer);
    urlState.writeTimer = setTimeout(writeUrlStateNow, URL_STATE_WRITE_DEBOUNCE_MS);
}

const URL_STATE_STATION_STORES = () => [
    ['subte', markerStores.subteStations],
    ['train', markerStores.trainStations],
    ['bike', markerStores.bike]
];

function findStationKeyForMarker(marker) {
    for (const [type, store] of URL_STATE_STATION_STORES()) {
        for (const [id, candidate] of store) {
            if (candidate === marker) return { type, id };
        }
    }
    return null;
}

function handleUrlStatePopupOpen(event) {
    urlState.openStation = findStationKeyForMarker(event.popup?._source);
    scheduleUrlStateWrite();
}

function handleUrlStatePopupClose(event) {
    const closed = findStationKeyForMarker(event.popup?._source);
    if (closed && urlState.openStation && closed.type === urlState.openStation.type && closed.id === urlState.openStation.id) {
        urlState.openStation = null;
    }
    scheduleUrlStateWrite();
}

// ─── Compartir ───────────────────────────────────────────────────────────────

async function copyTextToClipboard(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {}
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.className = 'clipboard-buffer';
        document.body.append(area);
        area.select();
        const copied = document.execCommand('copy');
        area.remove();
        return copied;
    } catch {
        return false;
    }
}

function buildDirectionsSharePayload() {
    const trip = getCurrentDirectionsShareTrip();
    if (!trip) return null;
    const search = buildShareSearch({ trip });
    const baseHref = globalThis.location
        ? `${globalThis.location.origin}${globalThis.location.pathname}`
        : 'https://papamasro.github.io/transporte/';
    const url = `${baseHref}${search}`;
    const b = trip.preferredBranch;
    const ds = globalThis.directionsState;
    const activeRoute = Number.isInteger(ds?.selectedRouteIndex) ? ds.routes?.[ds.selectedRouteIndex] : null;
    const durMin = Number(activeRoute?.durationMin);
    const durPart = Number.isFinite(durMin) && durMin > 0 ? ` (~${durMin} min)` : '';
    const oShort = String(trip.origin.label || 'Salida').split(',')[0].trim();
    const dShort = String(trip.destination.label || 'Destino').split(',')[0].trim();
    let text;
    if (b?.line) {
        const extra = [b.destination, b.serviceType].filter(Boolean).join(' · ');
        text = `🚌 Viaje en Línea ${b.line}${extra ? ` (${extra})` : ''}: de ${oShort} a ${dShort}${durPart}. Mirá cuándo viene en vivo:`;
    } else {
        text = `🧭 Cómo llegar de ${oShort} a ${dShort}${durPart} en Radar AMBA:`;
    }
    return {
        url,
        title: b?.line ? `Línea ${b.line} · Radar AMBA` : 'Viaje en Radar AMBA',
        text,
        branchLine: b?.line || ''
    };
}

async function shareDirectionsTrip() {
    const payload = buildDirectionsSharePayload();
    if (!payload) return false;
    writeUrlStateNow();
    const shareData = { title: payload.title, text: payload.text, url: payload.url };
    if (typeof navigator.share === 'function' && (typeof navigator.canShare !== 'function' || navigator.canShare(shareData))) {
        try {
            await navigator.share(shareData);
            return true;
        } catch (error) {
            if (error?.name === 'AbortError') return false;
        }
    }
    const ok = await copyTextToClipboard(payload.url);
    const label = payload.branchLine ? `Link del viaje (${payload.branchLine}) copiado` : 'Link del viaje copiado';
    if (ok) showToast(label, { id: 'share', tone: 'success' });
    else showToast('No pudimos copiar el link', { id: 'share', tone: 'error' });
    return ok;
}

function shareDirectionsTripWhatsApp() {
    const payload = buildDirectionsSharePayload();
    if (!payload) return false;
    writeUrlStateNow();
    const fullText = `${payload.text}\n${payload.url}`;
    const waUrl = `https://wa.me/?text=${encodeURIComponent(fullText)}`;
    try {
        globalThis.open?.(waUrl, '_blank', 'noopener,noreferrer');
        return true;
    } catch {
        return false;
    }
}

async function shareCurrentView() {
    if (getCurrentDirectionsShareTrip()) {
        return shareDirectionsTrip();
    }
    writeUrlStateNow();
    const url = globalThis.location.href;
    const shareData = { title: 'Radar AMBA', text: 'Mirá el transporte en vivo en Radar AMBA', url };
    if (typeof navigator.share === 'function' && (typeof navigator.canShare !== 'function' || navigator.canShare(shareData))) {
        try {
            await navigator.share(shareData);
            return;
        } catch (error) {
            // Cerrar la hoja de compartir no es un error; cualquier otro fallo cae a copiar el link.
            if (error?.name === 'AbortError') return;
        }
    }
    if (await copyTextToClipboard(url)) showToast('Link copiado', { id: 'share', tone: 'success' });
    else showToast('No pudimos copiar el link', { id: 'share', tone: 'error' });
}

// ─── Arranque ────────────────────────────────────────────────────────────────

async function openSharedStation(station) {
    try {
        await openSearchTarget({ kind: 'station', type: station.type, id: station.id });
    } catch {}
}

async function openSharedTrip(trip) {
    if (!trip?.origin || !trip?.destination) return;
    try {
        if (typeof globalThis.openDirectionsPanel === 'function') {
            await globalThis.openDirectionsPanel({
                origin: trip.origin,
                destination: trip.destination,
                walkBlocks: trip.walkBlocks || null,
                preferredBranch: trip.preferredBranch || null,
                autoLocate: false
            });
        }
    } catch {}
}

// Se llama una vez desde bootstrap.init(), con el mapa creado y antes del primer refresh.
// Devuelve hasContext: el link trae una vista, viaje o estación (no se pide ni se centra en la ubicación).
function initUrlState() {
    const parsed = parseShareParams(globalThis.location.search);
    if (parsed.view && map) {
        const zoom = Math.min(parsed.view.zoom, map.getMaxZoom?.() || URL_STATE_ZOOM_RANGE[1]);
        map.setView(getVisibleMapCenter([parsed.view.lat, parsed.view.lng], zoom), zoom, { animate: false });
    }
    // Un link compartido con vista o búsqueda sin capa explícita asume colectivos (buildShareSearch omite capa=colectivos).
    const sharedTypes = parsed.types
        ?? (!parsed.station && !parsed.trip && parsed.type
            ? (parsed.type === 'none' ? [] : [parsed.type])
            : (!parsed.station && !parsed.trip && (parsed.view || parsed.query) ? ['bus'] : null));
    if (sharedTypes) {
        for (const type of Object.keys(activeTypes)) {
            const shouldBeActive = sharedTypes.includes(type) && isTransportTypeEnabled(type);
            if (!!activeTypes[type] !== shouldBeActive) toggleType(type);
        }
    }
    if (parsed.trip) openSharedTrip(parsed.trip);
    else if (parsed.query && !parsed.station) applySearchQueryFromUrl(parsed.query);
    if (parsed.station && !parsed.trip) openSharedStation(parsed.station);

    map.on('moveend', scheduleUrlStateWrite);
    map.on('popupopen', handleUrlStatePopupOpen);
    map.on('popupclose', handleUrlStatePopupClose);
    // Capas, cercanos, búsqueda: cualquier toque en la barra flotante o en la hoja puede cambiar el estado; se compara antes de escribir.
    document.getElementById('top-shell')?.addEventListener('click', scheduleUrlStateWrite);
    document.getElementById('app-sheet')?.addEventListener('click', scheduleUrlStateWrite);
    document.getElementById('map-layers-control')?.addEventListener('click', scheduleUrlStateWrite);
    urlState.ready = true;
    urlState.lastSearch = globalThis.location.search;
    return { hasContext: !!(parsed.view || parsed.station || parsed.trip), parsed };
}

globalThis.initUrlState = initUrlState;
globalThis.scheduleUrlStateWrite = scheduleUrlStateWrite;
globalThis.shareCurrentView = shareCurrentView;
globalThis.shareDirectionsTrip = shareDirectionsTrip;
globalThis.shareDirectionsTripWhatsApp = shareDirectionsTripWhatsApp;
globalThis.buildDirectionsSharePayload = buildDirectionsSharePayload;
globalThis.parseShareParams = parseShareParams;
globalThis.buildShareSearch = buildShareSearch;

Object.assign(globalThis, { parseShareView, parseShareCoordPair, cleanShareLabel, parseShareTrip, cleanShareQuery, parseShareStation, parseShareTypes, parseShareParams, formatShareNumber, buildShareSearch, getActiveShareTypes, getCurrentDirectionsShareTrip, getCurrentShareState, writeUrlStateNow, scheduleUrlStateWrite, findStationKeyForMarker, handleUrlStatePopupOpen, handleUrlStatePopupClose, copyTextToClipboard, buildDirectionsSharePayload, shareDirectionsTrip, shareDirectionsTripWhatsApp, shareCurrentView, openSharedStation, openSharedTrip, initUrlState, URL_STATE_WRITE_DEBOUNCE_MS, URL_STATE_QUERY_MAX, URL_STATE_LABEL_MAX, URL_STATE_ZOOM_RANGE, URL_STATE_TYPE_ALIASES, URL_STATE_TYPE_PARAMS, URL_STATE_MULTI_TYPE_PARAMS, URL_STATE_STATION_TYPES, URL_STATE_STATION_ID_PATTERN, urlState, URL_STATE_STATION_STORES });
export { parseShareView, parseShareCoordPair, cleanShareLabel, parseShareTrip, cleanShareQuery, parseShareStation, parseShareTypes, parseShareParams, formatShareNumber, buildShareSearch, getActiveShareTypes, getCurrentDirectionsShareTrip, getCurrentShareState, writeUrlStateNow, scheduleUrlStateWrite, findStationKeyForMarker, handleUrlStatePopupOpen, handleUrlStatePopupClose, copyTextToClipboard, buildDirectionsSharePayload, shareDirectionsTrip, shareDirectionsTripWhatsApp, shareCurrentView, openSharedStation, openSharedTrip, initUrlState, URL_STATE_WRITE_DEBOUNCE_MS, URL_STATE_QUERY_MAX, URL_STATE_LABEL_MAX, URL_STATE_ZOOM_RANGE, URL_STATE_TYPE_ALIASES, URL_STATE_TYPE_PARAMS, URL_STATE_MULTI_TYPE_PARAMS, URL_STATE_STATION_TYPES, URL_STATE_STATION_ID_PATTERN, urlState, URL_STATE_STATION_STORES };
