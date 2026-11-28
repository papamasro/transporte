import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function makeSearchContext(overrides = {}) {
    return loadScripts(['js/shared/utils.js', 'js/features/search.js'], {
        lineColors: {},
        isTransportTypeEnabled: () => true,
        isFeatureEnabled: () => true,
        cache: {
            bus: [],
            bike: [],
            subteStatic: { lines: null, stations: null },
            trainStatic: { lines: null, stations: null }
        },
        bikeStationInfoCache: { infoMap: null, fetchedAt: 0 },
        ...overrides
    });
}

test('getBikeStationSearchName ignora el prefijo numérico de estación Ecobici', () => {
    const ctx = makeSearchContext();
    assert.equal(ctx.getBikeStationSearchName('060 - Plaza Italia'), 'Plaza Italia');
    assert.equal(ctx.getBikeStationSearchName('002 - Retiro I'), 'Retiro I');
    assert.equal(ctx.getBikeStationSearchName('160: Av. 9 de Julio'), 'Av. 9 de Julio');
    assert.equal(ctx.getBikeStationSearchName('Plaza Roma'), 'Plaza Roma');
});

test('buscar "60" devuelve colectivos y no estaciones de Ecobici por su número', () => {
    const ctx = makeSearchContext({
        cache: {
            bus: [
                { route_short_name: '60', route_id: '1277' },
                { route_short_name: '60A', route_id: '1278' },
                { route_short_name: '160', route_id: '1279' }
            ],
            bike: [
                { station_id: '60', name: '060 - Plaza Italia', lat: -34.581, lon: -58.421 },
                { station_id: '160', name: '160 - Retiro Norte', lat: -34.592, lon: -58.374 }
            ],
            subteStatic: { lines: null, stations: null },
            trainStatic: { lines: null, stations: null }
        }
    });

    const results = ctx.buildSearchSuggestions('60');
    assert.deepEqual(
        Array.from(results, item => `${item.type}:${item.label}`),
        ['bus:60', 'bus:60A']
    );

    // Buscar por el nombre de la estación sí la sigue encontrando (sin el prefijo numérico).
    const bikeResults = ctx.buildSearchSuggestions('plaza italia');
    assert.deepEqual(
        Array.from(bikeResults, item => `${item.type}:${item.label}`),
        ['bike:Plaza Italia']
    );
});

test('buscar "60" sin colectivos cargados todavía ofrece buscar la línea y no sugiere Ecobici 060', () => {
    const ctx = makeSearchContext({
        bikeStationInfoCache: {
            infoMap: {
                '60': { station_id: '60', name: '060 - Plaza Italia', lat: -34.581, lon: -58.421 }
            },
            fetchedAt: Date.now()
        }
    });

    const results = ctx.buildSearchSuggestions('60');
    assert.deepEqual(
        Array.from(results, item => `${item.type}:${item.label}:${item.meta}`),
        ['bus:60:Buscar colectivo']
    );
});

test('preloadSearchSources usa posiciones en vivo como fallback si no hay data/routes/index.json', async () => {
    let snapshotCalls = 0;
    const ctx = makeSearchContext({
        areStaticRoutesAvailable: async () => false,
        loadSubteStaticFromKV: async () => true,
        loadTrainStaticFromKV: async () => true,
        getBikeStationInfoMap: async () => ({
            '60': { station_id: '60', name: '060 - Plaza Italia', lat: -34.581, lon: -58.421 }
        }),
        fetchBusSnapshot: async () => {
            snapshotCalls += 1;
            return {
                current: [
                    { route_short_name: '60' },
                    { route_short_name: '60A' },
                    { route_short_name: '152' }
                ],
                prev: null
            };
        }
    });

    await ctx.preloadSearchSources();
    assert.equal(snapshotCalls, 1);

    const results = ctx.buildSearchSuggestions('60');
    assert.deepEqual(
        Array.from(results, item => `${item.type}:${item.label}`),
        ['bus:60', 'bus:60A']
    );
});
