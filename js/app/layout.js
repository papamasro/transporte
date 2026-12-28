// Superficie única de la app: hoja inferior en mobile (< 768px) y panel flotante desde 768px.
// Cercanos y alertas son vistas dentro de la hoja (clase is-open en #nearby-panel / #alerts-panel):
// al abrir una, la vista principal queda oculta e inert. También: menú "Más opciones", línea de estado
// ("1.234 en vista · hace 12 s") y los márgenes del mapa tapados por la hoja.

const SHEET_MEDIA_QUERY = '(max-width: 767px)';
const SHEET_STATES = ['peek', 'half', 'full'];
const SHEET_DRAG_THRESHOLD_PX = 6;
const SHEET_FLING_VELOCITY = 0.45;
const MAP_STATUS_TICK_MS = 5000;

const SHEET_VIEWS = [
    { name: 'place', panelId: 'place-panel', openerId: 'search' },
    { name: 'favorites', panelId: 'favorites-panel', openerId: 'action-favorites' },
    { name: 'nearby', panelId: 'nearby-panel', openerId: 'action-nearby' },
    { name: 'alerts', panelId: 'alerts-panel', openerId: 'action-alerts' },
    { name: 'directions', panelId: 'directions-panel', openerId: 'action-directions' }
];

const layoutState = {
    sheetState: 'half',
    view: 'main',
    heights: { peek: 0, half: 0, full: 0 },
    offset: 0,
    drag: null,
    suppressHandleClick: false,
    lastUpdateAt: 0,
    statusCount: null,
    statusHiddenByZoom: false,
    offscreenBuses: null, // { total, inView, query, coords }
    panelMinimized: false,
    // Con cercanos abierto la capa principal está apagada: la línea de estado cuenta lo cercano.
    nearbyCount: null,
    nearbyLoading: false,
    directionsContext: null,
    remeasureFrame: 0,
    wizardInputFocused: false,
    wizardBlurTimer: 0
};

function isSheetMode() {
    return globalThis.matchMedia?.(SHEET_MEDIA_QUERY)?.matches === true;
}

function getSheetElements() {
    return {
        sheet: document.getElementById('app-sheet'),
        body: document.getElementById('sheet-body'),
        dragZone: document.getElementById('sheet-drag-zone'),
        handle: document.getElementById('panel-toggle'),
        content: document.getElementById('panel-content') || document.getElementById('sheet-body'),
        mainView: document.getElementById('view-main')
    };
}

function getActiveViewElement() {
    const view = SHEET_VIEWS.find(item => item.name === layoutState.view);
    return document.getElementById(view ? view.panelId : 'view-main');
}

// ─── Alturas y posición de la hoja ───────────────────────────────────────────

function readSafeAreaTop(sheet) {
    return Number.parseFloat(getComputedStyle(sheet).getPropertyValue('--safe-top')) || 0;
}

function readSafeAreaBottom(sheet) {
    return Number.parseFloat(getComputedStyle(sheet).getPropertyValue('--safe-bottom')) || 0;
}

function isWizardSheetMode() {
    // Eliminamos el modal flotante centrado en mobile: el mapa queda siempre protagonista y la hoja es arrastrable abajo.
    return false;
}

function positionWizardModal() {
    const { sheet } = getSheetElements();
    if (!sheet) return;
    if (!isWizardSheetMode()) {
        sheet.style.removeProperty('--wizard-top');
        sheet.style.removeProperty('--wizard-max-h');
        delete sheet.dataset.inputFocused;
        return;
    }

    const vv = globalThis.visualViewport;
    const layoutH = globalThis.innerHeight || document.documentElement.clientHeight || 800;
    const vvHeight = vv?.height || layoutH;
    const vvTop = vv?.offsetTop || 0;
    const keyboardShrunk = vvHeight < layoutH * 0.78;
    const safeTop = readSafeAreaTop(sheet);
    const safeBottom = keyboardShrunk ? 0 : readSafeAreaBottom(sheet);
    const topMargin = Math.round(safeTop + 12);
    const bottomMargin = Math.round(safeBottom + 12);
    const available = Math.max(220, Math.round(vvHeight - topMargin - bottomMargin));

    sheet.dataset.inputFocused = String(!!layoutState.wizardInputFocused);
    sheet.style.setProperty('--wizard-max-h', `${available}px`);

    const modalHeight = Math.min(sheet.offsetHeight || available, available);
    // Cuando el usuario toca un campo para escribir en mobile, si el teclado aún no redujo visualViewport
    // (o es un teclado superpuesto), centramos el modal en el tercio/mitad superior para dejar lugar al teclado y sugerencias.
    const centeringSpace = (layoutState.wizardInputFocused && !keyboardShrunk)
        ? Math.min(available, Math.round(layoutH * 0.62))
        : available;
    const centeredTop = Math.round(vvTop + topMargin + Math.max(0, (centeringSpace - modalHeight) / 2));
    sheet.style.setProperty('--wizard-top', `${centeredTop}px`);
}

function ensureWizardInputVisible(inputEl) {
    const { body } = getSheetElements();
    if (!body || !inputEl || !isWizardSheetMode()) return;
    const anchor = inputEl.closest?.('.dir-autocomplete-anchor') || inputEl;
    const bodyRect = body.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    if (!bodyRect.height || !anchorRect.height) return;
    const targetTop = body.scrollTop + (anchorRect.top - bodyRect.top) - 10;
    const needsScrollUp = anchorRect.top < bodyRect.top + 8;
    const needsScrollDown = anchorRect.bottom > bodyRect.bottom - 8;
    if (needsScrollUp || needsScrollDown) {
        body.scrollTop = Math.max(0, Math.round(targetTop));
    }
}

function setWizardInputFocused(focused, inputEl = null, { immediate = false } = {}) {
    if (layoutState.wizardBlurTimer) {
        clearTimeout(layoutState.wizardBlurTimer);
        layoutState.wizardBlurTimer = 0;
    }
    if (focused) {
        layoutState.wizardInputFocused = true;
        if (isWizardSheetMode()) {
            positionWizardModal();
            requestAnimationFrame(() => {
                positionWizardModal();
                if (inputEl) ensureWizardInputVisible(inputEl);
            });
        }
        return;
    }
    const clearFocus = () => {
        layoutState.wizardBlurTimer = 0;
        if (!immediate) {
            const active = document.activeElement;
            if (active?.id === 'directions-origin' || active?.id === 'directions-dest') return;
        }
        layoutState.wizardInputFocused = false;
        if (isWizardSheetMode()) positionWizardModal();
    };
    if (immediate || typeof setTimeout !== 'function') {
        clearFocus();
        return;
    }
    // Pequeña demora al desenfocar: evita que el modal se mueva antes de registrar el tap sobre una sugerencia.
    layoutState.wizardBlurTimer = setTimeout(clearFocus, 160);
}

function measureDirectionsTopBarHeight() {
    const dirBar = document.getElementById('directions-top-bar');
    const root = document.documentElement;
    if (!dirBar || dirBar.hidden) {
        root.style.setProperty('--dir-top-bar-h', '0px');
        return 0;
    }
    const h = Math.round(dirBar.getBoundingClientRect().height || 0);
    root.style.setProperty('--dir-top-bar-h', `${h}px`);
    return h;
}

function measureSheetHeights() {
    const { sheet, body } = getSheetElements();
    if (!sheet || !body) return;
    const full = sheet.offsetHeight;
    const activeView = getActiveViewElement();
    const peekEnd = activeView?.querySelector('[data-peek-end]');
    const bodyTop = body.getBoundingClientRect().top - sheet.getBoundingClientRect().top;
    const peekEndBottom = peekEnd
        ? peekEnd.getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop
        : 0;
    const safeBottom = readSafeAreaBottom(sheet);
    const isDirectionsEmpty = layoutState.view === 'directions' && sheet.dataset?.directionsEmpty === 'true';
    if (isDirectionsEmpty) {
        const emptyH = Math.min(full, Math.max(58, Math.round(bodyTop + Math.max(peekEndBottom, 26) + 12 + safeBottom)));
        layoutState.heights = { peek: emptyH, half: emptyH, full };
        return;
    }
    const minPeek = layoutState.view === 'directions' ? 92 : (layoutState.view === 'place' ? 148 : 88);
    const peek = Math.min(full, Math.max(minPeek, Math.round(bodyTop + peekEndBottom + 14 + safeBottom)));
    if (layoutState.view === 'place') {
        const placeH = Math.min(full, Math.max(peek, Math.round(bodyTop + (activeView?.offsetHeight || 140) + 20 + safeBottom)));
        layoutState.heights = { peek: placeH, half: placeH, full: placeH };
        return;
    }
    const halfRatio = layoutState.view === 'directions' ? 0.38 : 0.52;
    const half = Math.min(full, Math.max(peek + 80, Math.round(globalThis.innerHeight * halfRatio)));
    layoutState.heights = { peek, half, full };
}

function getSheetOffsetFor(state) {
    const { full } = layoutState.heights;
    return Math.max(0, full - (layoutState.heights[state] || 0));
}

function applySheetOffset(offset) {
    const { sheet } = getSheetElements();
    if (!sheet) return;
    layoutState.offset = offset;
    sheet.style.setProperty('--sheet-offset', `${Math.round(offset)}px`);
}

function applySheetInsets() {
    const root = document.documentElement;
    const { sheet } = getSheetElements();
    measureDirectionsTopBarHeight();
    if (!isSheetMode() || layoutState.view === 'main') {
        root.style.setProperty('--map-inset-bottom', '0px');
        sheet?.style.setProperty('--sheet-hidden', '0px');
        if (!isSheetMode()) sheet?.style.removeProperty('--sheet-hidden');
        return;
    }
    const visible = layoutState.heights[layoutState.sheetState] || 0;
    const inset = Math.min(visible, layoutState.heights.half || visible);
    root.style.setProperty('--map-inset-bottom', `${Math.round(inset)}px`);
    sheet?.style.setProperty('--sheet-hidden', `${Math.round(getSheetOffsetFor(layoutState.sheetState))}px`);
}

function getMapObscuredInsets() {
    const topEl = layoutState.view === 'directions'
        ? document.getElementById('directions-top-bar')
        : document.getElementById('top-shell');
    const topRect = topEl && !topEl.hidden && topEl.dataset?.hidden !== 'true'
        ? topEl.getBoundingClientRect()
        : null;
    const topInset = isSheetMode() && topRect ? Math.round(Math.max(0, topRect.bottom)) : (topRect ? 68 : 0);
    if (!isSheetMode() || layoutState.view === 'main') return { top: topInset, bottom: 0 };
    const visible = layoutState.heights[layoutState.sheetState] || 0;
    return { top: topInset, bottom: Math.min(visible, layoutState.heights.half || visible) };
}

// Centro a usar para que `latLng` quede en el medio de la parte visible del mapa (no bajo la hoja).
function getVisibleMapCenter(latLng, zoom) {
    const insets = getMapObscuredInsets();
    if (!map || !insets.bottom) return latLng;
    const targetZoom = Number.isFinite(zoom) ? zoom : map.getZoom();
    const point = map.project(L.latLng(latLng), targetZoom).add([0, insets.bottom / 2]);
    return map.unproject(point, targetZoom);
}

// Punto del mapa en el centro de la parte visible (sobre la hoja).
function getVisibleViewCenter() {
    if (!map) return null;
    const insets = getMapObscuredInsets();
    const center = map.getCenter();
    if (!insets.bottom) return center;
    return map.containerPointToLatLng(map.latLngToContainerPoint(center).subtract([0, insets.bottom / 2]));
}

function syncSheetA11y() {
    const { handle, content, sheet } = getSheetElements();
    const collapsed = isSheetMode() && layoutState.sheetState === 'peek' && layoutState.view !== 'place';
    if (sheet) {
        sheet.dataset.sheetState = layoutState.sheetState;
        sheet.dataset.wizard = String(isWizardSheetMode());
    }
    if (handle) {
        handle.setAttribute('aria-expanded', String(!collapsed));
        handle.setAttribute('aria-label', collapsed ? 'Expandir panel' : 'Contraer panel');
    }
    if (content) {
        if (collapsed && content.contains(document.activeElement)) handle?.focus({ preventScroll: true });
        content.inert = collapsed;
    }
}

function syncPanelMinimized() {
    const sheet = document.getElementById('app-sheet');
    const button = document.getElementById('panel-minimize');
    if (!sheet || !button) return;
    const minimized = !isSheetMode() && layoutState.panelMinimized;
    sheet.dataset.panelMinimized = String(minimized);
    button.setAttribute('aria-expanded', String(!minimized));
    button.setAttribute('aria-label', minimized ? 'Expandir panel' : 'Minimizar panel');
    button.title = minimized ? 'Expandir panel' : 'Minimizar panel';
}

function toggleDesktopPanel() {
    if (isSheetMode()) return;
    layoutState.panelMinimized = !layoutState.panelMinimized;
    syncPanelMinimized();
    closeAppMenu();
}

function setSheetState(state, options = {}) {
    if (!SHEET_STATES.includes(state)) return;
    const { sheet, body } = getSheetElements();
    layoutState.sheetState = state;
    const wizardMode = isWizardSheetMode();
    if (sheet) sheet.dataset.wizard = String(wizardMode);
    if (isSheetMode()) {
        if (wizardMode) {
            positionWizardModal();
        } else {
            sheet?.style.removeProperty('--wizard-top');
            sheet?.style.removeProperty('--wizard-max-h');
            if (sheet?.dataset) delete sheet.dataset.inputFocused;
            measureSheetHeights();
            applySheetOffset(getSheetOffsetFor(state));
            if (state === 'peek' && body) body.scrollTop = 0;
        }
    }
    syncSheetA11y();
    applySheetInsets();
    if (typeof globalThis.updateDirectionsMapBanner === 'function') globalThis.updateDirectionsMapBanner();
    if (!options.silent) closeAppMenu();
}

// Cambió el alto de lo que se ve contraído (p. ej. aparece un aviso arriba): se vuelve a medir.
function remeasureSheet() {
    cancelAnimationFrame(layoutState.remeasureFrame);
    layoutState.remeasureFrame = requestAnimationFrame(() => setSheetState(layoutState.sheetState, { silent: true }));
}

function stepSheetState(direction) {
    const index = SHEET_STATES.indexOf(layoutState.sheetState);
    const next = SHEET_STATES[Math.min(SHEET_STATES.length - 1, Math.max(0, index + direction))];
    setSheetState(next);
}

// Botón del asa: contraída -> media; abierta -> contraída.
function togglePanel() {
    if (!isSheetMode() || isWizardSheetMode()) return;
    setSheetState(layoutState.sheetState === 'peek' ? 'half' : 'peek');
}

function expandSheetIfCollapsed() {
    if (isSheetMode() && layoutState.sheetState === 'peek') setSheetState('half');
    if (!isSheetMode() && layoutState.panelMinimized) {
        layoutState.panelMinimized = false;
        syncPanelMinimized();
    }
}

function resetSheetDrag() {
    const drag = layoutState.drag;
    if (!drag) return;
    layoutState.drag = null;
    const { sheet, dragZone } = getSheetElements();
    if (dragZone?.hasPointerCapture?.(drag.pointerId)) {
        try { dragZone.releasePointerCapture(drag.pointerId); } catch {}
    }
    sheet?.classList.remove('is-dragging');
    if (drag.moved) setSheetState(pickSheetSnap(layoutState.offset, 0), { silent: true });
}

// ─── Arrastre (pointer events) ───────────────────────────────────────────────

function isSheetDragExcluded(target) {
    return !!target?.closest?.('input, select, textarea, a, [role="menu"], button:not(#panel-toggle)');
}

function onSheetPointerDown(event) {
    if (!isSheetMode() || isWizardSheetMode() || layoutState.drag) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (isSheetDragExcluded(event.target)) return;
    const { dragZone } = getSheetElements();
    measureSheetHeights();
    layoutState.drag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startOffset: getSheetOffsetFor(layoutState.sheetState),
        lastY: event.clientY,
        lastT: performance.now(),
        velocity: 0,
        moved: false
    };
}

function onSheetPointerMove(event) {
    const drag = layoutState.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(dy) < SHEET_DRAG_THRESHOLD_PX) return;
    // La captura recién al empezar a arrastrar: con captura desde el pointerdown, Chrome manda el click
    // de un simple toque a la zona de arrastre en vez de al asa.
    if (!drag.moved) {
        drag.moved = true;
        const { sheet, dragZone } = getSheetElements();
        sheet?.classList.add('is-dragging');
        dragZone?.setPointerCapture?.(event.pointerId);
    }
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastT);
    drag.velocity = drag.velocity * 0.4 + ((event.clientY - drag.lastY) / dt) * 0.6;
    drag.lastY = event.clientY;
    drag.lastT = now;

    const minOffset = 0;
    const maxOffset = getSheetOffsetFor('peek');
    let offset = drag.startOffset + dy;
    // Resistencia elástica fuera de los extremos.
    if (offset < minOffset) offset = minOffset - Math.sqrt(minOffset - offset) * 2;
    if (offset > maxOffset) offset = maxOffset + Math.sqrt(offset - maxOffset) * 2;
    applySheetOffset(offset);
    event.preventDefault();
}

function pickSheetSnap(offset, velocity) {
    const visible = layoutState.heights.full - offset;
    const ordered = SHEET_STATES.map(state => ({ state, height: layoutState.heights[state] }));
    if (Math.abs(velocity) > SHEET_FLING_VELOCITY) {
        // Hacia arriba (velocidad negativa): el siguiente estado más alto que lo visible; hacia abajo, el más bajo.
        if (velocity < 0) return (ordered.find(item => item.height > visible + 8) || ordered.at(-1)).state;
        return ([...ordered].reverse().find(item => item.height < visible - 8) || ordered[0]).state;
    }
    return ordered.reduce((best, item) => (Math.abs(item.height - visible) < Math.abs(best.height - visible) ? item : best)).state;
}

function onSheetPointerUp(event) {
    const drag = layoutState.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    layoutState.drag = null;
    const { sheet, dragZone } = getSheetElements();
    if (dragZone?.hasPointerCapture?.(event.pointerId)) dragZone.releasePointerCapture(event.pointerId);
    sheet?.classList.remove('is-dragging');
    if (!drag.moved) return;
    // El pointerup de un arrastre sobre el asa dispara además un click: no debe alternar el estado.
    layoutState.suppressHandleClick = true;
    setTimeout(() => { layoutState.suppressHandleClick = false; }, 0);
    setSheetState(pickSheetSnap(layoutState.offset, event.type === 'pointercancel' ? 0 : drag.velocity));
}

function onSheetHandleKeyDown(event) {
    if (!isSheetMode() || isWizardSheetMode()) return;
    if (event.key === 'ArrowUp') stepSheetState(1);
    else if (event.key === 'ArrowDown') stepSheetState(-1);
    else if (event.key === 'Home') setSheetState('full');
    else if (event.key === 'End') setSheetState('peek');
    else return;
    event.preventDefault();
}

// ─── Vistas (principal / cercanos / alertas) ─────────────────────────────────

function getFocusHomeTarget() {
    const { handle } = getSheetElements();
    if (handle && handle.getClientRects().length > 0) return handle;
    return document.getElementById('brand-title');
}

// Destino de foco cuando el elemento enfocado desaparece (modal cerrado, vista cerrada, etc.).
function focusAppHome() {
    getFocusHomeTarget()?.focus({ preventScroll: true });
}

function isFocusLost(container) {
    const active = document.activeElement;
    return !active || active === document.body || (!!container && container.contains(active));
}

function syncSheetViews() {
    const { mainView, body, sheet } = getSheetElements();
    const openViews = SHEET_VIEWS.filter(view => document.getElementById(view.panelId)?.classList.contains('is-open'));
    const openView = openViews.at(-1) || null;
    const nextView = openView ? openView.name : 'main';

    // Nunca dejar dos vistas marcadas como abiertas al mismo tiempo (evita botones bloqueados o estados desincronizados).
    if (openViews.length > 1) {
        openViews.slice(0, -1).forEach(view => {
            document.getElementById(view.panelId)?.classList.remove('is-open');
        });
    }

    SHEET_VIEWS.forEach(view => {
        const panel = document.getElementById(view.panelId);
        if (panel) panel.inert = view.name !== nextView;
    });

    const topShell = document.getElementById('top-shell');
    const dirBar = document.getElementById('directions-top-bar');
    const isDirections = nextView === 'directions';
    if (topShell) {
        topShell.dataset.hidden = String(isDirections);
        topShell.inert = isDirections;
    }
    if (dirBar) {
        dirBar.hidden = !isDirections;
        dirBar.inert = !isDirections;
    }
    if (document.body?.dataset) {
        document.body.dataset.appView = nextView;
    }

    if (nextView === layoutState.view) {
        measureDirectionsTopBarHeight();
        return;
    }

    const previous = SHEET_VIEWS.find(view => view.name === layoutState.view);
    const previousPanel = previous ? document.getElementById(previous.panelId) : mainView;
    const focusWasInsidePrevious = !!previousPanel && document.activeElement !== document.body && previousPanel.contains(document.activeElement);
    const focusWasInOpener = !!openView?.openerId && document.activeElement?.id === openView.openerId;
    layoutState.view = nextView;
    if (sheet) {
        sheet.dataset.view = nextView;
        sheet.inert = nextView === 'main';
    }
    if (mainView) {
        mainView.classList.toggle('is-open', nextView === 'main');
        mainView.inert = nextView !== 'main';
    }
    if (body) body.scrollTop = 0;

    if (nextView === 'main') {
        if (focusWasInsidePrevious && previous) {
            const opener = document.getElementById(previous.openerId);
            if (opener && opener.getClientRects().length > 0 && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
            else focusAppHome();
        }
    } else {
        if (isSheetMode()) {
            layoutState.sheetState = nextView === 'place' ? 'peek' : 'half';
        } else if (layoutState.panelMinimized) {
            layoutState.panelMinimized = false;
            syncPanelMinimized();
        }
        if (focusWasInsidePrevious || focusWasInOpener) {
            if (nextView === 'directions') {
                const targetInput = !globalThis.directionsState?.origin
                    ? document.getElementById('directions-origin')
                    : document.getElementById('directions-dest');
                targetInput?.focus?.({ preventScroll: true });
            } else {
                document.querySelector(`#${openView.panelId} .back-btn, #${openView.panelId} #place-close`)?.focus({ preventScroll: true });
            }
        }
    }
    requestAnimationFrame(() => {
        measureDirectionsTopBarHeight();
        setSheetState(layoutState.sheetState, { silent: true });
    });
}

const LIVE_TYPE_LABELS = {
    bus: 'Colectivos',
    subte: 'Subte',
    train: 'Trenes',
    bike: 'Ecobici'
};

let lastLiveTypesSnapshot = null;

function updateLiveSummary(types = lastLiveTypesSnapshot) {
    const el = document.getElementById('live-summary');
    if (!el) return;
    if (types) lastLiveTypesSnapshot = { ...types };
    const searchVal = (document.getElementById('search')?.value || '').trim();
    el.textContent = searchVal
        ? `Filtro: ${searchVal} · Colectivos, subte, trenes y bici`
        : 'Colectivos, subte, trenes, bici y buscador';
}

function updateSearchSummary() {
    updateLiveSummary();
}

async function closeActiveSubViews(exceptName = '') {
    if (exceptName !== 'place' && typeof closePlaceCard === 'function' && document.getElementById('place-panel')?.classList.contains('is-open')) {
        closePlaceCard();
    }
    if (exceptName !== 'favorites' && typeof closeFavoritesPanel === 'function' && document.getElementById('favorites-panel')?.classList.contains('is-open')) {
        closeFavoritesPanel();
    }
    if (exceptName !== 'directions' && typeof closeDirectionsPanel === 'function' && document.getElementById('directions-panel')?.classList.contains('is-open')) {
        closeDirectionsPanel();
    }
    if (exceptName !== 'alerts' && typeof toggleAlertPanel === 'function' && document.getElementById('alerts-panel')?.classList.contains('is-open')) {
        await toggleAlertPanel();
    }
    if (exceptName !== 'nearby' && typeof closeNearbyPanel === 'function' && document.getElementById('nearby-panel')?.classList.contains('is-open')) {
        await closeNearbyPanel();
    }
}

async function toggleLivePanel() {
    // En la nueva UX estilo Google Maps las capas y el buscador ya flotan directo sobre el mapa:
    // cerrar subvistas y enfocar el buscador universal.
    await closeActiveSubViews('');
    document.getElementById('search')?.focus({ preventScroll: true });
}

function setupSheetViews() {
    const observer = new MutationObserver(syncSheetViews);
    SHEET_VIEWS.forEach(view => {
        const panel = document.getElementById(view.panelId);
        if (panel) observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (layoutState.view === 'live') {
            event.preventDefault();
            toggleLivePanel();
        }
    });
    syncSheetViews();
}

// ─── Menú "Más opciones" ─────────────────────────────────────────────────────

function getAppMenuItems() {
    const menu = document.getElementById('app-menu');
    if (!menu) return [];
    return [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')]
        .filter(item => !item.disabled && item.getClientRects().length > 0);
}

function isAppMenuOpen() {
    const menu = document.getElementById('app-menu');
    return !!menu && !menu.hidden;
}

function constrainAppMenuToViewport(menu, button) {
    const mobile = globalThis.matchMedia?.('(max-width: 767px)').matches;
    const buttonRect = button.getBoundingClientRect();
    const viewportHeight = globalThis.visualViewport?.height || globalThis.innerHeight;
    const spaceAbove = buttonRect.top - 12;
    const spaceBelow = viewportHeight - buttonRect.bottom - 12;
    const opensUp = mobile && spaceAbove > spaceBelow;
    menu.dataset.openDirection = opensUp ? 'up' : 'down';
    const availableHeight = opensUp ? spaceAbove : spaceBelow;

    if (availableHeight < menu.scrollHeight) {
        menu.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`;
        menu.style.overflowY = 'auto';
    } else {
        menu.style.removeProperty('max-height');
        menu.style.removeProperty('overflow-y');
    }
}

function openAppMenu(focusIndex = 0) {
    const menu = document.getElementById('app-menu');
    const button = document.getElementById('app-menu-btn');
    if (!menu || !button) return;
    menu.hidden = false;
    constrainAppMenuToViewport(menu, button);
    button.setAttribute('aria-expanded', 'true');
    const items = getAppMenuItems();
    items.at(focusIndex)?.focus({ preventScroll: true });
}

function closeAppMenu(options = {}) {
    const menu = document.getElementById('app-menu');
    const button = document.getElementById('app-menu-btn');
    if (!menu || menu.hidden) return;
    const focusInside = menu.contains(document.activeElement);
    menu.hidden = true;
    menu.style.removeProperty('max-height');
    menu.style.removeProperty('overflow-y');
    button?.setAttribute('aria-expanded', 'false');
    if (options.returnFocus || (focusInside && options.returnFocus !== false)) button?.focus({ preventScroll: true });
}

function moveAppMenuFocus(delta) {
    const items = getAppMenuItems();
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement);
    const next = index < 0 ? 0 : (index + delta + items.length) % items.length;
    items[next].focus({ preventScroll: true });
}

function setupAppMenu() {
    const menu = document.getElementById('app-menu');
    const button = document.getElementById('app-menu-btn');
    if (!menu || !button) return;

    button.addEventListener('click', () => {
        if (isAppMenuOpen()) closeAppMenu({ returnFocus: true });
        else openAppMenu(0);
    });
    button.addEventListener('keydown', event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        openAppMenu(event.key === 'ArrowDown' ? 0 : -1);
    });
    menu.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') moveAppMenuFocus(1);
        else if (event.key === 'ArrowUp') moveAppMenuFocus(-1);
        else if (event.key === 'Home') getAppMenuItems()[0]?.focus();
        else if (event.key === 'End') getAppMenuItems().at(-1)?.focus();
        else if (event.key === 'Escape') closeAppMenu({ returnFocus: true });
        else if (event.key === 'Tab') { closeAppMenu({ returnFocus: false }); return; }
        else return;
        event.preventDefault();
    });
    // Después del onclick del ítem: si la acción movió el foco (p. ej. al banner de privacidad) se respeta.
    menu.addEventListener('click', event => {
        if (!event.target.closest('[role="menuitem"], [role="menuitemradio"]')) return;
        closeAppMenu();
    });
    document.addEventListener('pointerdown', event => {
        if (!isAppMenuOpen() || menu.contains(event.target) || button.contains(event.target)) return;
        closeAppMenu({ returnFocus: false });
    });
}

// ─── Línea de estado ─────────────────────────────────────────────────────────

const mapStatusNumberFormat = new Intl.NumberFormat('es-AR');

function formatRelativeUpdate(timestamp, now = Date.now()) {
    if (!timestamp) return '';
    const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
    if (seconds < 5) return 'recién';
    if (seconds < 60) return `hace ${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `hace ${minutes} min`;
    return `hace ${Math.floor(minutes / 60)} h`;
}

function setTextIfChanged(element, value) {
    if (element && element.textContent !== value) element.textContent = value;
}

function renderMapStatusTime() {
    const element = document.getElementById('last-update');
    setTextIfChanged(element, formatRelativeUpdate(layoutState.lastUpdateAt));
}

// Sin aria-live: se reescribe en cada render/tick. Los cambios de estado los anuncia #status-text.
function renderMapStatusCount() {
    const { statusCount, statusHiddenByZoom, nearbyCount, nearbyLoading, directionsContext, offscreenBuses } = layoutState;
    let text;
    if (nearbyCount !== null) {
        text = nearbyLoading && nearbyCount === 0 ? 'Buscando cerca…' : `${mapStatusNumberFormat.format(nearbyCount)} cerca`;
    } else if (directionsContext) {
        text = directionsContext;
    } else if (offscreenBuses && offscreenBuses.total > 0 && offscreenBuses.inView === 0) {
        text = `0 acá · ${mapStatusNumberFormat.format(offscreenBuses.total)} en otra zona`;
    } else {
        const countText = `${mapStatusNumberFormat.format(statusCount || 0)} en vista`;
        text = countText;
        if (statusHiddenByZoom) text = statusCount > 0 ? `${countText} · Acercá para ver colectivos` : 'Acercá para ver colectivos';
    }
    setTextIfChanged(document.getElementById('unit-count'), text);
    const hint = document.getElementById('map-hint');
    if (hint) hint.hidden = !(statusHiddenByZoom && nearbyCount === null && !directionsContext);

    const offPill = document.getElementById('map-offscreen-pill');
    const offText = document.getElementById('map-offscreen-pill-text');
    const showOffPill = Boolean(
        offscreenBuses && offscreenBuses.total > 0 && offscreenBuses.inView === 0
        && nearbyCount === null && !directionsContext
    );
    if (offPill) offPill.hidden = !showOffPill;
    if (offText && showOffPill) {
        const label = offscreenBuses.query ? ` del ${offscreenBuses.query}` : '';
        offText.textContent = `0 acá · ${mapStatusNumberFormat.format(offscreenBuses.total)}${label} en otra zona`;
    }
}

function setMapStatusOffscreenBuses(info) {
    layoutState.offscreenBuses = info && Number(info.total) > 0 ? info : null;
    renderMapStatusCount();
}

function fitMapToFilteredBuses() {
    const coords = layoutState.offscreenBuses?.coords;
    if (!Array.isArray(coords) || coords.length === 0 || typeof map === 'undefined' || !map) return;
    if (coords.length === 1) {
        map.setView(coords[0], 15, { animate: true });
        return;
    }
    if (typeof fitMapToPoints === 'function') {
        fitMapToPoints(coords);
    } else if (typeof L?.latLngBounds === 'function') {
        map.fitBounds(L.latLngBounds(coords), { padding: [48, 48], maxZoom: 14 });
    }
}

function setMapStatusDirectionsContext(text) {
    const normalized = text ? String(text) : null;
    if (layoutState.directionsContext === normalized) return;
    layoutState.directionsContext = normalized;
    renderMapStatusCount();
}

function setMapStatusCount(count, hiddenByZoom = false) {
    if (layoutState.statusCount === count && layoutState.statusHiddenByZoom === hiddenByZoom) return;
    layoutState.statusCount = count;
    layoutState.statusHiddenByZoom = hiddenByZoom;
    renderMapStatusCount();
}

// count = null vuelve al conteo de la capa principal ("N en vista").
function setMapStatusNearbyCount(count, options = {}) {
    layoutState.nearbyCount = Number.isFinite(Number(count)) && count !== null ? Math.max(0, Number(count)) : null;
    layoutState.nearbyLoading = !!options.loading;
    renderMapStatusCount();
}

function getLastDataUpdateAt() {
    return layoutState.lastUpdateAt;
}

function setMapStatusUpdated(timestamp = Date.now()) {
    layoutState.lastUpdateAt = timestamp;
    const element = document.getElementById('last-update');
    if (element) element.title = `Última actualización: ${new Date(timestamp).toLocaleTimeString('es-AR', { hour12: false })}`;
    renderMapStatusTime();
}

function setupMapStatusTicker() {
    setInterval(() => {
        if (!document.hidden) renderMapStatusTime();
    }, MAP_STATUS_TICK_MS);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) renderMapStatusTime();
    });
}

// ─── Radiogroups (chips y segmentado) ────────────────────────────────────────

// Flechas/Home/End mueven la selección; solo la opción marcada queda en el orden de tabulación.
function setupRadioGroupKeyboard(group, onSelect) {
    if (!group || group.dataset.radioReady === 'true') return;
    group.dataset.radioReady = 'true';
    const options = () => [...group.querySelectorAll('[role="radio"]')].filter(item => !item.disabled);
    group.addEventListener('click', event => {
        const option = event.target.closest('[role="radio"]');
        if (option && group.contains(option)) onSelect(option);
    });
    group.addEventListener('keydown', event => {
        const items = options();
        const index = items.indexOf(document.activeElement);
        if (index < 0) return;
        let next = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % items.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        if (next < 0) return;
        event.preventDefault();
        items[next].focus();
        onSelect(items[next]);
    });
}

function setRadioGroupValue(group, matches) {
    group?.querySelectorAll('[role="radio"]').forEach(option => {
        const checked = !!matches(option);
        option.setAttribute('aria-checked', String(checked));
        option.tabIndex = checked ? 0 : -1;
    });
}

// ─── Layout general ──────────────────────────────────────────────────────────

function applyLayoutMode() {
    const { sheet } = getSheetElements();
    if (!sheet) return;
    sheet.classList.toggle('is-sheet', isSheetMode());
    syncPanelMinimized();
    if (isSheetMode()) {
        setSheetState(layoutState.sheetState, { silent: true });
    } else {
        layoutState.wizardInputFocused = false;
        sheet.style.removeProperty('--sheet-offset');
        sheet.style.removeProperty('--wizard-top');
        sheet.style.removeProperty('--wizard-max-h');
        delete sheet.dataset.inputFocused;
        syncSheetA11y();
        applySheetInsets();
    }
}

// El mapa cambia de tamaño al cruzar breakpoints (barra lateral) o al rotar: Leaflet necesita saberlo.
function setupMapResizeObserver() {
    const element = document.getElementById('map');
    if (!element || typeof ResizeObserver !== 'function') return;
    let frame = 0;
    new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => map?.invalidateSize({ pan: false, debounceMoveend: true }));
    }).observe(element);
}

function setupSheet() {
    const { dragZone, handle } = getSheetElements();
    const minimizeButton = document.getElementById('panel-minimize');
    if (!dragZone || !handle) return;
    dragZone.addEventListener('pointerdown', onSheetPointerDown);
    // En el documento: con mouse, un movimiento rápido sale de la zona antes de tomar la captura.
    document.addEventListener('pointermove', onSheetPointerMove, { passive: false });
    document.addEventListener('pointerup', onSheetPointerUp);
    document.addEventListener('pointercancel', onSheetPointerUp);
    globalThis.addEventListener('blur', resetSheetDrag);
    handle.addEventListener('click', () => {
        if (!layoutState.suppressHandleClick) togglePanel();
    });
    handle.addEventListener('keydown', onSheetHandleKeyDown);
    minimizeButton?.addEventListener('click', toggleDesktopPanel);

    const media = globalThis.matchMedia?.(SHEET_MEDIA_QUERY);
    media?.addEventListener?.('change', applyLayoutMode);
    let resizeFrame = 0;
    const scheduleLayoutRefresh = () => {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
            if (isWizardSheetMode()) {
                positionWizardModal();
                const active = document.activeElement;
                if (active?.id === 'directions-origin' || active?.id === 'directions-dest') {
                    ensureWizardInputVisible(active);
                }
            } else {
                applyLayoutMode();
            }
        });
    };
    globalThis.addEventListener('resize', () => {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(applyLayoutMode);
    });
    globalThis.visualViewport?.addEventListener?.('resize', scheduleLayoutRefresh);
    globalThis.visualViewport?.addEventListener?.('scroll', scheduleLayoutRefresh);

    const dirTopBar = document.getElementById('directions-top-bar');
    if (dirTopBar && typeof ResizeObserver === 'function') {
        let barFrame = 0;
        new ResizeObserver(() => {
            cancelAnimationFrame(barFrame);
            barFrame = requestAnimationFrame(measureDirectionsTopBarHeight);
        }).observe(dirTopBar);
    }

    document.fonts?.ready?.then(applyLayoutMode).catch(() => {});
    applyLayoutMode();
}

function initLayout() {
    setupSheet();
    setupSheetViews();
    setupAppMenu();
    setupMapStatusTicker();
    setupMapResizeObserver();
}

globalThis.togglePanel = togglePanel;
globalThis.setSheetState = setSheetState;
globalThis.getSheetState = () => layoutState.sheetState;
globalThis.getMapObscuredInsets = getMapObscuredInsets;
globalThis.getVisibleMapCenter = getVisibleMapCenter;
globalThis.getVisibleViewCenter = getVisibleViewCenter;
globalThis.focusAppHome = focusAppHome;
globalThis.setMapStatusCount = setMapStatusCount;
globalThis.setMapStatusOffscreenBuses = setMapStatusOffscreenBuses;
globalThis.fitMapToFilteredBuses = fitMapToFilteredBuses;
globalThis.measureDirectionsTopBarHeight = measureDirectionsTopBarHeight;
globalThis.setMapStatusNearbyCount = setMapStatusNearbyCount;
globalThis.setMapStatusDirectionsContext = setMapStatusDirectionsContext;
globalThis.setMapStatusUpdated = setMapStatusUpdated;
globalThis.getLastDataUpdateAt = getLastDataUpdateAt;
globalThis.remeasureSheet = remeasureSheet;
globalThis.positionWizardModal = positionWizardModal;
globalThis.ensureWizardInputVisible = ensureWizardInputVisible;
globalThis.setWizardInputFocused = setWizardInputFocused;
globalThis.closeAppMenu = closeAppMenu;
globalThis.openAppMenu = openAppMenu;
globalThis.toggleLivePanel = toggleLivePanel;
globalThis.updateLiveSummary = updateLiveSummary;
globalThis.updateSearchSummary = updateSearchSummary;

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initLayout);
else initLayout();

Object.assign(globalThis, { isSheetMode, isWizardSheetMode, getSheetElements, getActiveViewElement, readSafeAreaTop, readSafeAreaBottom, positionWizardModal, ensureWizardInputVisible, setWizardInputFocused, measureDirectionsTopBarHeight, measureSheetHeights, getSheetOffsetFor, applySheetOffset, applySheetInsets, getMapObscuredInsets, getVisibleMapCenter, getVisibleViewCenter, syncSheetA11y, syncPanelMinimized, toggleDesktopPanel, setSheetState, remeasureSheet, stepSheetState, togglePanel, expandSheetIfCollapsed, resetSheetDrag, isSheetDragExcluded, onSheetPointerDown, onSheetPointerMove, pickSheetSnap, onSheetPointerUp, onSheetHandleKeyDown, getFocusHomeTarget, focusAppHome, isFocusLost, syncSheetViews, updateLiveSummary, updateSearchSummary, closeActiveSubViews, toggleLivePanel, setupSheetViews, getAppMenuItems, isAppMenuOpen, constrainAppMenuToViewport, openAppMenu, closeAppMenu, moveAppMenuFocus, setupAppMenu, formatRelativeUpdate, setTextIfChanged, renderMapStatusTime, renderMapStatusCount, setMapStatusDirectionsContext, setMapStatusCount, setMapStatusOffscreenBuses, fitMapToFilteredBuses, setMapStatusNearbyCount, getLastDataUpdateAt, setMapStatusUpdated, setupMapStatusTicker, setupRadioGroupKeyboard, setRadioGroupValue, applyLayoutMode, setupMapResizeObserver, setupSheet, initLayout, SHEET_MEDIA_QUERY, SHEET_STATES, SHEET_DRAG_THRESHOLD_PX, SHEET_FLING_VELOCITY, MAP_STATUS_TICK_MS, SHEET_VIEWS, layoutState, LIVE_TYPE_LABELS, mapStatusNumberFormat });
export { isSheetMode, isWizardSheetMode, getSheetElements, getActiveViewElement, readSafeAreaTop, readSafeAreaBottom, positionWizardModal, ensureWizardInputVisible, setWizardInputFocused, measureDirectionsTopBarHeight, measureSheetHeights, getSheetOffsetFor, applySheetOffset, applySheetInsets, getMapObscuredInsets, getVisibleMapCenter, getVisibleViewCenter, syncSheetA11y, syncPanelMinimized, toggleDesktopPanel, setSheetState, remeasureSheet, stepSheetState, togglePanel, expandSheetIfCollapsed, resetSheetDrag, isSheetDragExcluded, onSheetPointerDown, onSheetPointerMove, pickSheetSnap, onSheetPointerUp, onSheetHandleKeyDown, getFocusHomeTarget, focusAppHome, isFocusLost, syncSheetViews, updateLiveSummary, updateSearchSummary, closeActiveSubViews, toggleLivePanel, setupSheetViews, getAppMenuItems, isAppMenuOpen, constrainAppMenuToViewport, openAppMenu, closeAppMenu, moveAppMenuFocus, setupAppMenu, formatRelativeUpdate, setTextIfChanged, renderMapStatusTime, renderMapStatusCount, setMapStatusDirectionsContext, setMapStatusCount, setMapStatusOffscreenBuses, fitMapToFilteredBuses, setMapStatusNearbyCount, getLastDataUpdateAt, setMapStatusUpdated, setupMapStatusTicker, setupRadioGroupKeyboard, setRadioGroupValue, applyLayoutMode, setupMapResizeObserver, setupSheet, initLayout, SHEET_MEDIA_QUERY, SHEET_STATES, SHEET_DRAG_THRESHOLD_PX, SHEET_FLING_VELOCITY, MAP_STATUS_TICK_MS, SHEET_VIEWS, layoutState, LIVE_TYPE_LABELS, mapStatusNumberFormat };
