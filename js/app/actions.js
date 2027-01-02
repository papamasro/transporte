// Delegación centralizada de acciones de UI (sin handlers onclick inline -> compatible con CSP estricta).

const UI_ACTIONS = {
    'toggle-alert-panel': () => globalThis.toggleAlertPanel?.(),
    'force-refresh': () => globalThis.forceRefresh?.(),
    'share-view': () => globalThis.shareCurrentView?.(),
    'install-app': () => globalThis.installApp?.(),
    'open-consent': () => globalThis.openConsentSettings?.(),
    'toggle-directions': () => globalThis.toggleDirectionsPanel?.({ intent: 'directions' }),
    'toggle-live': () => globalThis.toggleLivePanel?.(),
    'toggle-nearby': () => globalThis.toggleNearbyPanel?.(),
    'toggle-favorites': () => globalThis.toggleFavoritesPanel?.(),
    'toggle-layers-menu': () => globalThis.toggleMapLayersMenu?.(),
    'toggle-type': arg => globalThis.toggleType?.(arg),
    'nearby-refresh': () => globalThis.refreshNearbyTransport?.({ keepAreaCenter: true }),
    'nearby-area': () => globalThis.searchNearbyInMapArea?.(),
    'directions-back': () => globalThis.handleDirectionsBack?.(),
    'directions-reset': () => globalThis.resetDirectionsForm?.(),
    'directions-step': arg => globalThis.goToDirectionsStep?.(arg),
    'directions-clear': arg => globalThis.clearDirectionsField?.(arg),
    'directions-gps': () => globalThis.setOriginToCurrentLocation?.(),
    'directions-pick': arg => globalThis.startDirectionsMapPick?.(arg),
    'directions-next-dest': () => globalThis.confirmDirectionsOriginStep?.(),
    'directions-choose-intent': arg => globalThis.chooseDirectionsIntent?.(arg),
    'directions-next-walk': () => globalThis.confirmDirectionsDestinationStep?.(),
    'directions-swap': () => globalThis.swapDirectionsLocations?.(),
    'directions-find-routes': () => globalThis.confirmDirectionsDestinationStep?.(),
    'directions-back-options': () => globalThis.backToDirectionsOptions?.(),
    'directions-toggle-options': () => globalThis.toggleDirectionsOptionsDrawer?.(),
    'directions-toggle-fav-trip': () => globalThis.toggleDirectionsFavoriteTrip?.(),
    'directions-share-trip': () => globalThis.shareDirectionsTrip?.(),
    'directions-share-whatsapp': () => globalThis.shareDirectionsTripWhatsApp?.(),
    'directions-camera': arg => globalThis.setDirectionsCameraMode?.(arg),
    'directions-select-branch': (arg, target) => {
        const routeIdx = Number(target?.dataset?.routeIdx);
        if (Number.isInteger(routeIdx)) {
            globalThis.selectDirectionsBusBranch?.(routeIdx, String(arg || 'all'));
        }
    },
    'directions-focus-step': (arg, target) => {
        const routeIdx = Number(target?.dataset?.routeIdx);
        const stepIdx = Number(arg);
        globalThis.focusDirectionsStepOnMap?.(
            Number.isInteger(routeIdx) ? routeIdx : undefined,
            Number.isInteger(stepIdx) ? stepIdx : 0
        );
    },
    'directions-focus-full': () => globalThis.focusDirectionsFullRoute?.(),
    'directions-focus-bus': arg => {
        const idx = arg !== undefined && arg !== '' && Number.isFinite(Number(arg)) ? Number(arg) : undefined;
        globalThis.focusDirectionsBusAndOrigin?.(idx);
    },
    'marker-directions': (_arg, target) => {
        const lat = Number(target?.dataset?.lat);
        const lon = Number(target?.dataset?.lon);
        const label = String(target?.dataset?.label || '').trim();
        globalThis.startDirectionsToCoords?.(lat, lon, label);
    },
    'close-place-panel': () => globalThis.closePlaceCard?.(),
    'place-toggle-fav': () => globalThis.toggleSelectedPlaceFavorite?.(),
    'place-directions': () => globalThis.startDirectionsToSelectedPlace?.(),
    'place-nearby': () => globalThis.openNearbyAtSelectedPlace?.(),
    'fit-filtered-buses': () => globalThis.fitMapToFilteredBuses?.(),
    'cycle-map-theme': () => globalThis.cycleMapTheme?.(),
    'relocate-user': () => globalThis.startRelocateUser?.(),
    'locate-user': () => globalThis.locateUser?.(),
    'lp-dismiss': () => globalThis.locationPromptDismiss?.(),
    'lp-gps': () => globalThis.locationPromptUseGPS?.(),
    'lp-confirm': () => globalThis.locationPromptConfirm?.(),
    'install-guide-close': () => globalThis.closeInstallGuide?.(),
    'install-guide-copy': () => globalThis.copyInstallGuideUrl?.(),
    'dismiss-install-banner': () => globalThis.dismissInstallBanner?.(),
    'set-consent': arg => globalThis.setAnalyticsConsent?.(arg)
};

let uiActionsBound = false;

function handleDelegatedUiAction(event) {
    const target = event?.target?.closest?.('[data-action]');
    if (!target || target.disabled) return;
    const action = target.dataset?.action;
    const handler = action ? UI_ACTIONS[action] : null;
    if (!handler) return;
    if (target.dataset?.actionStop === 'true') {
        event.stopPropagation();
    }
    handler(target.dataset?.actionArg, target, event);
}

function initUiActionDelegation() {
    if (uiActionsBound || typeof document?.addEventListener !== 'function') return;
    uiActionsBound = true;
    document.addEventListener('click', handleDelegatedUiAction);
}

initUiActionDelegation();
globalThis.initUiActionDelegation = initUiActionDelegation;
globalThis.handleDelegatedUiAction = handleDelegatedUiAction;

Object.assign(globalThis, { handleDelegatedUiAction, initUiActionDelegation, UI_ACTIONS });
export { handleDelegatedUiAction, initUiActionDelegation, UI_ACTIONS };
