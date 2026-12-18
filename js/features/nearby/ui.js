// Controles, render HTML de secciones y apertura/cierre del panel Cercano a vos.
function clampNearbyRadius(value) {
    return Math.min(5000, Math.max(200, Math.round(Number(value))));
}

function getNearbyRadius() {
    if (!Number.isFinite(nearbyRadiusMeters)) nearbyRadiusMeters = getNearbyFeatureConfig().defaultRadius;
    return nearbyRadiusMeters;
}

// Opciones de FEATURES.nearbyRadiusOptions + el radio inicial configurado + uno custom (setNearbyRadius).
function getNearbyRadiusOptions() {
    const raw = globalThis.APP_CONFIG?.FEATURES?.nearbyRadiusOptions;
    const values = (Array.isArray(raw) && raw.length > 0 ? raw : [300, 500, 1000])
        .map(clampNearbyRadius)
        .filter(Number.isFinite);
    values.push(getNearbyFeatureConfig().defaultRadius, getNearbyRadius());
    return [...new Set(values)].sort((a, b) => a - b);
}

function formatNearbyRadiusLabel(meters) {
    if (meters < 1000) return `${meters} m`;
    const km = meters / 1000;
    return `${Number.isInteger(km) ? km : km.toFixed(1).replace('.', ',')} km`;
}

function renderNearbyRadiusChips() {
    const group = document.getElementById('nearby-radius-group');
    if (!group) return;
    const options = getNearbyRadiusOptions();
    const signature = options.join(',');
    if (group.dataset.options !== signature) {
        group.dataset.options = signature;
        group.innerHTML = options
            .map(value => `<button type="button" role="radio" class="chip" data-radius="${value}">${formatNearbyRadiusLabel(value)}</button>`)
            .join('');
    }
    const current = getNearbyRadius();
    setRadioGroupValue(group, option => Number(option.dataset.radius) === current);
}

function getNearbySortMode() {
    return nearbySortMode === 'eta' ? 'eta' : 'distance';
}

// Cambiar el radio vuelve a buscar en el mismo centro (sin botón "Buscar").
function setNearbyRadius(value) {
    const radius = clampNearbyRadius(value);
    if (!Number.isFinite(radius)) return;
    const changed = radius !== getNearbyRadius();
    nearbyRadiusMeters = radius;
    if (changed) nearbyBusExpanded = false;
    renderNearbyRadiusChips();
    if (changed && isNearbyPanelOpen) {
        refreshNearbyTransport({ keepAreaCenter: true, allowLocatePrompt: false }).catch(() => {});
    }
}

// El orden no necesita pedir datos: reordena los últimos resultados.
function setNearbySortMode(mode) {
    nearbySortMode = mode === 'eta' ? 'eta' : 'distance';
    setRadioGroupValue(document.getElementById('nearby-sort-group'), option => option.dataset.sort === nearbySortMode);
    const lastResults = globalThis.nearbyState?.lastResults;
    if (lastResults) renderNearbyDetails(lastResults);
}

function handleNearbyContainerClick(event) {
    const summary = event.target.closest('.nearby-section > summary');
    if (summary) {
        const details = summary.parentElement;
        nearbySectionOpen.set(details.dataset.section, !details.open);
        return;
    }
    if (event.target.closest('[data-fav-toggle]')) return;
    const openBtn = event.target.closest('[data-nearby-open]');
    if (openBtn) {
        const target = nearbyTargetsByKey.get(openBtn.dataset.nearbyOpen);
        if (target && typeof openSearchTarget === 'function') {
            closeNearbyPanel({ restoreFilters: false });
            openSearchTarget(target);
        }
        return;
    }
    const action = event.target.closest('[data-nearby-action]');
    if (!action) return;
    if (action.dataset.nearbyAction === 'expand') {
        setNearbyRadius(Number(action.dataset.radius));
    } else if (action.dataset.nearbyAction === 'toggle-bus-expand') {
        nearbyBusExpanded = !nearbyBusExpanded;
        const lastResults = globalThis.nearbyState?.lastResults;
        if (lastResults) renderNearbyDetails(lastResults);
    } else if (action.dataset.nearbyAction === 'locate') {
        // Acción explícita: se reintenta el GPS aunque esté en el período de espera.
        nearbyNextGeolocationAttemptAt = 0;
        refreshNearbyTransport({}).catch(() => {});
    } else if (action.dataset.nearbyAction === 'retry') {
        refreshNearbyTransport({ keepAreaCenter: true }).catch(() => {});
    }
}

let nearbyTargetsByKey = new Map();

function initNearbyControls() {
    renderNearbyRadiusChips();
    setupRadioGroupKeyboard(document.getElementById('nearby-radius-group'), option => setNearbyRadius(Number(option.dataset.radius)));
    const sortGroup = document.getElementById('nearby-sort-group');
    setupRadioGroupKeyboard(sortGroup, option => setNearbySortMode(option.dataset.sort));
    setRadioGroupValue(sortGroup, option => option.dataset.sort === getNearbySortMode());

    const container = document.getElementById('nearby-container');
    if (container && container.dataset.ready !== 'true') {
        container.dataset.ready = 'true';
        container.addEventListener('click', handleNearbyContainerClick);
    }
}


function formatDistance(distance) {
    const numeric = Number(distance);
    if (!Number.isFinite(numeric)) return '--';
    if (numeric >= 10000) return `${(numeric / 1000).toFixed(0)} km`;
    return formatDistanceText(numeric);
}

function getEtaMinutes(etaText) {
    const raw = String(etaText || '').trim();
    if (!raw) return Number.POSITIVE_INFINITY;

    const normalized = normalizeText(raw);
    if (/(^|[^a-z])(arrib\w*|ya|ahora|inmediat\w*|proximo)($|[^a-z])/.test(normalized)) return 0;

    const minutesMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(min|m|minuto|minutos)\b/);
    if (minutesMatch) {
        return Number(minutesMatch[1].replace(',', '.'));
    }

    const secondsMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(s|seg|segundo|segundos)\b/);
    if (secondsMatch) {
        return Number(secondsMatch[1].replace(',', '.')) / 60;
    }

    return Number.POSITIVE_INFINITY;
}

function getNearbyItemEtaMinutes(item) {
    const etaMinutes = item?.etaMinutes;
    if (etaMinutes !== null && etaMinutes !== undefined && Number.isFinite(Number(etaMinutes))) {
        return Number(etaMinutes);
    }
    return getEtaMinutes(item?.etaText);
}

function sortNearbyItems(items, sortMode, getEtaValue) {
    const source = Array.isArray(items) ? items : [];
    const sorted = [...source];

    sorted.sort((a, b) => {
        const distanceA = Number(a?.distance);
        const distanceB = Number(b?.distance);
        const safeDistanceA = Number.isFinite(distanceA) ? distanceA : Number.POSITIVE_INFINITY;
        const safeDistanceB = Number.isFinite(distanceB) ? distanceB : Number.POSITIVE_INFINITY;

        if (sortMode === 'eta' && typeof getEtaValue === 'function') {
            const etaA = Number(getEtaValue(a));
            const etaB = Number(getEtaValue(b));
            const safeEtaA = Number.isFinite(etaA) ? etaA : Number.POSITIVE_INFINITY;
            const safeEtaB = Number.isFinite(etaB) ? etaB : Number.POSITIVE_INFINITY;

            if (safeEtaA !== safeEtaB) {
                return safeEtaA - safeEtaB;
            }
        }

        return safeDistanceA - safeDistanceB;
    });

    return sorted;
}

function formatNearbyEta(minutes) {
    if (!Number.isFinite(minutes)) return '';
    if (minutes <= 0) return 'Próximo';
    return `${Math.round(minutes)} min`;
}

// item: { badge, badgeColor?, badgeIcon?, title, meta?, value?, valueTone?, distance?, fav?, target? }. Todo dato de API se escapa.
function buildNearbyItemHtml(item, targetKey = '') {
    const star = item.fav && typeof buildFavoriteStarHtml === 'function' ? buildFavoriteStarHtml(item.fav) : '';
    const badgeStyle = item.badgeColor ? ` style="background:${safeCssColor(item.badgeColor)}"` : '';
    let badgeClass = item.badgeIcon ? 'line-badge is-icon' : 'line-badge';
    if (item.badgeIcon && !item.badgeColor) badgeClass += ' is-neutral';
    const badgeA11y = item.badgeIcon ? ' aria-hidden="true"' : '';
    const meta = item.meta ? `<span class="nearby-item-meta">${escapeHtml(item.meta)}</span>` : '';
    const value = item.value
        ? `<span class="nearby-item-value${item.valueTone ? ` is-${item.valueTone}` : ''}">${escapeHtml(item.value)}</span>`
        : '<span class="nearby-item-value is-muted">Sin ETA</span>';
    const distance = item.distance ? `<span class="nearby-item-distance">${escapeHtml(item.distance)}</span>` : '';
    const content = `
            <span class="${badgeClass}"${badgeStyle}${badgeA11y}>${escapeHtml(item.badge)}</span>
            <span class="nearby-item-main">
                <span class="nearby-item-title">${escapeHtml(item.title || '-')}</span>
                ${meta}
            </span>
            <span class="nearby-item-side">${value}${distance}</span>`;
    if (targetKey) {
        return `
        <li class="nearby-item is-clickable">
            <button type="button" class="nearby-item-btn" data-nearby-open="${escapeHtml(targetKey)}">${content}</button>
            ${star}
        </li>`;
    }
    return `
        <li class="nearby-item">${content}${star}
        </li>`;
}

function isNearbySectionOpen(section) {
    return nearbySectionOpen.has(section.key) ? nearbySectionOpen.get(section.key) : section.items.length > 0;
}

function buildNearbySectionHtml(section) {
    const listHtml = section.items.length > 0
        ? `<ul class="nearby-list">${section.items.map((item, idx) => {
            const target = item.target || item.fav || null;
            let key = '';
            if (target) {
                key = `${section.key}:${idx}`;
                nearbyTargetsByKey.set(key, target);
            }
            return buildNearbyItemHtml(item, key);
        }).join('')}</ul>`
        : '<p class="nearby-empty">Nada en este radio.</p>';
    const hidden = section.total - section.items.length;
    let moreHtml = '';
    if (section.expandable) {
        const label = hidden > 0
            ? `Ver ${hidden === 1 ? '1 línea más' : `las ${hidden} restantes`}`
            : 'Ver menos';
        moreHtml = `<button type="button" class="nearby-expand-btn" data-nearby-action="toggle-bus-expand">${label}</button>`;
    } else if (hidden > 0) {
        moreHtml = `<p class="nearby-more">y ${hidden} más en el mapa</p>`;
    }

    return `
        <details class="nearby-section nearby-section-${section.key}" data-section="${section.key}"${isNearbySectionOpen(section) ? ' open' : ''}>
            <summary class="nearby-section-header">
                <span class="nearby-section-title"><span aria-hidden="true">${section.icon}</span> ${section.title}</span>
                <span class="nearby-section-count">${section.total}<span class="sr-only"> resultados</span></span>
            </summary>
            ${listHtml}
            ${moreHtml}
        </details>`;
}

function buildNearbyLocationHintHtml(center) {
    const source = center?.source;
    let text = '';
    let actionLabel = '';
    if (source === 'area') {
        text = 'Mostrando la zona elegida en el mapa.';
        actionLabel = 'Usar mi ubicación';
    } else if (source === 'map') {
        text = 'Sin tu ubicación: mostramos el centro del mapa.';
        actionLabel = 'Usar mi ubicación';
    } else if (source === 'stale') {
        const timestamp = Number(center.timestamp);
        const ageMinutes = Number.isFinite(timestamp) && timestamp > 0
            ? Math.max(1, Math.round((Date.now() - timestamp) / 60000))
            : null;
        const ageText = ageMinutes === null ? '' : ` (hace ${ageMinutes >= 120 ? `${Math.round(ageMinutes / 60)} h` : `${ageMinutes} min`})`;
        text = `Ubicación aproximada${ageText}.`;
        actionLabel = 'Actualizar';
    }
    if (!text) return '';
    const action = isFeatureEnabled('geolocation')
        ? `<button type="button" class="chip chip-small" data-nearby-action="locate">${actionLabel}</button>`
        : '';
    return `<div class="nearby-location-hint"><span>${text}</span>${action}</div>`;
}

function buildNearbyEmptyHtml(radiusMeters) {
    const nextRadius = getNearbyRadiusOptions().find(value => value > radiusMeters);
    const expand = nextRadius
        ? `<button type="button" class="chip" data-nearby-action="expand" data-radius="${nextRadius}">Ampliar a ${formatNearbyRadiusLabel(nextRadius)}</button>`
        : '';
    return `
        <div class="nearby-empty-state">
            <p class="nearby-empty-title">No encontramos nada a menos de ${formatNearbyRadiusLabel(radiusMeters)}.</p>
            <p class="nearby-empty-text">Probá con un radio más grande o buscá en otra zona del mapa.</p>
            ${expand}
        </div>`;
}

function renderNearbyLocationRequired() {
    const container = document.getElementById('nearby-container');
    if (!container) return;
    container.innerHTML = `
        <div class="nearby-empty-state">
            <p class="nearby-empty-title">Necesitamos saber dónde estás</p>
            <p class="nearby-empty-text">Tu dispositivo no nos dio una ubicación exacta. Marcá tu punto en el mapa para ver las paradas cerca tuyo.</p>
            <div class="nearby-empty-actions">
                <button type="button" class="lp-btn lp-btn-primary" data-action="relocate-user">Marcar mi ubicación</button>
                <button type="button" class="lp-btn lp-btn-secondary" data-action="nearby-area">Buscar en esta zona</button>
            </div>
        </div>`;
}

function buildNearbySkeletonHtml(rows = 4) {
    const row = '<div class="skeleton-row"><span class="skeleton-badge"></span><span class="skeleton-lines"><span></span><span></span></span><span class="skeleton-side"></span></div>';
    return `<div class="skeleton-list" aria-hidden="true">${row.repeat(rows)}</div>`;
}

function parseNearbyBusLine(rawLabel) {
    const label = (rawLabel || '').toString().trim();
    const match = label.match(/^(\d+)\s*([a-zA-Z][a-zA-Z0-9]{0,4})$/);
    if (match) {
        return { baseLabel: match[1], branch: match[2].toUpperCase() };
    }
    return { baseLabel: label, branch: '' };
}

function formatNearbyBusMeta(entry) {
    const branches = [...entry.branches].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    let branchPart = '';
    if (branches.length === 1) branchPart = `Ramal ${branches[0]}`;
    else if (branches.length > 1 && branches.length <= 3) branchPart = `Ramales ${branches.join(', ')}`;
    else if (branches.length > 3) branchPart = `Ramales ${branches.slice(0, 3).join(', ')} +${branches.length - 3}`;

    let statusPart = 'Parada cercana';
    if (entry.liveCount > 0 && entry.stopCount > 0) statusPart = `${entry.liveCount} en vivo · parada cerca`;
    else if (entry.liveCount > 0) statusPart = `${entry.liveCount} en vivo`;

    return branchPart ? `${branchPart} · ${statusPart}` : statusPart;
}

function buildNearbySections(results, sortMode) {
    const sortedSubteStations = sortNearbyItems(results.subteStations, sortMode, getNearbyItemEtaMinutes);
    const sortedTrainStations = sortNearbyItems(results.trainStations, sortMode, getNearbyItemEtaMinutes);
    const sortedBusVehicles = sortNearbyItems(results.busVehicles, 'distance');
    const sortedBusStops = sortNearbyItems(results.busStops, 'distance');
    const sortedBikeStations = sortNearbyItems(results.bikeStations, 'distance');
    const etaTone = minutes => (Number.isFinite(minutes) && minutes <= 2 ? 'soon' : '');
    const favTarget = (type, data) => (typeof getStationFavoriteTarget === 'function' ? getStationFavoriteTarget(type, data) : null);
    const stationItem = (station, fallbackColor, meta) => {
        const etaMinutes = getNearbyItemEtaMinutes(station);
        return {
            badge: station.lineShort || '?',
            badgeColor: station.color || fallbackColor,
            title: station.name || 'Estación',
            meta,
            value: formatNearbyEta(etaMinutes),
            valueTone: etaTone(etaMinutes),
            distance: formatDistance(station.distance),
            fav: favTarget(station.type, station)
        };
    };

    const sections = [];

    if (isNearbySliceEnabled('subte')) {
        sections.push({
            key: 'subte',
            icon: '🚇',
            title: 'Subte',
            total: sortedSubteStations.length,
            items: sortedSubteStations.slice(0, 5).map(st => stationItem(st, '#9333ea', st.lineShort ? `Línea ${st.lineShort}` : 'Subte'))
        });
    }

    if (isNearbySliceEnabled('train')) {
        sections.push({
            key: 'train',
            icon: '🚆',
            title: 'Trenes',
            total: sortedTrainStations.length,
            items: sortedTrainStations.slice(0, 5).map(st => stationItem(st, '#0ea5e9', st.lineName || (st.lineShort ? `Línea ${st.lineShort}` : 'Tren')))
        });
    }

    if (isNearbySliceEnabled('busVehicles') || isNearbySliceEnabled('busStops')) {
        const busLines = new Map();
        const touchLine = (rawLabel, distance, kind) => {
            const label = (rawLabel || '').toString().trim();
            if (!label || label === '?' || label === '??') return;
            const { baseLabel, branch } = parseNearbyBusLine(label);
            const key = typeof normalizeLineToken === 'function' ? normalizeLineToken(baseLabel) : baseLabel.toLowerCase();
            if (!key) return;
            const dist = Number.isFinite(Number(distance)) ? Number(distance) : Number.POSITIVE_INFINITY;
            let entry = busLines.get(key);
            if (!entry) {
                entry = { label: baseLabel, branches: new Set(), liveCount: 0, stopCount: 0, distance: dist };
                busLines.set(key, entry);
            }
            if (branch) entry.branches.add(branch);
            if (kind === 'live') entry.liveCount += 1;
            else if (kind === 'stop') entry.stopCount += 1;
            if (dist < entry.distance) entry.distance = dist;
        };

        sortedBusVehicles.forEach(item => touchLine(item.line, item.distance, 'live'));
        sortedBusStops.forEach(stop => {
            (Array.isArray(stop.lines) ? stop.lines : []).forEach(line => touchLine(line, stop.distance, 'stop'));
        });

        const busItems = [...busLines.values()]
            .sort((a, b) => (a.distance - b.distance) || a.label.localeCompare(b.label, 'es', { numeric: true }))
            .map(entry => ({
                badge: entry.label,
                badgeColor: getColor('bus', entry.label),
                title: `Línea ${entry.label}`,
                meta: formatNearbyBusMeta(entry),
                value: Number.isFinite(entry.distance) ? formatDistance(entry.distance) : '',
                valueTone: 'distance',
                fav: typeof getBusLineFavoriteTarget === 'function' ? getBusLineFavoriteTarget(entry.label) : null
            }));

        const hasOverflow = busItems.length > NEARBY_BUS_COLLAPSED_LIMIT;
        sections.push({
            key: 'bus',
            icon: '🚌',
            title: 'Colectivos',
            total: busItems.length,
            expandable: hasOverflow,
            items: hasOverflow && !nearbyBusExpanded ? busItems.slice(0, NEARBY_BUS_COLLAPSED_LIMIT) : busItems
        });
    }

    if (isNearbySliceEnabled('bike')) {
        sections.push({
            key: 'bike',
            icon: '🚲',
            title: 'Ecobici',
            total: sortedBikeStations.length,
            items: sortedBikeStations.slice(0, 6).map(st => {
                const bikes = Math.max(0, Number(st.bikesAvailable || 0));
                const cleanName = (typeof getBikeStationSearchName === 'function' ? getBikeStationSearchName(st.name) : st.name) || st.name || 'Estación';
                return {
                    badge: '🚲',
                    badgeIcon: true,
                    badgeColor: '#10b981',
                    title: cleanName,
                    value: `${bikes} ${bikes === 1 ? 'bici' : 'bicis'}`,
                    valueTone: 'bike',
                    distance: formatDistance(st.distance),
                    fav: favTarget('bike', st)
                };
            })
        });
    }
    return sections;
}

// Re-render completo del contenedor (son pocas filas); se conserva el foco en la sección enfocada.
function renderNearbyDetails(results) {
    const container = document.getElementById('nearby-container');
    if (!container) return;

    const sortMode = getNearbySortMode();
    nearbyTargetsByKey = new Map();
    const sections = buildNearbySections(results, sortMode);
    if (sections.length === 0) {
        container.innerHTML = '<p class="nearby-empty">No hay funcionalidades de cercanos habilitadas.</p>';
        return;
    }

    const totalMatches = sections.reduce((acc, section) => acc + section.total, 0);
    const radiusMeters = Number(results.radiusMeters) || getNearbyRadius();
    const radiusLabel = formatNearbyRadiusLabel(radiusMeters);
    const isLoading = !!globalThis.nearbyState?.loading;
    nearbySummaryText = totalMatches > 0
        ? `${totalMatches} ${totalMatches === 1 ? 'resultado' : 'resultados'} a menos de ${radiusLabel}`
        : `Sin resultados a menos de ${radiusLabel}`;
    if (isNearbyPanelOpen && typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(totalMatches, { loading: isLoading });

    const focusedSection = document.activeElement?.closest?.('#nearby-container .nearby-section > summary')
        ? document.activeElement.parentElement.dataset.section
        : null;

    let bodyHtml;
    if (totalMatches === 0) {
        bodyHtml = isLoading ? buildNearbySkeletonHtml(3) : buildNearbyEmptyHtml(radiusMeters);
    } else {
        bodyHtml = `
            <p class="nearby-summary">${nearbySummaryText}</p>
            <div class="nearby-sections">${sections.map(section => buildNearbySectionHtml(section)).join('')}</div>`;
    }

    container.innerHTML = `${buildNearbyLocationHintHtml(results.center)}${bodyHtml}`;
    if (focusedSection) container.querySelector(`[data-section="${focusedSection}"] > summary`)?.focus({ preventScroll: true });
}


function closeNearbyPanel(options = {}) {
    const { restoreFilters = true } = options;
    const wasOpen = isNearbyPanelOpen;
    nearbyRefreshRequestId += 1;
    isNearbyPanelOpen = false;
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('nearby', false);
    }

    const panel = document.getElementById('nearby-panel');
    if (panel) {
        panel.classList.remove('is-open');
    }

    clearNearbyMapOverlay();
    globalThis.nearbyState.active = false;
    globalThis.nearbyState.lastResults = null;
    globalThis.nearbyState.areaCenter = null;
    globalThis.nearbyState.loading = false;
    globalThis.nearbyState.loadingRequestId = 0;
    if (typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(null);
    if (typeof clearSourceError === 'function') clearSourceError('nearby');

    const savedTypes = nearbySavedActiveTypes;
    nearbySavedActiveTypes = null;
    if (!wasOpen) return;

    setNearbyStatusValue('LIVE');
    if (restoreFilters && savedTypes) {
        restoreMainTransportFilters(savedTypes).catch(() => {});
    }
}

async function openNearbyPanel(options = {}) {
    if (!isFeatureEnabled('nearbyPanel')) return;

    const { silentRefresh = false, keepAreaCenter = false } = options;

    if (typeof closeFavoritesPanel === 'function') {
        closeFavoritesPanel();
    }
    if (typeof closePlaceCard === 'function') {
        closePlaceCard();
    }
    const alertsPanel = document.getElementById('alerts-panel');
    const isAlertsOpen = alertsPanel?.classList?.contains('is-open');
    if (isAlertsOpen && typeof toggleAlertPanel === 'function') {
        await toggleAlertPanel();
    }
    if (typeof closeDirectionsPanel === 'function') {
        closeDirectionsPanel();
    }

    isNearbyPanelOpen = true;
    if (typeof setDashboardActionActive === 'function') {
        setDashboardActionActive('nearby', true);
    }

    const panel = document.getElementById('nearby-panel');
    if (!panel) return;

    deactivateMainTransportFilters();
    panel.classList.add('is-open');
    if (typeof setMapStatusNearbyCount === 'function') setMapStatusNearbyCount(0, { loading: true });
    initNearbyControls();
    await refreshNearbyTransport({ silent: silentRefresh, keepAreaCenter });
}

async function searchNearbyInMapArea() {
    if (!isFeatureEnabled('nearbyPanel')) return;
    const center = getNearbyCenterFromMapFallback();
    if (!center) return;

    globalThis.nearbyState.areaCenter = center;
    if (!isNearbyPanelOpen) {
        await openNearbyPanel({ keepAreaCenter: true });
        return;
    }
    await refreshNearbyTransport({ allowLocatePrompt: false, keepAreaCenter: true });
}

async function toggleNearbyPanel() {
    if (!isFeatureEnabled('nearbyPanel')) return;

    if (isNearbyPanelOpen) {
        closeNearbyPanel();
        return;
    }

    await openNearbyPanel();
}

async function activateNearbyFromLocation() {
    if (!isFeatureEnabled('nearbyPanel')) return;

    if (!isNearbyPanelOpen) {
        await openNearbyPanel();
        return;
    }

    await refreshNearbyTransport({ allowLocatePrompt: false });
}

Object.assign(globalThis, { clampNearbyRadius, getNearbyRadius, getNearbyRadiusOptions, formatNearbyRadiusLabel, renderNearbyRadiusChips, getNearbySortMode, setNearbyRadius, setNearbySortMode, handleNearbyContainerClick, initNearbyControls, formatDistance, getEtaMinutes, getNearbyItemEtaMinutes, sortNearbyItems, formatNearbyEta, buildNearbyItemHtml, isNearbySectionOpen, buildNearbySectionHtml, buildNearbyLocationHintHtml, buildNearbyEmptyHtml, renderNearbyLocationRequired, buildNearbySkeletonHtml, parseNearbyBusLine, formatNearbyBusMeta, buildNearbySections, renderNearbyDetails, closeNearbyPanel, openNearbyPanel, searchNearbyInMapArea, toggleNearbyPanel, activateNearbyFromLocation });
export { clampNearbyRadius, getNearbyRadius, getNearbyRadiusOptions, formatNearbyRadiusLabel, renderNearbyRadiusChips, getNearbySortMode, setNearbyRadius, setNearbySortMode, handleNearbyContainerClick, initNearbyControls, formatDistance, getEtaMinutes, getNearbyItemEtaMinutes, sortNearbyItems, formatNearbyEta, buildNearbyItemHtml, isNearbySectionOpen, buildNearbySectionHtml, buildNearbyLocationHintHtml, buildNearbyEmptyHtml, renderNearbyLocationRequired, buildNearbySkeletonHtml, parseNearbyBusLine, formatNearbyBusMeta, buildNearbySections, renderNearbyDetails, closeNearbyPanel, openNearbyPanel, searchNearbyInMapArea, toggleNearbyPanel, activateNearbyFromLocation };
