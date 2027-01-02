// Controles de caminata, binding de eventos DOM y exposición global de Cómo llegar.
// ─── Setup Inicial ───────────────────────────────────────────────────────────

function renderWalkBlocksControl() {
    const group = document.getElementById('directions-walk-group');
    const optLabel = document.getElementById('directions-options-label');
    if (optLabel) optLabel.textContent = `Hasta ${directionsState.walkBlocks} cuadras`;
    if (!group) return;
    if (group.dataset && group.dataset.options !== 'ready') {
        group.dataset.options = 'ready';
        group.innerHTML = WALK_BLOCK_OPTIONS.map(value => {
            const label = WALK_BLOCK_LABELS[value] || `${value} cuadras`;
            return `<button type="button" role="radio" class="dir-inline-walk-chip" data-blocks="${value}" aria-label="${label}, hasta ${value} cuadras">${value} cuadras</button>`;
        }).join('');
    }
    if (typeof setRadioGroupValue === 'function') {
        setRadioGroupValue(group, option => Number(option.dataset.blocks) === directionsState.walkBlocks);
    }
}

function setWalkBlocks(value) {
    const blocks = normalizeWalkBlocks(value);
    const changed = blocks !== directionsState.walkBlocks;
    directionsState.walkBlocks = blocks;
    writeStoredWalkBlocks(blocks);
    renderWalkBlocksControl();
    renderDirectionsTripSummary();
    if (changed && directionsState.origin && directionsState.destination) {
        calculateDirectionsRoutes();
    }
}

function initWalkBlocksControl() {
    directionsState.walkBlocks = readStoredWalkBlocks();
    renderWalkBlocksControl();
    const group = document.getElementById('directions-walk-group');
    if (!group || group.dataset?.walkReady === 'true') return;
    if (group.dataset) group.dataset.walkReady = 'true';
    const options = () => [...(group.querySelectorAll?.('[role="radio"]') || [])].filter(item => !item.disabled);
    group.addEventListener?.('click', event => {
        const option = event.target?.closest?.('[role="radio"]');
        if (!option || !group.contains?.(option)) return;
        const blocks = Number(option.dataset?.blocks ?? option.getAttribute?.('data-blocks'));
        if (Number.isFinite(blocks)) chooseDirectionsWalkBlocks(blocks);
    });
    group.addEventListener?.('keydown', event => {
        const items = options();
        const index = items.indexOf(document.activeElement);
        if (index < 0) return;
        let next = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % items.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        if (next >= 0) {
            event.preventDefault();
            items[next].focus();
            const blocks = Number(items[next].dataset?.blocks ?? items[next].getAttribute?.('data-blocks'));
            if (Number.isFinite(blocks)) setWalkBlocks(blocks);
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            const blocks = Number(items[index].dataset?.blocks ?? items[index].getAttribute?.('data-blocks'));
            if (Number.isFinite(blocks)) chooseDirectionsWalkBlocks(blocks);
        }
    });
}

function initDirectionsEvents() {
    initWalkBlocksControl();
    const originInput = document.getElementById('directions-origin');
    const destInput = document.getElementById('directions-dest');

    const bindEnterSelect = (inputEl, field) => {
        inputEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            const firstValid = (directionsState.lastSuggestions || []).find(item => Number.isFinite(item?.lat) && Number.isFinite(item?.lon));
            if (firstValid && !document.getElementById('directions-suggestions')?.hidden) {
                e.preventDefault();
                selectSuggestion(field, firstValid);
            } else if (inputEl.value.trim().length >= 2) {
                e.preventDefault();
                handleDirectionsInput(field, inputEl.value, { immediate: true });
            }
        });
    };

    const bindBoxFocus = (inputEl) => {
        const box = inputEl?.closest?.('.dir-single-input-box');
        if (!box || box.dataset?.boxFocusReady === 'true') return;
        if (box.dataset) box.dataset.boxFocusReady = 'true';
        box.addEventListener?.('click', (e) => {
            if (e.target?.closest?.('button') || document.activeElement === inputEl) return;
            inputEl.focus?.();
        });
    };

    if (originInput) {
        bindBoxFocus(originInput);
        originInput.addEventListener('input', (e) => {
            clearDirectionsAutoAdvance();
            handleDirectionsInput('origin', e.target.value);
        });
        originInput.addEventListener('focus', () => {
            clearDirectionsAutoAdvance();
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(true, originInput);
            if (originInput.value.trim().length >= 2) handleDirectionsInput('origin', originInput.value);
        });
        originInput.addEventListener('blur', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(false);
        });
        bindEnterSelect(originInput, 'origin');
    }

    if (destInput) {
        bindBoxFocus(destInput);
        destInput.addEventListener('input', (e) => handleDirectionsInput('destination', e.target.value));
        destInput.addEventListener('focus', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(true, destInput);
            if (destInput.value.trim().length >= 2) handleDirectionsInput('destination', destInput.value);
        });
        destInput.addEventListener('blur', () => {
            if (typeof setWizardInputFocused === 'function') setWizardInputFocused(false);
        });
        bindEnterSelect(destInput, 'destination');
    }

    const modeTabs = document.getElementById('directions-mode-tabs');
    if (modeTabs && modeTabs.dataset?.tabsReady !== 'true') {
        if (modeTabs.dataset) modeTabs.dataset.tabsReady = 'true';
        modeTabs.addEventListener('click', (e) => {
            const tab = e.target?.closest?.('[data-dir-mode]');
            if (!tab) return;
            setDirectionsModeFilter(tab.dataset.dirMode);
        });
    }

    // Cerrar sugerencias al hacer click fuera
    document.addEventListener('click', (e) => {
        const panel = document.getElementById('directions-panel');
        const topBar = document.getElementById('directions-top-bar');
        const suggestions = document.getElementById('directions-suggestions');
        if (suggestions && !suggestions.hidden && !panel?.contains(e.target) && !topBar?.contains(e.target)) {
            hideSuggestions();
        }
    });

    // Cerrar panel con tecla Escape si está abierto
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && (directionsState.isOpen || document.getElementById('directions-panel')?.classList.contains('is-open'))) {
            const sugg = document.getElementById('directions-suggestions');
            if (sugg && !sugg.hidden) {
                hideSuggestions();
            } else {
                closeDirectionsPanel();
            }
        }
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDirectionsEvents);
} else {
    initDirectionsEvents();
}

// Exponer a globalThis para integración y tests
globalThis.toggleDirectionsPanel = toggleDirectionsPanel;
globalThis.openDirectionsPanel = openDirectionsPanel;
globalThis.syncDirectionsSaveTripButton = syncDirectionsSaveTripButton;
globalThis.toggleDirectionsFavoriteTrip = toggleDirectionsFavoriteTrip;
globalThis.closeDirectionsPanel = closeDirectionsPanel;
globalThis.handleDirectionsBack = handleDirectionsBack;
globalThis.goToDirectionsStep = goToDirectionsStep;
globalThis.confirmDirectionsOriginStep = confirmDirectionsOriginStep;
globalThis.chooseDirectionsIntent = chooseDirectionsIntent;
globalThis.preloadServicesForLocation = preloadServicesForLocation;
globalThis.confirmDirectionsDestinationStep = confirmDirectionsDestinationStep;
globalThis.confirmDirectionsWalkStep = confirmDirectionsWalkStep;
globalThis.chooseDirectionsWalkBlocks = chooseDirectionsWalkBlocks;
globalThis.isDirectionsWizardStep = isDirectionsWizardStep;
globalThis.backToDirectionsOptions = backToDirectionsOptions;
globalThis.toggleDirectionsMapPeek = toggleDirectionsMapPeek;
globalThis.updateDirectionsMapBanner = updateDirectionsMapBanner;
globalThis.setOriginToCurrentLocation = setOriginToCurrentLocation;
globalThis.swapDirectionsLocations = swapDirectionsLocations;
globalThis.clearDirectionsField = clearDirectionsField;
globalThis.resetDirectionsForm = resetDirectionsForm;
globalThis.startDirectionsMapPick = startDirectionsMapPick;
globalThis.selectDirectionsRoute = selectDirectionsRoute;
globalThis.selectDirectionsBusBranch = selectDirectionsBusBranch;
globalThis.getActiveSelectedBusBranchMeta = getActiveSelectedBusBranchMeta;
globalThis.calculateDirectionsRoutes = calculateDirectionsRoutes;
globalThis.computeDirectionsRoutes = computeRoutes;
globalThis.computeRouteDepartureTiming = computeRouteDepartureTiming;
globalThis.refreshDirectionsTimings = refreshDirectionsTimings;
globalThis.getActiveRouteTransitIds = getActiveRouteTransitIds;
globalThis.focusDirectionsBusAndOrigin = focusDirectionsBusAndOrigin;
globalThis.focusDirectionsFullRoute = focusDirectionsFullRoute;
globalThis.directionsState = directionsState;
globalThis.setDirectionsWalkBlocks = setWalkBlocks;
globalThis.toggleDirectionsOptionsDrawer = toggleDirectionsOptionsDrawer;
globalThis.setDirectionsModeFilter = setDirectionsModeFilter;
globalThis.toggleDirectionsCompareRoute = toggleDirectionsCompareRoute;
globalThis.showMoreDirectionsRoutes = showMoreDirectionsRoutes;
globalThis.renderDirectionsModeTabs = renderDirectionsModeTabs;
globalThis.getFilteredDirectionsEntries = getFilteredDirectionsEntries;

Object.assign(globalThis, { renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents });
export { renderWalkBlocksControl, setWalkBlocks, initWalkBlocksControl, initDirectionsEvents };
