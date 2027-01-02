// Entrypoint único ES Module de Radar AMBA: declara el grafo de dependencias en orden explícito.
import './app/env-config.js';
import './app/config.js';
import './app/store.js';
import './app/error-reporter.js';
import './app/feature-flags.config.js';
import './app/feature-flags.js';
import './app/consent.js';

import './shared/geo.js';
import './shared/format.js';
import './shared/device.js';
import './shared/utils.js';

import './app/toasts.js';
import './app/status-banners.js';
import './app/actions.js';

import './features/subte.js';
import './features/markers/bus-routes-data.js';
import './features/markers-bus-overlay.js';
import './features/markers-ui.js';
import './features/markers/bus-clusters.js';
import './features/markers/train-live.js';
import './features/markers/markers.js';
import './features/bus-animation.js';
import './features/alerts.js';

import './app/ui.js';
import './app/pwa-install.js';
import './app/location.js';
import './app/location-prompt.js';
import './app/layout.js';
import './app/services.js';

import './features/nearby/data.js';
import './features/nearby/stops.js';
import './features/nearby/map.js';
import './features/nearby/ui.js';

import './features/directions/state.js';
import './features/directions/geocoder.js';
import './features/directions/scoring.js';
import './features/directions/bike-router.js';
import './features/directions/transit-router.js';
import './features/directions/router.js';
import './features/directions/router-extras.js';
import './features/directions/timing-arrivals.js';
import './features/directions/timing.js';
import './features/directions/map-live.js';
import './features/directions/map.js';
import './features/directions/map-camera.js';
import './features/directions/ui.js';
import './features/directions/ui-origin.js';
import './features/directions/ui-results.js';
import './features/directions/ui-events.js';

import './features/favorites.js';
import './features/search.js';
import './app/map-theme.js';
import './app/url-state.js';
import './app/sw-updater.js';
import './app/polling.js';

import { init } from './app/bootstrap.js';

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
