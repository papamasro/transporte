// Búsqueda híbrida de direcciones y estaciones (USIG AMBA + Photon OSM) y reverse-geocoding.
import { isInsideAmba, haversineMeters } from '../../shared/geo.js';
import { normalizeText, escapeHtml } from '../../shared/utils.js';
import { directionsState } from './state.js';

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


// ─── Búsqueda de direcciones y estaciones (USIG AMBA + Photon OSM) ─────────

const USIG_NORMALIZAR_URL = 'https://servicios.usig.buenosaires.gob.ar/normalizar/';
const CABA_BARRIOS_PATTERN = /\s+(caba|capital federal|capital|ciudad autonoma de buenos aires|palermo|belgrano|colegiales|caballito|recoleta|almagro|flores|floresta|boedo|chacarita|villa crespo|villa urquiza|villa devoto|villa del parque|villa pueyrredon|villa ortuzar|nunez|nuñez|saavedra|coghlan|retiro|san telmo|monserrat|san nicolas|balvanera|once|constitucion|barracas|la boca|parque patricios|parque chacabuco|parque avellaneda|mataderos|liniers|versalles|monte castro|velez sarsfield|villa luro|paternal|agronomia|puerto madero|san cristobal|pompeya|nueva pompeya|soldati|villa lugano|villa riachuelo|villa santa rita|villa general mitre|villa real)\s*$/i;
const SPANISH_LOWER_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y', 'e', 'en', 'al', 'a']);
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
    return isInsideAmba(lat, lon);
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

const AMBA_PHOTON_BBOX = '-59.0,-35.1,-57.8,-34.2';
const AMBA_NOMINATIM_VIEWBOX = '-59.0,-34.2,-57.8,-35.1';

function parsePhotonFeatures(features, query, requestedHouseNumber) {
    const matches = [];
    for (const feat of (Array.isArray(features) ? features : [])) {
        const props = feat.properties || {};
        const coords = feat.geometry?.coordinates;
        if (!coords || coords.length < 2) continue;

        const lon = Number(coords[0]);
        const lat = Number(coords[1]);
        if (!isInsideAmbaCoords(lat, lon)) continue;

        const streetAddress = [props.street, props.housenumber].filter(Boolean).join(' ');
        const featureName = String(props.name || '').trim();
        const isIntersection = /\s(?:y|&|\/|con)\s/i.test(query) &&
            /\s(?:y|&|\/|con)\s/i.test(featureName);
        // Si el usuario busca un lugar (sin número de altura), priorizar el nombre del lugar (ej. "Centro Cultural Recoleta")
        // en vez de taparlo con su dirección ("Junín 1930").
        const title = (isIntersection && featureName)
            || (requestedHouseNumber ? (streetAddress || featureName) : (featureName || streetAddress))
            || props.city
            || '';
        const hasRequestedHouseNumber = !!requestedHouseNumber &&
            String(props.housenumber || '').toLowerCase() === requestedHouseNumber;

        const parts = [];
        if (isIntersection && streetAddress) parts.push(streetAddress);
        else if (!requestedHouseNumber && featureName && streetAddress && streetAddress !== featureName) parts.push(streetAddress);
        else if (requestedHouseNumber && streetAddress && featureName && featureName !== props.street) parts.push(featureName);
        const area = props.city || props.district || props.county || '';
        if (area) parts.push(area);
        if (props.state && props.state !== area) parts.push(props.state);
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
    return matches;
}

async function searchNominatimLocations(query, signal, requestedHouseNumber) {
    if (typeof fetch !== 'function') return [];
    try {
        const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&viewbox=${AMBA_NOMINATIM_VIEWBOX}&bounded=1&format=jsonv2&addressdetails=1&limit=6&accept-language=es`;
        const resp = await fetch(nomUrl, { signal });
        if (!resp?.ok) return [];
        const rows = await resp.json();
        if (!Array.isArray(rows)) return [];
        const matches = [];
        for (const row of rows) {
            const lat = Number(row?.lat);
            const lon = Number(row?.lon);
            if (!isInsideAmbaCoords(lat, lon)) continue;
            const addr = row?.address || {};
            const streetAddress = [addr.road, addr.house_number].filter(Boolean).join(' ');
            const rawName = String(row?.name || '').trim() || String(row?.display_name || '').split(',')[0].trim();
            const title = requestedHouseNumber ? (streetAddress || rawName) : (rawName || streetAddress);
            if (!title) continue;
            const area = addr.suburb || addr.neighbourhood || addr.city_district || addr.city || addr.town || addr.state || 'Buenos Aires';
            const subParts = [];
            if (streetAddress && streetAddress !== title) subParts.push(streetAddress);
            if (area && area !== title) subParts.push(area);
            matches.push({
                type: 'address',
                source: 'nominatim',
                title,
                subtitle: subParts.join(', ') || 'Buenos Aires',
                lat,
                lon,
                icon: '📍',
                hasRequestedHouseNumber: !!requestedHouseNumber && String(addr.house_number || '').toLowerCase() === requestedHouseNumber
            });
        }
        return matches;
    } catch {
        return [];
    }
}

async function searchPhotonLocations(query, signal, requestedHouseNumber) {
    if (typeof fetch !== 'function') return { matches: [], error: false };
    try {
        // 1. Photon acotado al bbox de AMBA: evita que lugares locales ("konex", "hospital italiano", "centro cultural")
        // queden tapados por resultados de otros países/provincias.
        const bboxUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&bbox=${AMBA_PHOTON_BBOX}&limit=10&lang=default`;
        const resp = await fetch(bboxUrl, { signal });
        if (!resp?.ok) return { matches: [], error: true };

        const data = await resp.json();
        let matches = parsePhotonFeatures(data?.features, query, requestedHouseNumber);

        // 2. Respaldo Photon por cercanía (algunos POIs como "planetario" responden mejor con lat/lon que con bbox).
        if (matches.length === 0) {
            const biasUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=-34.6037&lon=-58.3816&limit=10&lang=default`;
            const biasResp = await fetch(biasUrl, { signal }).catch(() => null);
            if (biasResp?.ok) {
                const biasData = await biasResp.json().catch(() => null);
                matches = parsePhotonFeatures(biasData?.features, query, requestedHouseNumber);
            }
        }

        // 3. Respaldo Nominatim OSM (acotado a AMBA) para lugares culturales/comercios que Photon no indexó (ej. "palacio libertad").
        if (matches.length === 0) {
            matches = await searchNominatimLocations(query, signal, requestedHouseNumber);
        }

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
        const container = document.getElementById('directions-suggestions');
        if (container && container.hidden) {
            ensureSuggestionsContainerInTopBar(container, field);
            const safeQ = typeof escapeHtml === 'function' ? escapeHtml(trimmed) : trimmed;
            container.innerHTML = `<p class="directions-suggestions-empty is-loading" role="status">🔎 Buscando “${safeQ}”…</p>`;
            container.hidden = false;
            if (typeof measureDirectionsTopBarHeight === 'function') measureDirectionsTopBarHeight();
        }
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

function ensureSuggestionsContainerInTopBar(container, field) {
    if (!container) return;
    if (container.dataset) container.dataset.field = field || '';
    // Mantener siempre #directions-suggestions como hijo directo de #directions-top-bar (debajo de los campos A/B),
    // nunca dentro de .dir-ab-field (que es una fila flex horizontal de 38px y aplasta el input).
    const topBar = document.getElementById('directions-top-bar');
    if (topBar && typeof topBar.appendChild === 'function' && container.parentElement !== topBar) {
        topBar.appendChild(container);
    }
}

function renderDirectionsSuggestions(suggestions, field, query, lookupError) {
    const container = document.getElementById('directions-suggestions');
    if (!container) return;

    directionsState.lastSuggestions = Array.isArray(suggestions) ? suggestions : [];
    ensureSuggestionsContainerInTopBar(container, field);

    if (!suggestions || suggestions.length === 0) {
        const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
        const message = lookupError
            ? 'No se pudo consultar OpenStreetMap. Revisá tu conexión e intentá de nuevo.'
            : `No encontramos “${safeHtml(query)}” en el AMBA. Probá con una esquina o elegí el punto en el mapa.`;
        container.innerHTML = `<p class="directions-suggestions-empty" role="status">${message}</p>`;
        container.hidden = false;
        if (typeof measureDirectionsTopBarHeight === 'function') measureDirectionsTopBarHeight();
        if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) remeasureSheet();
        if (typeof ensureWizardInputVisible === 'function' && isMobileSheetViewport() && typeof requestAnimationFrame === 'function') {
            const activeInput = document.getElementById(field === 'origin' ? 'directions-origin' : 'directions-dest');
            requestAnimationFrame(() => ensureWizardInputVisible(activeInput));
        }
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fieldBadge = field === 'origin'
        ? '<div class="directions-suggestions-header"><span class="directions-dot origin-dot" aria-hidden="true"></span><span>Elegir punto de salida (A)</span></div>'
        : '<div class="directions-suggestions-header"><span class="directions-dot dest-dot" aria-hidden="true"></span><span>Elegir destino (B)</span></div>';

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
    container.innerHTML = fieldBadge + suggestionHtml + lookupNotice;

    container.hidden = false;
    if (typeof measureDirectionsTopBarHeight === 'function') measureDirectionsTopBarHeight();
    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) remeasureSheet();
    if (typeof ensureWizardInputVisible === 'function' && isMobileSheetViewport() && typeof requestAnimationFrame === 'function') {
        const activeInput = document.getElementById(field === 'origin' ? 'directions-origin' : 'directions-dest');
        requestAnimationFrame(() => ensureWizardInputVisible(activeInput));
    }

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
        setFieldStatus(field, `Agregá la altura (ej. ${item.title} 535)`, 'info');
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
        if (typeof clearDirectionsAutoAdvance === 'function') clearDirectionsAutoAdvance();
        directionsState.originManualEdited = true;
        directionsState.origin = payload;
        try {
            const stored = { lat: item.lat, lon: item.lon, label: item.title, timestamp: Date.now() };
            if (globalThis.cache) globalThis.cache.userLocation = stored;
            if (typeof persistUserLocation === 'function') persistUserLocation(stored);
        } catch {}
        setFieldStatus('origin', '', 'info');
        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        centerMapOnDirectionsPoint(item.lat, item.lon, 15);
        if (directionsState.origin && directionsState.destination) {
            if (typeof calculateDirectionsRoutes === 'function') calculateDirectionsRoutes();
        } else {
            directionsState.step = 'destination';
            if (typeof attachInteractiveMapPick === 'function') attachInteractiveMapPick('destination');
            syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
            document.getElementById('directions-dest')?.focus?.();
        }
    } else {
        directionsState.destination = payload;
        if (typeof rememberRecentDestination === 'function') rememberRecentDestination(payload);
        setFieldStatus('destination', '', 'info');
        renderDirectionsInputs();
        drawDirectionsPreviewMarkers();
        if (directionsState.origin && directionsState.destination) {
            if (typeof calculateDirectionsRoutes === 'function') calculateDirectionsRoutes();
        } else {
            directionsState.step = 'origin';
            if (typeof attachInteractiveMapPick === 'function') attachInteractiveMapPick('origin');
            syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
            document.getElementById('directions-origin')?.focus?.();
        }
    }
}

Object.assign(globalThis, { reverseGeocodePoint, titleCaseSpanishWord, formatUsigStreetName, prepareUsigQuery, isInsideAmbaCoords, buildUsigSubtitle, searchUsigLocations, searchPhotonLocations, mergeGeocoderMatches, handleDirectionsInput, searchLocations, renderDirectionsSuggestions, selectSuggestion, USIG_NORMALIZAR_URL, CABA_BARRIOS_PATTERN, SPANISH_LOWER_WORDS, USIG_ABBREV_MAP });
export { reverseGeocodePoint, titleCaseSpanishWord, formatUsigStreetName, prepareUsigQuery, isInsideAmbaCoords, buildUsigSubtitle, searchUsigLocations, searchPhotonLocations, mergeGeocoderMatches, handleDirectionsInput, searchLocations, renderDirectionsSuggestions, selectSuggestion, USIG_NORMALIZAR_URL, CABA_BARRIOS_PATTERN, SPANISH_LOWER_WORDS, USIG_ABBREV_MAP };
