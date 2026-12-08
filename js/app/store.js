// Store centralizado de configuración derivada, cachés y estado de ejecución de la app.
if (!globalThis.APP_CONFIG) console.error('js/app/config.js no se cargó: la app no tiene configuración.');

const appConfig = globalThis.APP_CONFIG || {};
const BACKEND_URL = (appConfig.API?.backendBaseUrl || '').toString().replace(/\/+$/, '');
const SOFSE_API_BASE = (appConfig.API?.sofseBaseUrl || `${BACKEND_URL}/trenes`).toString().replace(/\/+$/, '');
const TRAIN_ARRIVALS_TTL_MS = Math.max(0, Number(appConfig.TIMEOUTS?.trainArrivalsTtlMs ?? 20000));
globalThis.NETWORK_CONFIG = appConfig.NETWORK || {};
const APP_PATHS = appConfig.PATHS || {};
const KV_ENDPOINT = APP_PATHS.kvGet || '/obtener-kv';
const KV_KEYS = appConfig.KV_KEYS || {};
const UPDATE_INTERVAL = Math.max(1000, Number(appConfig.TIMEOUTS?.updateIntervalMs ?? 30000));
const readPollingMs = (key, fallback) => Math.max(1000, Number(appConfig.POLLING?.[key] ?? fallback));
const POLL_INTERVALS = {
    bus: readPollingMs('busIntervalMs', UPDATE_INTERVAL),
    subte: readPollingMs('subteIntervalMs', 60000),
    bike: readPollingMs('bikeIntervalMs', 60000),
    train: readPollingMs('trainIntervalMs', 60000),
    nearby: readPollingMs('nearbyIntervalMs', UPDATE_INTERVAL)
};
// Último intento por fuente (ms epoch); una fuente se pide solo si venció su intervalo.
const pollLastAt = { bus: 0, subte: 0, bike: 0, train: 0, nearby: 0 };
// Tolerancia para que un timer que dispara unos ms antes no saltee la fuente.
const POLL_SLACK_MS = 1500;
const lineColors = {};

const appRuntime = {
    map: null,
    layers: {
        bus: null,
        bike: null,
        subteLines: null,
        subteStations: null,
        trainLines: null,
        trainStations: null,
        trainVehicles: null,
        bikeRoutes: null,
        busRoute: null,
        busStops: null,
        nearbyRadius: null,
        nearbyCircle: null,
        nearbyLines: null,
        nearbyStops: null,
        nearbyVehicles: null,
        directionsRoute: null
    },
    userLayer: null,
    activeTypes: { bus: false, subte: false, train: false, bike: false },
    isRefreshing: false,
    refreshTimeout: null,
    lastRefreshCompletedAt: 0
};

globalThis.cache = {
    bus: [],
    busFetchedAt: 0,
    bike: [],
    bikeFetchedAt: 0,
    subteForecast: [],
    subteForecastByBaseStop: {},
    subteForecastByName: {},
    subteTimestamp: null,
    subteFetchedAt: 0,
    subteStatic: { lines: null, stations: null },
    trainStatic: { lines: null, stations: null },
    trainArrivalsByStation: {},
    trainSofseResolveByStationKey: {},
    trainSofseResolveByName: {},
    trainSofseResolvePromiseByStationKey: {},
    trainSofseResolveFailedByStationKey: {},
    bikeRoutes: null,
    bikeRoutesPromise: null,
    subteStaticPromise: null,
    trainStaticPromise: null,
    userLocation: null
};

Object.assign(globalThis, {
    appConfig,
    BACKEND_URL,
    SOFSE_API_BASE,
    TRAIN_ARRIVALS_TTL_MS,
    APP_PATHS,
    KV_ENDPOINT,
    KV_KEYS,
    UPDATE_INTERVAL,
    POLL_INTERVALS,
    pollLastAt,
    POLL_SLACK_MS,
    lineColors,
    appRuntime
});

for (const key of ['map', 'layers', 'userLayer', 'activeTypes', 'isRefreshing', 'refreshTimeout', 'lastRefreshCompletedAt']) {
    Object.defineProperty(globalThis, key, {
        configurable: true,
        enumerable: true,
        get: () => appRuntime[key],
        set: value => { appRuntime[key] = value; }
    });
}

export {
    appConfig,
    appRuntime,
    BACKEND_URL,
    SOFSE_API_BASE,
    TRAIN_ARRIVALS_TTL_MS,
    APP_PATHS,
    KV_ENDPOINT,
    KV_KEYS,
    UPDATE_INTERVAL,
    POLL_INTERVALS,
    pollLastAt,
    POLL_SLACK_MS,
    lineColors
};
