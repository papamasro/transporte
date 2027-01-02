import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function createDirectionsApp(cacheOverride = {}, runtimeGlobals = {}) {
    const mockElements = new Map();
    const getEl = id => {
        if (!mockElements.has(id)) {
            mockElements.set(id, {
                id,
                value: '',
                hidden: false,
                inert: false,
                listeners: {},
                classes: new Set(),
                classList: {
                    add(c) { this.owner.classes.add(c); },
                    remove(c) { this.owner.classes.delete(c); },
                    toggle(c, force) {
                        const on = force !== undefined ? force : !this.owner.classes.has(c);
                        on ? this.owner.classes.add(c) : this.owner.classes.delete(c);
                    },
                    
                    contains(c) { return this.owner.classes.has(c); }
                },
                setAttribute() {},
                removeAttribute() {},
                addEventListener(type, listener) { this.listeners[type] = listener; },
                querySelectorAll: () => []
            });
            mockElements.get(id).classList.owner = mockElements.get(id);
        }
        return mockElements.get(id);
    };

    const app = loadScripts(['js/shared/utils.js', 'js/features/directions.js'], {
        isFeatureEnabled: () => true,
        lineColors: {},
        document: {
            readyState: 'complete',
            getElementById: getEl,
            addEventListener() {},
            querySelectorAll: () => []
        },
        ...runtimeGlobals,
        cache: {
            subteStatic: {
                lines: {
                    LineaD: {
                        short: 'D',
                        color: '#008033',
                        stationIds: ['D1', 'D2', 'D3', 'D4', 'D5']
                    }
                },
                stations: {
                    D1: { name: 'Catedral', lat: -34.6076, lon: -58.3742 },
                    D2: { name: '9 de Julio', lat: -34.6044, lon: -58.3802 },
                    D3: { name: 'Tribunales', lat: -34.6018, lon: -58.3855 },
                    D4: { name: 'Callao', lat: -34.5992, lon: -58.3923 },
                    D5: { name: 'Facultad de Medicina', lat: -34.5985, lon: -58.3989 }
                }
            },
            trainStatic: {
                lines: {
                    mitre: {
                        short: 'Mitre',
                        name: 'Línea Mitre',
                        color: '#0ea5e9',
                        stationIds: ['T1', 'T2']
                    }
                },
                stations: {
                    T1: { name: 'Retiro', lat: -34.5915, lon: -58.3746 },
                    T2: { name: 'Belgrano C', lat: -34.5582, lon: -58.4503 }
                }
            },
            bike: [
                { station_id: 'B1', name: 'Plaza Lavalle', lat: -34.6020, lon: -58.3850, num_bikes_available: 5, num_docks_available: 3 },
                { station_id: 'B2', name: 'Facultad de Medicina', lat: -34.5980, lon: -58.3980, num_bikes_available: 2, num_docks_available: 6 }
            ],
            bus: [],
            ...cacheOverride
        }
    });

    return { app, mockElements };
}

test('autocomplete de destino prioriza la altura exacta de direcciones OpenStreetMap', async () => {
    let requestedUrl = '';
    const { mockElements } = createDirectionsApp({
        subteStatic: {
            lines: { LineaB: { short: 'B', stationIds: ['B1'] } },
            stations: { B1: { name: 'Corrientes', lat: -34.604, lon: -58.38 } }
        }
    }, {
        fetch: async url => {
            requestedUrl = String(url);
            return {
                ok: true,
                json: async () => ({
                    features: [
                        {
                            properties: { street: 'Avenida Corrientes', city: 'Buenos Aires' },
                            geometry: { coordinates: [-58.39, -34.60] }
                        },
                        {
                            properties: {
                                street: 'Avenida Corrientes',
                                housenumber: '1234',
                                city: 'Buenos Aires'
                            },
                            geometry: { coordinates: [-58.3901, -34.6001] }
                        }
                    ]
                })
            };
        },
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-dest').listeners.input({ target: { value: 'Corrientes 1234' } });
    await new Promise(resolve => setTimeout(resolve, 450));

    const suggestions = mockElements.get('directions-suggestions');
    assert.match(requestedUrl, /^https:\/\/photon\.komoot\.io\/api\/\?q=Corrientes%201234/);
    assert.match(requestedUrl, /&limit=10&lang=default$/);
    assert.equal(suggestions.hidden, false);
    assert.match(suggestions.innerHTML, /Avenida Corrientes 1234/);
    assert.match(suggestions.innerHTML, /Buenos Aires/);
    assert.ok(suggestions.innerHTML.indexOf('Avenida Corrientes 1234') < suggestions.innerHTML.indexOf('Avenida Corrientes</span>'));
});

test('autocomplete muestra una intersección como nombre principal', async () => {
    const { mockElements } = createDirectionsApp({}, {
        fetch: async () => ({
            ok: true,
            json: async () => ({
                features: [{
                    properties: {
                        name: 'Lacroze y Conde',
                        street: 'Avenida Federico Lacroze',
                        county: 'Distrito Audiovisual'
                    },
                    geometry: { coordinates: [-58.4494, -34.5782] }
                }]
            })
        }),
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-dest').listeners.input({ target: { value: 'Lacroze y Conde' } });
    await new Promise(resolve => setTimeout(resolve, 450));

    const html = mockElements.get('directions-suggestions').innerHTML;
    assert.match(html, /<span class="suggestion-title">Lacroze y Conde<\/span>/);
    assert.match(html, /Avenida Federico Lacroze, Distrito Audiovisual/);
});

test('autocomplete explica cuando la dirección no tiene resultados en AMBA', async () => {
    const { mockElements } = createDirectionsApp({}, {
        fetch: async () => ({
            ok: true,
            json: async () => ({
                features: [{
                    properties: { street: 'Vera Mujíca', housenumber: '1786', city: 'Rosario' },
                    geometry: { coordinates: [-60.6699, -32.9530] }
                }]
            })
        }),
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-dest').listeners.input({ target: { value: 'vera 1786' } });
    await new Promise(resolve => setTimeout(resolve, 450));

    const suggestions = mockElements.get('directions-suggestions');
    assert.equal(suggestions.hidden, false);
    assert.match(suggestions.innerHTML, /No encontramos “vera 1786” en el AMBA/);
    assert.match(suggestions.innerHTML, /elegí el punto en el mapa/);
});

test('autocomplete informa si no puede consultar OpenStreetMap', async () => {
    const { mockElements } = createDirectionsApp({}, {
        fetch: async () => { throw new Error('sin conexión'); },
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-dest').listeners.input({ target: { value: 'Corrientes 1234' } });
    await new Promise(resolve => setTimeout(resolve, 450));

    const suggestions = mockElements.get('directions-suggestions');
    assert.equal(suggestions.hidden, false);
    assert.match(suggestions.innerHTML, /No se pudo consultar OpenStreetMap/);
});

test('computeDirectionsRoutes calcula opción caminando', async () => {
    const { app } = createDirectionsApp();
    const origin = { lat: -34.6037, lon: -58.3816, label: 'Obelisco' };
    const destination = { lat: -34.6083, lon: -58.3721, label: 'Plaza de Mayo' };

    const routes = await app.computeDirectionsRoutes(origin, destination);
    assert.ok(Array.isArray(routes));
    assert.ok(routes.length >= 1);

    const walkRoute = routes.find(r => r.type === 'walk');
    assert.ok(walkRoute);
    assert.equal(walkRoute.title, 'Caminando');
    assert.ok(walkRoute.durationMin > 0);
    assert.ok(walkRoute.distanceMeters > 0);
    assert.ok(walkRoute.legs.length === 1);
});

test('computeDirectionsRoutes encuentra Subte directo si hay estaciones en rango', async () => {
    const { app } = createDirectionsApp();
    // Origen cerca de Tribunales (D3)
    const origin = { lat: -34.6020, lon: -58.3850, label: 'Teatro Colón' };
    // Destino cerca de Facultad de Medicina (D5)
    const destination = { lat: -34.5980, lon: -58.3990, label: 'Hospital de Clínicas' };

    const routes = await app.computeDirectionsRoutes(origin, destination);
    const subteRoute = routes.find(r => r.type === 'subte');

    assert.ok(subteRoute, 'Debe encontrar ruta de subte');
    assert.ok(subteRoute.title.includes('Línea D'));
    assert.ok(subteRoute.durationMin > 0);
    assert.ok(subteRoute.legs.length >= 3, 'Debe incluir caminata origen + subte + caminata destino');
    assert.ok(subteRoute.steps.length >= 3);
});

test('computeDirectionsRoutes dibuja solo las estaciones de cada tramo en una combinación de Subte', async () => {
    const { app } = createDirectionsApp({
        subteStatic: {
            lines: {
                LineaD: { short: 'D', color: '#008033', stationIds: ['D1', 'D2', 'D3'] },
                LineaC: { short: 'C', color: '#eb1923', stationIds: ['C1', 'C2', 'C3'] }
            },
            stations: {
                D1: { name: 'Congreso de Tucumán', lat: -34.6, lon: -58.45 },
                D2: { name: 'Callao', lat: -34.6, lon: -58.44 },
                D3: { name: 'Pueyrredón', lat: -34.6, lon: -58.43 },
                C1: { name: 'Corrientes', lat: -34.6, lon: -58.43 },
                C2: { name: 'Retiro intermedia', lat: -34.6, lon: -58.42 },
                C3: { name: 'General San Martín', lat: -34.6, lon: -58.41 }
            }
        },
        trainStatic: { lines: {}, stations: {} }
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.6, lon: -58.45, label: 'Origen' },
        { lat: -34.6, lon: -58.41, label: 'Destino' }
    );
    const route = routes.find(candidate => candidate.id === 'subte-transfer-LineaD-LineaC');
    const subteLegs = route?.legs.filter(leg => leg.mode === 'subte') || [];

    assert.equal(subteLegs.length, 2);
    assert.deepEqual(Array.from(subteLegs[0].stops, stop => stop.name), ['Congreso de Tucumán', 'Callao', 'Pueyrredón']);
    assert.deepEqual(Array.from(subteLegs[1].stops, stop => stop.name), ['Corrientes', 'Retiro intermedia', 'General San Martín']);
    assert.equal(subteLegs[0].coords.length, 3);
    assert.equal(subteLegs[1].coords.length, 3);
});

test('computeDirectionsRoutes encuentra Tren si hay estaciones en rango', async () => {
    const { app } = createDirectionsApp();
    // Origen cerca de Retiro (T1)
    const origin = { lat: -34.5920, lon: -58.3750, label: 'Torre de los Ingleses' };
    // Destino cerca de Belgrano C (T2)
    const destination = { lat: -34.5590, lon: -58.4510, label: 'Barrancas de Belgrano' };

    const routes = await app.computeDirectionsRoutes(origin, destination);
    const trainRoute = routes.find(r => r.type === 'train');

    assert.ok(trainRoute, 'Debe encontrar ruta de tren');
    assert.ok(trainRoute.title.includes('Mitre'));
    assert.ok(trainRoute.legs.some(l => l.mode === 'train'));
});

test('calculateDirectionsRoutes carga y sigue las ciclovías entre estaciones Ecobici', async () => {
    const bikeRoutes = {
        type: 'FeatureCollection',
        features: [
            { type: 'Feature', geometry: { type: 'LineString', coordinates: [[-58.3850, -34.6020], [-58.3900, -34.6020]] } },
            { type: 'Feature', geometry: { type: 'LineString', coordinates: [[-58.3900, -34.6020], [-58.3900, -34.5980]] } },
            { type: 'Feature', geometry: { type: 'LineString', coordinates: [[-58.3900, -34.5980], [-58.3980, -34.5980]] } }
        ]
    };
    const { app } = createDirectionsApp({
        bike: [
            { station_id: 'B1', name: 'Plaza Lavalle', lat: -34.6020, lon: -58.3850, num_bikes_available: 5, num_docks_available: 3 },
            { station_id: 'B2', name: 'Facultad de Medicina', lat: -34.5980, lon: -58.3980, num_bikes_available: 2, num_docks_available: 6 },
            { station_id: 'B3', name: 'Estación intermedia', lat: -34.6000, lon: -58.3910, num_bikes_available: 4, num_docks_available: 4 }
        ]
    }, {
        refreshBikeRoutesNow: async () => {
            app.cache.bikeRoutes = bikeRoutes;
            return true;
        }
    });
    // Origen cerca de B1
    const origin = { lat: -34.6022, lon: -58.3848, label: 'Lavalle y Talcahuano' };
    // Destino cerca de B2
    const destination = { lat: -34.5982, lon: -58.3982, label: 'Paraguay y Uriburu' };

    app.directionsState.origin = origin;
    app.directionsState.destination = destination;
    await app.calculateDirectionsRoutes();
    const routes = app.directionsState.routes;
    const bikeRoute = routes.find(r => r.type === 'bike');

    assert.ok(bikeRoute, 'Debe encontrar ruta de ecobici');
    assert.equal(bikeRoute.title, 'Ecobici');
    const bikeLeg = bikeRoute.legs.find(l => l.mode === 'bike');
    assert.ok(bikeLeg);
    const routePoints = bikeLeg.coords.map(point => point.join(','));
    assert.ok(routePoints.includes('-34.602,-58.39'), 'Debe seguir la primera ciclovía hasta el giro');
    assert.ok(routePoints.includes('-34.598,-58.39'), 'Debe seguir la ciclovía que conecta el giro con el destino');
    assert.ok(!routePoints.includes('-34.6,-58.391'), 'No debe unir estaciones intermedias como si fueran el recorrido');
    assert.equal(bikeLeg.stops.length, 2, 'Solo debe marcar las estaciones donde se toma y se deja la bici');
});

test('computeDirectionsRoutes no inventa una conexión cuando las ciclovías están desconectadas', async () => {
    const { app } = createDirectionsApp({
        bikeRoutes: {
            type: 'FeatureCollection',
            features: [
                { type: 'Feature', geometry: { type: 'LineString', coordinates: [[-58.3850, -34.6020], [-58.3860, -34.6020]] } },
                { type: 'Feature', geometry: { type: 'LineString', coordinates: [[-58.3970, -34.5980], [-58.3980, -34.5980]] } }
            ]
        }
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.6022, lon: -58.3848, label: 'Lavalle y Talcahuano' },
        { lat: -34.5982, lon: -58.3982, label: 'Paraguay y Uriburu' }
    );

    assert.ok(!routes.some(route => route.type === 'bike'));
});

test('swapDirectionsLocations invierte origen y destino', () => {
    const { app } = createDirectionsApp();
    app.directionsState.origin = { lat: -34.60, lon: -58.38, label: 'Punto A' };
    app.directionsState.destination = { lat: -34.61, lon: -58.39, label: 'Punto B' };

    app.swapDirectionsLocations();

    assert.equal(app.directionsState.origin.label, 'Punto B');
    assert.equal(app.directionsState.destination.label, 'Punto A');
});

test('clearDirectionsField y resetDirectionsForm limpian el estado', () => {
    const { app } = createDirectionsApp();
    app.directionsState.origin = { lat: -34.60, lon: -58.38, label: 'Punto A' };
    app.directionsState.destination = { lat: -34.61, lon: -58.39, label: 'Punto B' };

    app.clearDirectionsField('origin');
    assert.equal(app.directionsState.origin, null);
    assert.ok(app.directionsState.destination);

    app.resetDirectionsForm();
    assert.equal(app.directionsState.origin, null);
    assert.equal(app.directionsState.destination, null);
    assert.equal(app.directionsState.routes.length, 0);
});

test('computeDirectionsRoutes incorpora colectivos devueltos por el Worker', async () => {
    let requestedEndpoint = '';
    const workerRoute = {
        id: 'bus-60',
        type: 'bus',
        title: 'Línea 60',
        durationMin: 35,
        distanceMeters: 4200,
        summaryPills: [{ icon: '🚌', text: 'Línea 60', color: '#f59e0b' }],
        legs: [
            { mode: 'walk', fromName: 'Origen', toName: 'Parada A', coords: [[-34.6037, -58.3816], [-34.60, -58.38]] },
            { mode: 'bus', lineName: 'Línea 60', coords: [[-34.60, -58.38], [-34.56, -58.45]], stops: [] },
            { mode: 'walk', fromName: 'Parada B', toName: 'Destino', coords: [[-34.56, -58.45], [-34.559, -58.451]] }
        ],
        steps: [{ icon: '🚌', text: 'Tomar la Línea 60' }]
    };
    const { app } = createDirectionsApp({}, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async endpoint => {
            requestedEndpoint = endpoint;
            return { success: true, data: { routes: [workerRoute] } };
        }
    });

    const origin = { lat: -34.6037, lon: -58.3816, label: 'Obelisco' };
    const destination = { lat: -34.5590, lon: -58.4510, label: 'Belgrano' };

    const routes = await app.computeDirectionsRoutes(origin, destination);
    const busRoute = routes.find(r => r.type === 'bus');
    assert.ok(requestedEndpoint.startsWith('/planificar-colectivo?origin_lat=-34.6035&origin_lon=-58.3815'));
    assert.ok(requestedEndpoint.includes('destination_lat=-34.5590&destination_lon=-58.4510'));
    assert.equal(busRoute?.title, 'Línea 60');
    assert.equal(busRoute?.legs[0].fromName, 'Obelisco');
    assert.deepEqual(Array.from(busRoute?.legs[0].coords[0] || []), [origin.lat, origin.lon]);
    assert.equal(busRoute?.legs[2].toName, 'Belgrano');
    assert.deepEqual(Array.from(busRoute?.legs[2].coords.at(-1) || []), [destination.lat, destination.lon]);
});

test('computeDirectionsRoutes prioriza un colectivo directo sobre una combinación', async () => {
    const directRoute = {
        id: 'bus-19',
        type: 'bus',
        title: 'Línea 19',
        durationMin: 50,
        distanceMeters: 8000,
        summaryPills: [{ icon: '🚌', text: 'Línea 19', color: '#f59e0b' }],
        legs: [
            { mode: 'walk' },
            { mode: 'bus', lineName: 'Línea 19' },
            { mode: 'walk' }
        ],
        steps: [{ icon: '🚌', text: 'Tomar la Línea 19' }]
    };
    const transferRoute = {
        id: 'bus-19-42',
        type: 'bus',
        title: 'Líneas 19 y 42',
        durationMin: 35,
        distanceMeters: 7000,
        summaryPills: [
            { icon: '🚌', text: 'Línea 19', color: '#f59e0b' },
            { icon: '🚌', text: 'Línea 42', color: '#f59e0b' }
        ],
        legs: [
            { mode: 'walk' },
            { mode: 'bus', lineName: 'Línea 19' },
            { mode: 'bus', lineName: 'Línea 42' },
            { mode: 'walk' }
        ],
        steps: [{ icon: '🚌', text: 'Combinar las líneas 19 y 42' }]
    };
    const { app } = createDirectionsApp({
        trainStatic: { lines: {}, stations: {} },
        subteStatic: { lines: {}, stations: {} }
    }, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async () => ({
            success: true,
            data: { routes: [transferRoute, directRoute] }
        })
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.6037, lon: -58.3816, label: 'Origen' },
        { lat: -34.5590, lon: -58.4510, label: 'Destino' }
    );
    const busRoutes = routes.filter(route => route.type === 'bus');

    assert.equal(busRoutes[0].title, 'Línea 19');
    assert.equal(busRoutes[1].title, 'Líneas 19 y 42');
    assert.equal(busRoutes[1].tag, 'Más rápido');
    const transferBusLegs = busRoutes[1].legs.filter(leg => leg.mode === 'bus');
    assert.notEqual(transferBusLegs[0].color, transferBusLegs[1].color);
    const transferBusPills = busRoutes[1].summaryPills.filter(pill => pill.icon === '🚌');
    assert.notEqual(transferBusPills[0].color, transferBusPills[1].color);
});

test('si el primer colectivo deja a menos de cinco cuadras, recomienda bajarse y caminar', async () => {
    const transferRoute = {
        id: 'bus-transfer-near',
        type: 'bus',
        title: 'Líneas 151A y 104A',
        durationMin: 40,
        distanceMeters: 5000,
        summaryPills: [
            { icon: '🚶', text: '2m', color: '#64748b' },
            { icon: '🚌', text: 'Línea 151A', color: '#f59e0b' },
            { icon: '🚌', text: 'Línea 104A', color: '#f59e0b' },
            { icon: '🚶', text: '1m', color: '#64748b' }
        ],
        legs: [
            { mode: 'walk', durationMin: 2, distanceMeters: 200, coords: [[-34.62, -58.42], [-34.618, -58.418]] },
            {
                mode: 'bus', lineName: 'Línea 151A', durationMin: 12, distanceMeters: 2500,
                fromName: 'Parada de origen', toName: 'Parada cercana',
                coords: [[-34.618, -58.418], [-34.6, -58.404]],
                stops: [
                    { name: 'Parada de origen', lat: -34.618, lon: -58.418, role: 'board' },
                    { name: 'Parada cercana', lat: -34.6, lon: -58.404, role: 'alight' }
                ]
            },
            {
                mode: 'bus', lineName: 'Línea 104A', durationMin: 8, distanceMeters: 1200,
                fromName: 'Parada cercana', toName: 'Destino',
                coords: [[-34.6, -58.404], [-34.6, -58.4005]],
                stops: [{ name: 'Destino', lat: -34.6, lon: -58.4005, role: 'alight' }]
            },
            { mode: 'walk', durationMin: 1, distanceMeters: 50, coords: [[-34.6, -58.4005], [-34.6, -58.4]] }
        ],
        steps: [
            { icon: '🚶', text: 'Caminar a la parada' },
            { icon: '🚌', text: 'Tomar Línea 151A y bajar en Parada cercana' },
            { icon: '🔁', text: 'Combinar con Línea 104A' },
            { icon: '🚌', text: 'Tomar Línea 104A' },
            { icon: '🚶', text: 'Caminar al destino' }
        ]
    };
    const { app } = createDirectionsApp({
        trainStatic: { lines: {}, stations: {} },
        subteStatic: { lines: {}, stations: {} }
    }, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async () => ({ success: true, data: { routes: [transferRoute] } })
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.62, lon: -58.42, label: 'Origen' },
        { lat: -34.6, lon: -58.4, label: 'Destino' }
    );
    const busRoutes = routes.filter(route => route.type === 'bus');

    assert.equal(busRoutes.length, 1);
    assert.equal(busRoutes[0].title, 'Línea 151A');
    assert.equal(busRoutes[0].legs.filter(leg => leg.mode === 'bus').length, 1);
    assert.equal(busRoutes[0].legs.at(-1).mode, 'walk');
    assert.equal(busRoutes[0].legs.at(-1).toName, 'Destino');
    assert.match(busRoutes[0].steps.at(-1).text, /caminar .* hasta destino/i);
});

test('Ecobici filtra estaciones por cercanía a los extremos o al recorrido', () => {
    const app = loadScripts(['js/shared/utils.js', 'js/features/markers.js'], {
        directionsState: {
            origin: { lat: -34.6, lon: -58.45 },
            destination: { lat: -34.6, lon: -58.41 }
        }
    });
    const activeTransit = {
        bikeStationIds: new Set(['chosen']),
        bikeRouteCoords: [[[-34.6, -58.45], [-34.6, -58.41]]]
    };

    assert.equal(app.isBikeStationRelevantToDirections({ station_id: 'near-origin' }, -34.6, -58.455, activeTransit), true);
    assert.equal(app.isBikeStationRelevantToDirections({ station_id: 'on-route' }, -34.6005, -58.43, activeTransit), true);
    assert.equal(app.isBikeStationRelevantToDirections({ station_id: 'chosen' }, -34.62, -58.43, activeTransit), true);
    assert.equal(app.isBikeStationRelevantToDirections({ station_id: 'far-away' }, -34.61, -58.43, activeTransit), false);
});

test('calculateDirectionsRoutes rutea tramos a pie por calles y cachea segmentos repetidos', async () => {
    const requestedUrls = [];
    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: { lines: {}, stations: {} },
        bike: []
    }, {
        fetch: async url => {
            requestedUrls.push(String(url));
            return {
                ok: true,
                json: async () => ({
                    code: 'Ok',
                    routes: [{
                        distance: 620,
                        duration: 460,
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [-58.3816, -34.6037],
                                [-58.3816, -34.6060],
                                [-58.3721, -34.6060],
                                [-58.3721, -34.6083]
                            ]
                        }
                    }]
                })
            };
        },
        AbortController,
        setTimeout,
        clearTimeout
    });

    app.directionsState.origin = { lat: -34.6037, lon: -58.3816, label: 'Obelisco' };
    app.directionsState.destination = { lat: -34.6083, lon: -58.3721, label: 'Plaza de Mayo' };

    await app.calculateDirectionsRoutes();
    const walkRoute = app.directionsState.routes[0];
    assert.equal(walkRoute.type, 'walk');
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /^https:\/\/routing\.openstreetmap\.de\/routed-foot\/route\/v1\/foot\/-58\.3816,-34\.6037;-58\.3721,-34\.6083\?overview=full&geometries=geojson&steps=false$/);
    assert.deepEqual(Array.from(walkRoute.legs[0].coords, pt => Array.from(pt)), [
        [-34.6037, -58.3816],
        [-34.606, -58.3816],
        [-34.606, -58.3721],
        [-34.6083, -58.3721]
    ]);

    // Repetir el mismo cálculo debe reutilizar la caché sin volver a llamar a la red
    await app.calculateDirectionsRoutes();
    assert.equal(requestedUrls.length, 1);
});

test('selectDirectionsRoute enriquece tramos a pie de otra opción y redibuja sin mover el encuadre', async () => {
    const drawnPolylines = [];
    let fitBoundsCalls = 0;
    const mockLayer = {
        clearLayers() { drawnPolylines.length = 0; },
        addLayer() {}
    };
    const mockL = {
        polyline(coords, opts) {
            return {
                addTo() {
                    drawnPolylines.push({ coords, opts });
                    return this;
                }
            };
        },
        marker() {
            return { addTo() { return this; }, bindTooltip() { return this; } };
        },
        circleMarker() {
            return { addTo() { return this; }, bindTooltip() { return this; } };
        },
        divIcon: () => ({}),
        latLngBounds: pts => pts
    };
    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: { lines: {}, stations: {} },
        bike: []
    }, {
        L: mockL,
        layers: { directionsRoute: mockLayer },
        map: { fitBounds() { fitBoundsCalls += 1; } },
        fetch: async () => ({
            ok: true,
            json: async () => ({
                code: 'Ok',
                routes: [{
                    distance: 280,
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [-58.3816, -34.6037],
                            [-58.3816, -34.6010],
                            [-58.3800, -34.6010]
                        ]
                    }
                }]
            })
        }),
        AbortController,
        setTimeout,
        clearTimeout
    });

    app.directionsState.isOpen = true;
    app.directionsState.routingRequestId = 1;
    app.directionsState.origin = { lat: -34.6037, lon: -58.3816, label: 'Origen' };
    app.directionsState.destination = { lat: -34.5900, lon: -58.3700, label: 'Destino' };
    app.directionsState.routes = [
        { id: 'r0', type: 'walk', legs: [], steps: [], summaryPills: [] },
        {
            id: 'r1',
            type: 'bus',
            legs: [
                { mode: 'walk', coords: [[-34.6037, -58.3816], [-34.6010, -58.3800]] },
                { mode: 'bus', color: '#4f46e5', coords: [[-34.6010, -58.3800], [-34.5900, -58.3700]], stops: [] }
            ],
            steps: [],
            summaryPills: []
        }
    ];

    app.selectDirectionsRoute(1);
    assert.equal(fitBoundsCalls, 1);
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(fitBoundsCalls, 1, 'No debe volver a mover el zoom al actualizar los tramos a pie');
    const walkPolyline = drawnPolylines.find(p => p.opts?.dashArray);
    assert.ok(walkPolyline);
    assert.equal(walkPolyline.coords.length, 3);
    assert.deepEqual(Array.from(walkPolyline.coords[1]), [-34.601, -58.3816]);
});

test('setDirectionsModeFilter("walk") enriquece la caminata por calles y redibuja el recorrido real', async () => {
    const drawnPolylines = [];
    let fitBoundsCalls = 0;
    const mockLayer = {
        clearLayers() { drawnPolylines.length = 0; },
        addLayer() {}
    };
    const mockL = {
        polyline(coords, opts) {
            return {
                addTo() {
                    drawnPolylines.push({ coords, opts });
                    return this;
                }
            };
        },
        marker() {
            return { addTo() { return this; }, bindTooltip() { return this; } };
        },
        circleMarker() {
            return { addTo() { return this; }, bindTooltip() { return this; } };
        },
        divIcon: () => ({}),
        latLngBounds: pts => pts
    };
    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: { lines: {}, stations: {} },
        bike: []
    }, {
        L: mockL,
        layers: { directionsRoute: mockLayer },
        map: { fitBounds() { fitBoundsCalls += 1; } },
        fetch: async () => ({
            ok: true,
            json: async () => ({
                code: 'Ok',
                routes: [{
                    distance: 4015,
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [-58.46658, -34.56022],
                            [-58.47500, -34.55800],
                            [-58.48500, -34.55600],
                            [-58.49813, -34.55330]
                        ]
                    }
                }]
            })
        }),
        AbortController,
        setTimeout,
        clearTimeout
    });

    app.directionsState.isOpen = true;
    app.directionsState.routingRequestId = 2;
    app.directionsState.origin = { lat: -34.56022, lon: -58.46658, label: 'Mi ubicación' };
    app.directionsState.destination = { lat: -34.55330, lon: -58.49813, label: 'Parque Sarmiento' };
    app.directionsState.selectedRouteIndex = 0;
    app.directionsState.routes = [
        {
            id: 'r-bus',
            type: 'bus',
            durationMin: 15,
            legs: [{ mode: 'bus', color: '#4f46e5', coords: [[-34.56022, -58.46658], [-34.55330, -58.49813]], stops: [] }],
            steps: [],
            summaryPills: []
        },
        {
            id: 'r-walk',
            type: 'walk',
            durationMin: 47,
            distanceMeters: 3760,
            legs: [{ mode: 'walk', distanceMeters: 3760, durationMin: 47, coords: [[-34.56022, -58.46658], [-34.55330, -58.49813]] }],
            steps: [{ icon: '🚶', text: 'Caminá 3,8 km (~47 min) hasta Parque Sarmiento' }],
            summaryPills: [{ icon: '🚶', text: '47 min' }]
        }
    ];

    app.setDirectionsModeFilter('walk');
    assert.equal(app.directionsState.selectedRouteIndex, 1);
    assert.equal(fitBoundsCalls, 1);
    await new Promise(resolve => setTimeout(resolve, 25));

    assert.equal(fitBoundsCalls, 1);
    const walkPolyline = drawnPolylines.find(p => p.opts?.dashArray);
    assert.ok(walkPolyline);
    assert.equal(walkPolyline.coords.length, 4);
    assert.deepEqual(Array.from(walkPolyline.coords[1]), [-34.558, -58.475]);
    assert.equal(app.directionsState.routes[1].durationMin, 50);
});

test('calculateDirectionsRoutes mantiene la línea directa como fallback si falla el ruteador peatonal', async () => {
    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: { lines: {}, stations: {} },
        bike: []
    }, {
        fetch: async () => { throw new Error('sin red'); },
        AbortController,
        setTimeout,
        clearTimeout
    });

    app.directionsState.origin = { lat: -34.6037, lon: -58.3816, label: 'Obelisco' };
    app.directionsState.destination = { lat: -34.6083, lon: -58.3721, label: 'Plaza de Mayo' };

    await app.calculateDirectionsRoutes();
    const walkRoute = app.directionsState.routes[0];
    assert.equal(walkRoute.type, 'walk');
    assert.deepEqual(Array.from(walkRoute.legs[0].coords, pt => Array.from(pt)), [
        [-34.6037, -58.3816],
        [-34.6083, -58.3721]
    ]);
});

test('setDirectionsWalkBlocks limita el total caminado (origen + destino) y envía max_walk al Worker', async () => {
    const requestedUrls = [];
    const { app } = createDirectionsApp({}, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async (url) => {
            requestedUrls.push(url);
            return { success: true, data: { routes: [] } };
        }
    });

    assert.equal(app.directionsState.walkBlocks, 10);

    // Origen a ~9 cuadras (~900 m) al sur de Catedral (D1: -34.6076, -58.3742)
    // y destino a ~5 cuadras (~500 m) al norte de Facultad de Medicina (D5: -34.5985, -58.3989)
    // Total en línea recta ≈ 1400 m (14 cuadras): NO entra con 10, SÍ entra con 20.
    const origin = { lat: -34.6157, lon: -58.3742, label: 'San Telmo' };
    const destination = { lat: -34.5940, lon: -58.3989, label: 'Recoleta' };

    app.setDirectionsWalkBlocks(10);
    const routes10 = await app.computeDirectionsRoutes(origin, destination);
    assert.equal(routes10.some(r => r.type === 'subte'), false, '9 + 5 cuadras excede el tope total de 10 cuadras');
    assert.match(requestedUrls.at(-1), /max_walk=1000\b/);

    app.setDirectionsWalkBlocks(20);
    const routes20 = await app.computeDirectionsRoutes(origin, destination);
    assert.ok(routes20.some(r => r.type === 'subte'), '9 + 5 cuadras entra dentro del tope total de 20 cuadras');
    assert.match(requestedUrls.at(-1), /max_walk=2000\b/);

    // Valores viejos guardados se redondean a la opción más cercana (5 / 10 / 20)
    app.setDirectionsWalkBlocks(15);
    assert.equal(app.directionsState.walkBlocks, 20);
    app.setDirectionsWalkBlocks(30);
    assert.equal(app.directionsState.walkBlocks, 20);
    app.setDirectionsWalkBlocks(5);
    assert.equal(app.directionsState.walkBlocks, 5);

    // Valor inválido vuelve al defecto (10)
    app.setDirectionsWalkBlocks(99);
    assert.equal(app.directionsState.walkBlocks, 10);
});

test('computeDirectionsRoutes muestra múltiples líneas directas de colectivo en vez de ocultar la segunda', async () => {
    const makeDirectBus = (id, line, durationMin) => ({
        id,
        type: 'bus',
        title: `Línea ${line}`,
        durationMin,
        distanceMeters: 5200,
        summaryPills: [
            { icon: '🚶', text: '4m', color: '#64748b' },
            { icon: '🚌', text: `Línea ${line}`, color: '#f59e0b' },
            { icon: '🚶', text: '2m', color: '#64748b' }
        ],
        legs: [
            { mode: 'walk', durationMin: 4, distanceMeters: 280, coords: [[-34.5600, -58.4685], [-34.5617, -58.4703]] },
            {
                mode: 'bus', lineName: `Línea ${line}`, durationMin: durationMin - 6, distanceMeters: 4800,
                fromName: 'Parada origen', toName: 'Corrientes y Dorrego',
                coords: [[-34.5617, -58.4703], [-34.5916, -58.4470]],
                stops: [
                    { name: 'Parada origen', lat: -34.5617, lon: -58.4703, role: 'board' },
                    { name: 'Corrientes y Dorrego', lat: -34.5916, lon: -58.4470, role: 'alight' }
                ]
            },
            { mode: 'walk', durationMin: 2, distanceMeters: 120, coords: [[-34.5916, -58.4470], [-34.5916, -58.4465]] }
        ],
        steps: [
            { icon: '🚶', text: 'Caminar 280 m' },
            { icon: '🚌', text: `Tomar Línea ${line}` },
            { icon: '🚶', text: 'Caminar 120 m hasta destino' }
        ]
    });

    const { app } = createDirectionsApp({
        trainStatic: { lines: {}, stations: {} },
        subteStatic: { lines: {}, stations: {} }
    }, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async () => ({
            success: true,
            data: { routes: [makeDirectBus('bus-76', '76B', 35), makeDirectBus('bus-19', '19A', 38)] }
        })
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.5600, lon: -58.4685, label: 'Roosevelt y Zapiola' },
        { lat: -34.5916, lon: -58.4465, label: 'Dorrego y Corrientes' }
    );
    const busTitles = routes.filter(r => r.type === 'bus').map(r => r.title);
    assert.deepEqual([...busTitles], ['Línea 76B', 'Línea 19A']);
});

test('computeDirectionsRoutes prioriza menos transbordos y menos caminata a tiempos parecidos', async () => {
    const makeBus = (id, line, durationMin, walk1, walk2, transfers = 0) => ({
        id,
        type: 'bus',
        title: `Línea ${line}`,
        durationMin,
        distanceMeters: 5200,
        summaryPills: [{ icon: '🚌', text: `Línea ${line}`, color: '#f59e0b' }],
        legs: [
            { mode: 'walk', durationMin: Math.ceil(walk1 / 80), distanceMeters: walk1, coords: [[-34.5600, -58.4685], [-34.5617, -58.4703]] },
            {
                mode: 'bus', lineName: `Línea ${line}`, durationMin: 20, distanceMeters: 4200,
                fromName: 'Origen', toName: transfers > 0 ? 'Transbordo' : 'Corrientes y Dorrego',
                coords: [[-34.5617, -58.4703], transfers > 0 ? [-34.5700, -58.4620] : [-34.5916, -58.4470]],
                stops: [
                    { name: 'Origen', lat: -34.5617, lon: -58.4703, role: 'board' },
                    transfers > 0
                        ? { name: 'Transbordo', lat: -34.5700, lon: -58.4620, role: 'alight' }
                        : { name: 'Corrientes y Dorrego', lat: -34.5916, lon: -58.4470, role: 'alight' }
                ]
            },
            ...(transfers > 0 ? [{
                mode: 'bus', lineName: 'Línea 71C', durationMin: 10, distanceMeters: 1500,
                fromName: 'Transbordo', toName: 'Corrientes y Dorrego',
                coords: [[-34.5700, -58.4620], [-34.5916, -58.4470]],
                stops: [
                    { name: 'Transbordo', lat: -34.5700, lon: -58.4620, role: 'board' },
                    { name: 'Corrientes y Dorrego', lat: -34.5916, lon: -58.4470, role: 'alight' }
                ]
            }] : []),
            { mode: 'walk', durationMin: Math.ceil(walk2 / 80), distanceMeters: walk2, coords: [[-34.5916, -58.4470], [-34.5916, -58.4465]] }
        ],
        steps: [{ icon: '🚌', text: `Tomar Línea ${line}` }]
    });

    const { app } = createDirectionsApp({
        trainStatic: { lines: {}, stations: {} },
        subteStatic: { lines: {}, stations: {} }
    }, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async () => ({
            success: true,
            data: {
                routes: [
                    makeBus('bus-combo', '169A + 71C', 32, 150, 100, 1),
                    makeBus('bus-76', '76B', 40, 760, 140, 0),
                    makeBus('bus-19', '19A', 42, 320, 120, 0)
                ]
            }
        })
    });

    app.setDirectionsWalkBlocks(15);
    const routes = await app.computeDirectionsRoutes(
        { lat: -34.5600, lon: -58.4685, label: 'Roosevelt y Zapiola' },
        { lat: -34.5916, lon: -58.4465, label: 'Dorrego y Corrientes' }
    );
    const busTitles = routes.filter(r => r.type === 'bus').map(r => r.title);
    assert.deepEqual([...busTitles], ['Línea 19A', 'Línea 76B']);
});

test('computeRouteDepartureTiming calcula en cuánto viene el Subte en sentido correcto y cuándo salir para llegar justo', async () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0); // 12:00 ART
    const nowTs = Math.floor(nowMs / 1000);
    const { app } = createDirectionsApp({
        subteForecastByBaseStop: {
            D3: [
                // Sentido opuesto (hacia Catedral): debe ignorarse
                { routeId: 'LineaD', routeShort: 'D', tripId: 'opp-1', destination: 'Catedral', arrivalTime: nowTs + 60 },
                // Sentido correcto (hacia Facultad de Medicina): llega en 9 min y otro en 15 min
                { routeId: 'LineaD', routeShort: 'D', tripId: 'fwd-1', destination: 'Facultad de Medicina', arrivalTime: nowTs + 9 * 60 },
                { routeId: 'LineaD', routeShort: 'D', tripId: 'fwd-2', destination: 'Facultad de Medicina', arrivalTime: nowTs + 15 * 60 }
            ]
        }
    });

    // Origen a ~320 m (~4 min a pie) de Tribunales (D3: -34.6018, -58.3855)
    const origin = { lat: -34.6042, lon: -58.3855, label: 'Mi ubicación' };
    const destination = { lat: -34.5985, lon: -58.3989, label: 'Facultad de Medicina' };
    const routes = await app.computeDirectionsRoutes(origin, destination);
    const subteRoute = routes.find(r => r.type === 'subte');

    const timing = app.computeRouteDepartureTiming(subteRoute, nowMs);
    assert.equal(timing.kind, 'transit');
    assert.equal(timing.source, 'live');
    assert.equal(timing.nextArrivalMin, 9);
    assert.equal(timing.followingArrivalMin, 15);
    assert.equal(timing.walkToStopMin, 4);
    assert.equal(timing.leaveInMin, 5);
    assert.equal(timing.status, 'leave-later');
    assert.match(timing.headline, /Salí en 5 min/);
    assert.match(timing.subline, /para llegar justo/);
});

test('computeRouteDepartureTiming avisa si no llegás al próximo y calcula salida para el siguiente alcanzable', () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    const { app } = createDirectionsApp({
        trainArrivalsByStation: {
            T1: {
                data: {
                    timestamp: nowTs,
                    arrivals: [
                        { destino: 'Belgrano C', etaSeconds: 2 * 60, estimatedArrivalTs: nowTs + 2 * 60 },
                        { destino: 'Belgrano C', etaSeconds: 10 * 60, estimatedArrivalTs: nowTs + 10 * 60 }
                    ]
                }
            }
        }
    });

    const route = {
        id: 'train-mitre',
        type: 'train',
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6 },
            {
                mode: 'train',
                lineId: 'mitre',
                lineName: 'Línea Mitre',
                boardStopId: 'T1',
                boardStopName: 'Retiro',
                headsign: 'Belgrano C',
                downstreamStopNames: ['Belgrano C'],
                upstreamStopNames: []
            }
        ]
    };

    const timing = app.computeRouteDepartureTiming(route, nowMs);
    assert.equal(timing.nextArrivalMin, 2);
    assert.equal(timing.catchableArrivalMin, 10);
    assert.equal(timing.walkToStopMin, 6);
    assert.equal(timing.leaveInMin, 4);
    assert.equal(timing.missedNext, true);
    assert.equal(timing.status, 'leave-later-next');
    assert.match(timing.headline, /Salí en 4 min/);
    assert.match(timing.subline, /hay uno muy cerca/i);
    assert.match(timing.nextLabel, /2 min · sig\. 10 min/);
    assert.doesNotMatch(timing.nextLabel, /no llegás/i);
});

test('computeRouteDepartureTiming estima el próximo colectivo por GPS sobre approachCoords e ignora los que ya pasaron o van en sentido contrario', () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    // Recorrido sobre longitud constante -58.4000 yendo hacia el norte (-34.6200 -> -34.6000 -> -34.5900)
    // Parada de ascenso en -34.6000, -58.4000. 0.01 deg lat ≈ 1112 m (~5 min a 220 m/min).
    const { app } = createDirectionsApp({
        bus: [
            // Ya pasó la parada (está al norte en -34.5970): debe ignorarse
            { id: 'passed', route_short_name: '60', direction: 0, latitude: -34.5970, longitude: -58.4000, speed: 0, timestamp: nowTs },
            // Va en sentido opuesto (direction 1): debe ignorarse
            { id: 'wrong-dir', route_short_name: '60', direction: 1, latitude: -34.6050, longitude: -58.4000, speed: 0, timestamp: nowTs },
            // Otra línea cerca: debe ignorarse
            { id: 'other-line', route_short_name: '152', direction: 0, latitude: -34.6040, longitude: -58.4000, speed: 0, timestamp: nowTs },
            // Unidad acercándose a ~1112 m (≈ 5 min) en el sentido correcto
            { id: 'approaching-1', route_short_name: '60', direction: 0, latitude: -34.6100, longitude: -58.4000, speed: 0, timestamp: nowTs },
            // Segunda unidad a ~2224 m (≈ 10 min)
            { id: 'approaching-2', route_short_name: '60', direction: 0, latitude: -34.6200, longitude: -58.4000, speed: 0, timestamp: nowTs }
        ]
    });

    const route = {
        id: 'bus-60',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 400, durationMin: 5 },
            {
                mode: 'bus',
                lineName: 'Línea 60A',
                directionId: 0,
                fromName: 'Parada Cabildo',
                approachCoords: [[-34.6250, -58.4000], [-34.6100, -58.4000], [-34.6000, -58.4000]],
                coords: [[-34.6000, -58.4000], [-34.5900, -58.4000]],
                stops: [{ name: 'Parada Cabildo', lat: -34.6000, lon: -58.4000, role: 'board' }]
            }
        ]
    };

    const timing = app.computeRouteDepartureTiming(route, nowMs);
    assert.equal(timing.source, 'gps');
    assert.equal(timing.nextArrivalMin, 5);
    assert.equal(timing.followingArrivalMin, 10);
    assert.equal(timing.walkToStopMin, 5);
    assert.equal(timing.leaveInMin, 0);
    assert.equal(timing.status, 'leave-now');
    assert.equal(timing.headline, 'Salí ahora');
    assert.match(timing.subline, /Llegás justo/);
});

test('renderDirectionsResults muestra en la tarjeta el próximo arribo, caminata a la parada y cuándo salir', async () => {
    const nowTs = Math.floor(Date.now() / 1000);
    const { app, mockElements } = createDirectionsApp({
        subteForecastByBaseStop: {
            D3: [
                { routeId: 'LineaD', routeShort: 'D', tripId: 't1', destination: 'Facultad de Medicina', arrivalTime: nowTs + 8 * 60 }
            ]
        },
        trainStatic: { lines: {}, stations: {} },
        bike: []
    });

    app.directionsState.origin = { lat: -34.6042, lon: -58.3855, label: 'Origen' };
    app.directionsState.destination = { lat: -34.5985, lon: -58.3989, label: 'Destino' };
    await app.calculateDirectionsRoutes();

    const html = mockElements.get('directions-results').innerHTML;
    assert.match(html, /card-timing-box/);
    assert.match(html, /Salí en \d+ min/);
    assert.match(html, /Próximo:.*8 min/);
    assert.match(html, /Caminar .*~4 min/);
});

test('computeRouteDepartureTiming cubre respaldo geométrico de colectivo sin approachCoords y estados límite', () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    const { app } = createDirectionsApp({
        bus: [
            // Colectivo acercándose desde el sur hacia parada (-34.6000) rumbo al norte (-34.5900)
            { id: 'b-back', route_short_name: '152', direction: 0, latitude: -34.6080, longitude: -58.4000, speed: 0, timestamp: nowTs },
            // Colectivo ya adelantado al norte de la parada: debe ignorarse
            { id: 'b-ahead', route_short_name: '152', direction: 0, latitude: -34.5940, longitude: -58.4000, speed: 0, timestamp: nowTs }
        ]
    });

    const busWithoutApproach = {
        id: 'bus-152',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6 },
            {
                mode: 'bus',
                lineName: 'Línea 152',
                directionId: 0,
                fromName: 'Av. Santa Fe 2000',
                coords: [[-34.6000, -58.4000], [-34.5900, -58.4000]],
                stops: [{ name: 'Av. Santa Fe 2000', lat: -34.6000, lon: -58.4000, role: 'board' }]
            }
        ]
    };
    const hurryTiming = app.computeRouteDepartureTiming(busWithoutApproach, nowMs);
    assert.equal(hurryTiming.source, 'gps');
    assert.equal(hurryTiming.nextArrivalMin, 5);
    assert.equal(hurryTiming.status, 'hurry');
    assert.match(hurryTiming.headline, /Salí ya/);

    // Ya en la parada (sin tramo a pie)
    const atStopRoute = {
        id: 'bus-152-here',
        type: 'bus',
        legs: [busWithoutApproach.legs[1]]
    };
    const atStopTiming = app.computeRouteDepartureTiming(atStopRoute, nowMs);
    assert.equal(atStopTiming.walkToStopMin, 0);
    assert.equal(atStopTiming.status, 'at-stop');
    assert.match(atStopTiming.subline, /Ya estás en la parada/);

    // Sin datos en vivo: informa igualmente el tiempo de caminata a la parada sin inventar horario
    const noDataRoute = {
        id: 'train-urquiza',
        type: 'train',
        legs: [
            { mode: 'walk', distanceMeters: 320, durationMin: 4 },
            { mode: 'train', lineId: 'urquiza', lineName: 'Tren Urquiza', boardStopId: 'U1', boardStopName: 'Lacroze' }
        ]
    };
    const noDataTiming = app.computeRouteDepartureTiming(noDataRoute, nowMs);
    assert.equal(noDataTiming.status, 'no-data');
    assert.equal(noDataTiming.walkToStopMin, 4);
    assert.equal(noDataTiming.leaveInMin, null);
    assert.match(noDataTiming.headline, /4 min a pie/);
});

test('computeDirectionsRoutes limita los resultados a las 3 mejores opciones y acepta otro ramal de la misma línea en aproximación', async () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    const makeBus = (id, line, durationMin) => ({
        id,
        type: 'bus',
        title: `Línea ${line}`,
        durationMin,
        distanceMeters: 4500,
        summaryPills: [{ icon: '🚌', text: `Línea ${line}`, color: '#f59e0b' }],
        legs: [
            { mode: 'walk', durationMin: 3, distanceMeters: 240, coords: [[-34.602, -58.385], [-34.601, -58.385]] },
            {
                mode: 'bus',
                lineName: `Línea ${line}`,
                directionId: 0,
                durationMin: durationMin - 5,
                distanceMeters: 4000,
                fromName: 'Parada A',
                toName: 'Parada B',
                approachCoords: [[-34.611, -58.385], [-34.601, -58.385]],
                coords: [[-34.601, -58.385], [-34.585, -58.385]],
                stops: [
                    { name: 'Parada A', lat: -34.601, lon: -58.385, role: 'board' },
                    { name: 'Parada B', lat: -34.585, lon: -58.385, role: 'alight' }
                ]
            },
            { mode: 'walk', durationMin: 2, distanceMeters: 160, coords: [[-34.585, -58.385], [-34.584, -58.385]] }
        ],
        steps: [{ icon: '🚌', text: `Tomar Línea ${line}` }]
    });

    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: { lines: {}, stations: {} },
        bike: [],
        bus: [
            // Ramal 39B acercándose sobre el tramo de Línea 39E
            { id: 'v39b', route_short_name: '39B', direction: 0, latitude: -34.611, longitude: -58.385, speed: 0, timestamp: nowTs }
        ]
    }, {
        APP_CONFIG: { PATHS: { busRoutePlan: '/planificar-colectivo' } },
        fetchAPI: async () => ({
            success: true,
            data: {
                routes: [
                    makeBus('b1', '39E', 22),
                    makeBus('b2', '60A', 26),
                    makeBus('b3', '152A', 30),
                    makeBus('b4', '12A', 34)
                ]
            }
        })
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.602, lon: -58.385, label: 'Origen' },
        { lat: -34.584, lon: -58.385, label: 'Destino' }
    );
    assert.ok(routes.length >= 4 && routes.length <= 12);
    assert.deepEqual([...routes.slice(0, 4).map(r => r.title)], ['Línea 39E', 'Línea 60A', 'Línea 152A', 'Línea 12A']);

    const timing = app.computeRouteDepartureTiming(routes[0], nowMs);
    assert.equal(timing.source, 'gps');
    assert.equal(timing.nextArrivalMin, 5);
    assert.equal(timing.walkToStopMin, 3);
    assert.equal(timing.leaveInMin, 2);
});

test('flujo guiado: dónde estás -> qué querés hacer -> a dónde vas -> cuánto caminás -> opciones -> recorrido', async () => {
    const preloaded = [];
    const { app, mockElements } = createDirectionsApp({
        trainStatic: { lines: {}, stations: {} },
        bike: []
    }, {
        setTimeout,
        clearTimeout,
        loadSubteStaticFromKV: async () => { preloaded.push('subteStatic'); return true; },
        refreshSubteNow: async () => { preloaded.push('subteLive'); return true; },
        refreshBikeNow: async () => { preloaded.push('bike'); return true; },
        refreshBikeRoutesNow: async () => { preloaded.push('bikeRoutes'); return true; },
        fetchBusSnapshot: async () => { preloaded.push('bus'); return null; },
        updateBusCache: () => {},
        fetchNearbyBusStopsFromWorker: async () => { preloaded.push('nearbyStops'); return []; }
    });

    app.directionsState.isOpen = true;
    assert.equal(app.directionsState.step, 'origin');

    // No avanza si falta el origen
    app.confirmDirectionsOriginStep();
    assert.equal(app.directionsState.step, 'origin');

    // Pregunta 1 -> Pregunta 2 (¿qué querés hacer?) y precarga servicios apenas conoce la ubicación
    app.directionsState.origin = { lat: -34.6020, lon: -58.3850, label: 'Teatro Colón' };
    app.confirmDirectionsOriginStep();
    assert.equal(app.directionsState.step, 'intent');
    assert.equal(mockElements.get('directions-stage-origin').hidden, true);
    assert.equal(mockElements.get('directions-stage-intent').hidden, false);
    assert.equal(mockElements.get('directions-stage-destination').hidden, true);
    assert.ok(preloaded.includes('bus') && preloaded.includes('nearbyStops') && preloaded.includes('subteLive'),
        `debe precargar servicios apenas conoce la ubicación: ${JSON.stringify(preloaded)}`);

    // Pregunta 2: elegir "Ir a un destino" pasa a Pregunta 3 (a dónde vas)
    await app.chooseDirectionsIntent('directions');
    assert.equal(app.directionsState.step, 'destination');
    assert.equal(mockElements.get('directions-stage-intent').hidden, true);
    assert.equal(mockElements.get('directions-stage-destination').hidden, false);
    assert.equal(mockElements.get('directions-stage-walk').hidden, true);

    // Pregunta 3 -> Pregunta 4 (cuánto caminás)
    app.directionsState.destination = { lat: -34.5980, lon: -58.3990, label: 'Facultad de Medicina' };
    app.confirmDirectionsDestinationStep();
    assert.equal(app.directionsState.step, 'walk');
    assert.equal(mockElements.get('directions-stage-destination').hidden, true);
    assert.equal(mockElements.get('directions-stage-walk').hidden, false);

    // Al elegir cuánto caminar con A y B listos calcula opciones, abre la 1ª en acordeón y mantiene la lista visible
    app.chooseDirectionsWalkBlocks(20);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(app.directionsState.walkBlocks, 20);
    assert.equal(app.directionsState.step, 'route');
    assert.equal(app.directionsState.selectedRouteIndex, 0);
    assert.ok(app.directionsState.routes.length >= 1 && app.directionsState.routes.length <= 12);
    assert.match(mockElements.get('directions-results').innerHTML, /dir-accordion-card/);
    assert.match(mockElements.get('directions-results').innerHTML, /dir-timeline/);

    // Destildar el recorrido activo lo saca del mapa; volver a tildarlo lo restaura
    app.toggleDirectionsCompareRoute(0);
    assert.equal(app.directionsState.selectedRouteIndex, null);
    app.toggleDirectionsCompareRoute(0);
    assert.equal(app.directionsState.selectedRouteIndex, 0);

    // Volver a las opciones limpia la selección
    app.backToDirectionsOptions();
    assert.equal(app.directionsState.step, 'options');
    assert.equal(app.directionsState.selectedRouteIndex, null);
});

test('GPS preciso precarga servicios y completa origen sin saltar pantallas; GPS aproximado avisa', async () => {
    const preloaded = [];
    const { app } = createDirectionsApp({}, {
        fetchBusSnapshot: async () => { preloaded.push('bus'); return null; },
        updateBusCache: () => {},
        fetchNearbyBusStopsFromWorker: async () => { preloaded.push('nearbyStops'); return []; },
        acquireUserLocationOnce: () => ({
            cancel() {},
            promise: Promise.resolve({ ok: true, lat: -34.6037, lon: -58.3816, accuracy: 25, precision: 'exact' })
        })
    });
    app.directionsState.isOpen = true;
    app.requestDirectionsOriginGPS({ auto: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(app.directionsState.origin?.lat, -34.6037);
    assert.ok(preloaded.includes('bus') && preloaded.includes('nearbyStops'), 'precarga servicios apenas el GPS resuelve');

    const { app: appApprox } = createDirectionsApp({}, {
        acquireUserLocationOnce: () => ({
            cancel() {},
            promise: Promise.resolve({ ok: true, lat: -34.6037, lon: -58.3816, accuracy: 900, precision: 'approximate' })
        })
    });
    appApprox.directionsState.isOpen = true;
    appApprox.requestDirectionsOriginGPS({ auto: false });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(appApprox.directionsState.originStatus.tone, 'warning');
});

test('autocomplete híbrido USIG + Photon encuentra calles y alturas exactas como freire 535 aunque Photon no las tenga', async () => {
    const requestedUrls = [];
    const { mockElements } = createDirectionsApp({}, {
        fetch: async url => {
            const href = String(url);
            requestedUrls.push(href);
            if (href.includes('servicios.usig.buenosaires.gob.ar')) {
                return {
                    ok: true,
                    json: async () => ({
                        direccionesNormalizadas: [
                            {
                                tipo: 'calle_altura',
                                altura: 535,
                                cod_partido: 'caba',
                                nombre_calle: 'FREIRE, RAMON, CAP. GRAL.',
                                nombre_localidad: 'CABA',
                                nombre_partido: 'CABA',
                                coordenadas: { x: '-58.447544', y: '-34.577537' }
                            },
                            {
                                tipo: 'calle_altura',
                                altura: 535,
                                cod_partido: 'avellaneda',
                                nombre_calle: 'J. M. Freire',
                                nombre_localidad: 'Piñeyro',
                                nombre_partido: 'Avellaneda',
                                coordenadas: { x: -58.38742, y: -34.66837 }
                            }
                        ]
                    })
                };
            }
            // Photon vacío (simula altura sin mapear en OSM)
            return { ok: true, json: async () => ({ features: [] }) };
        },
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-origin').listeners.input({ target: { value: 'freire 535' } });
    await new Promise(resolve => setTimeout(resolve, 350));

    const suggestions = mockElements.get('directions-suggestions');
    assert.equal(suggestions.hidden, false);
    assert.ok(requestedUrls.some(u => u.includes('servicios.usig.buenosaires.gob.ar/normalizar/')));
    assert.match(suggestions.innerHTML, /Cap\. Gral\. Ramon Freire 535/);
    assert.match(suggestions.innerHTML, /CABA/);
    assert.match(suggestions.innerHTML, /J\. M\. Freire 535/);
    assert.match(suggestions.innerHTML, /Piñeyro, Avellaneda/);
});

test('autocomplete muestra sugerencias de calle USIG cuando todavía no se escribió la altura', async () => {
    const { mockElements } = createDirectionsApp({}, {
        fetch: async url => {
            if (String(url).includes('servicios.usig.buenosaires.gob.ar')) {
                return {
                    ok: true,
                    json: async () => ({
                        direccionesNormalizadas: [
                            {
                                tipo: 'calle',
                                altura: null,
                                cod_partido: 'caba',
                                nombre_calle: 'FREIRE, RAMON, CAP. GRAL.',
                                nombre_localidad: 'CABA',
                                nombre_partido: 'CABA'
                            }
                        ]
                    })
                };
            }
            return { ok: true, json: async () => ({ features: [] }) };
        },
        AbortController,
        setTimeout,
        clearTimeout
    });

    mockElements.get('directions-origin').listeners.input({ target: { value: 'freire' } });
    await new Promise(resolve => setTimeout(resolve, 350));

    const suggestions = mockElements.get('directions-suggestions');
    assert.equal(suggestions.hidden, false);
    assert.match(suggestions.innerHTML, /Cap\. Gral\. Ramon Freire/);
    assert.match(suggestions.innerHTML, /Agregá altura/);
});

test('getActiveRouteTransitIds + matchesDirectionsActiveBus muestran solo colectivos en la dirección necesaria', () => {
    const ctx = loadScripts(['js/shared/utils.js', 'js/features/markers-bus-overlay.js', 'js/features/markers-ui.js', 'js/features/markers.js', 'js/features/directions.js'], {
        map: null,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        L: { marker: () => ({}), layerGroup: () => ({}) },
        activeTypes: { bus: false, subte: false, train: false, bike: false },
        layers: {},
        cache: { bus: [] }
    });

    const route = {
        type: 'bus',
        legs: [{
            mode: 'bus',
            lineName: 'Línea 19A',
            directionId: 1,
            headsign: 'Ramal A - IDA',
            approachCoords: [[-34.6150, -58.4000], [-34.6000, -58.4000]],
            coords: [[-34.6000, -58.4000], [-34.5800, -58.4000]]
        }]
    };
    const active = ctx.getActiveRouteTransitIds(route, [route]);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 1 }, active), true);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 0 }, active), false);
    // Sin direction ni rumbo confirmado no debe mostrarse para evitar sentido contrario.
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19' }, active), false);
    // Sin direction pero con rumbo confirmado hacia el Norte (0°) sobre el corredor sí coincide.
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', latitude: -34.6050, longitude: -58.4000, bearing: 5 }, active), true);
    // Incluso con direction: 1, si circula físicamente al Sur (180°) o dice VUELTA se descarta.
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 1, latitude: -34.6050, longitude: -58.4000, bearing: 180 }, active), false);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 1, trip_headsign: 'Ramal A - VUELTA' }, active), false);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '60', direction: 1 }, active), false);

    // Si la ruta no trae directionId ni corredor, permite ambos sentidos.
    const routeNoDir = {
        type: 'bus',
        legs: [{ mode: 'bus', lineName: 'Línea 19A' }]
    };
    const activeNoDir = ctx.getActiveRouteTransitIds(routeNoDir, [routeNoDir]);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 0 }, activeNoDir), true);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '19', direction: 1 }, activeNoDir), true);
});

test('colectivo muy cercano muestra distancia sin decir "no llegás" y enfoca el mapa en colectivo + usuario', () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    let fittedPoints = null;

    const { app, mockElements } = createDirectionsApp({
        bus: [
            {
                id: 'bus-19-near',
                route_short_name: '19',
                direction: 1,
                latitude: -34.6030,
                longitude: -58.4000,
                timestamp: nowTs - 10
            }
        ]
    }, {
        layers: { directionsRoute: { clearLayers() {} } },
        map: {
            fitBounds(bounds) {
                fittedPoints = bounds.points;
            },
            getSize: () => ({ x: 1000, y: 800 })
        },
        L: {
            polyline: () => ({ addTo() { return this; } }),
            circleMarker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            marker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            divIcon: () => ({}),
            latLngBounds: pts => ({ points: pts })
        }
    });

    app.directionsState.origin = { lat: -34.5980, lon: -58.4020, label: 'Mi salida' };
    app.directionsState.destination = { lat: -34.5500, lon: -58.4500, label: 'Destino lejano' };
    const route = {
        id: 'bus-19a',
        type: 'bus',
        title: 'Línea 19A',
        durationMin: 30,
        distanceMeters: 6000,
        summaryPills: [],
        steps: [],
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6, coords: [[-34.5980, -58.4020], [-34.6000, -58.4000]] },
            {
                mode: 'bus',
                lineName: 'Línea 19A',
                directionId: 1,
                fromName: 'Parada A',
                toName: 'Destino',
                approachCoords: [[-34.6100, -58.4000], [-34.6000, -58.4000]],
                coords: [[-34.6000, -58.4000], [-34.5500, -58.4500]],
                stops: [
                    { name: 'Parada A', lat: -34.6000, lon: -58.4000, role: 'board' },
                    { name: 'Destino', lat: -34.5500, lon: -58.4500, role: 'alight' }
                ]
            }
        ]
    };

    const timing = app.computeRouteDepartureTiming(route, nowMs);
    assert.equal(timing.status, 'missed');
    assert.doesNotMatch(timing.headline, /no llegás/i);
    assert.match(timing.headline, /Sin unidades alcanzables en vivo/);
    // Si caminás 6 min y el único colectivo llega en ~2 min, no se señala ni resalta en el mapa
    assert.equal(timing.trackedVehicle, null);
    assert.equal(timing.trackedVehicles.length, 0);

    app.directionsState.routes = [route];
    app.directionsState.isOpen = true;
    app.selectDirectionsRoute(0);

    const html = mockElements.get('directions-results').innerHTML;
    assert.match(html, /Sin unidades alcanzables en vivo/);
    assert.doesNotMatch(html, /no llegás/i);
    assert.ok(Array.isArray(fittedPoints));
});

test('al elegir bondi apunta persona y los 2 próximos colectivos a la parada con distancia y tiempo, filtrando dirección', () => {
    const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    const polylines = [];
    const markers = [];
    const circleTooltips = [];

    const makeLayer = () => ({
        items: [],
        clearLayers() { this.items = []; },
        addTo() { return this; },
        hasLayer(item) { return this.items.includes(item); }
    });
    const baseLayer = makeLayer();

    const ctx = loadScripts(['js/shared/utils.js', 'js/features/markers-bus-overlay.js', 'js/features/markers-ui.js', 'js/features/markers.js', 'js/features/directions.js'], {
        map: null,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        layers: { directionsRoute: baseLayer },
        activeTypes: { bus: false, subte: false, train: false, bike: false },
        cache: {
            bus: [
                // 1º próximo en dirección correcta (0)
                { id: 'v60a-1', route_short_name: '60A', direction: 0, latitude: -34.6050, longitude: -58.4000, timestamp: nowTs - 5 },
                // 2º próximo en dirección correcta (0)
                { id: 'v60a-2', route_short_name: '60A', direction: 0, latitude: -34.6110, longitude: -58.4000, timestamp: nowTs - 5 },
                // 3º en dirección correcta (no debe aparecer como pill porque se muestran los 2 próximos)
                { id: 'v60a-3', route_short_name: '60A', direction: 0, latitude: -34.6180, longitude: -58.4000, timestamp: nowTs - 5 },
                // Colectivo en sentido contrario (direction: 1) muy cerca: debe ignorarse
                { id: 'v60a-opp', route_short_name: '60A', direction: 1, latitude: -34.6020, longitude: -58.4000, timestamp: nowTs - 5 },
                // Otro ramal
                { id: 'v60b', route_short_name: '60B', direction: 0, latitude: -34.6040, longitude: -58.4000, timestamp: nowTs - 5 }
            ]
        },
        L: {
            layerGroup: () => makeLayer(),
            polyline: (coords, opts) => {
                const p = { coords, opts, addTo(target) { target?.items?.push?.(this); return this; } };
                polylines.push(p);
                return p;
            },
            circleMarker: (coords, opts) => {
                const c = {
                    coords,
                    opts,
                    addTo() { return this; },
                    bindTooltip(html) { circleTooltips.push(html); return this; }
                };
                return c;
            },
            marker: (coords, opts) => {
                const m = { coords, opts, addTo() { return this; }, bindTooltip() { return this; } };
                markers.push(m);
                return m;
            },
            divIcon: opts => opts,
            latLngBounds: pts => ({ points: pts })
        }
    });

    const route = {
        id: 'bus-60a',
        type: 'bus',
        title: 'Línea 60A',
        durationMin: 22,
        distanceMeters: 4500,
        summaryPills: [],
        steps: [],
        legs: [
            { mode: 'walk', distanceMeters: 240, durationMin: 3, coords: [[-34.6010, -58.4015], [-34.6000, -58.4000]] },
            {
                mode: 'bus',
                lineName: 'Línea 60A',
                color: '#f59e0b',
                directionId: 0,
                approachCoords: [[-34.6200, -58.4000], [-34.6110, -58.4000], [-34.6050, -58.4000], [-34.6000, -58.4000]],
                coords: [[-34.6000, -58.4000], [-34.5700, -58.4300]],
                stops: [
                    { name: 'Parada Subida', lat: -34.6000, lon: -58.4000, role: 'board' },
                    { name: 'Parada Intermedia', lat: -34.5850, lon: -58.4150, role: 'stop' },
                    { name: 'Parada Bajada', lat: -34.5700, lon: -58.4300, role: 'alight' }
                ]
            }
        ]
    };

    const active = ctx.getActiveRouteTransitIds(route, [route]);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '60A', direction: 0 }, active, { requireExactBranch: true }), true);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '60A', direction: 1 }, active, { requireExactBranch: true }), false);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '60B', direction: 0 }, active, { requireExactBranch: true }), false);
    assert.equal(ctx.matchesDirectionsActiveBus({ route_short_name: '60', direction: 0 }, active, { requireExactBranch: true }), true);

    ctx.directionsState.origin = { lat: -34.6010, lon: -58.4015, label: 'Mi casa' };
    ctx.directionsState.destination = { lat: -34.5700, lon: -58.4300, label: 'Destino' };
    ctx.directionsState.routes = [route];
    ctx.directionsState.isOpen = true;
    ctx.drawDirectionsRoute(route, { fitBounds: false });

    // No traza línea directa bondi-persona: tanto persona como colectivos apuntan a la parada
    assert.equal(polylines.find(p => p.opts?.className === 'dir-bus-user-line'), undefined);

    const personStopLine = polylines.find(p => p.opts?.className === 'dir-person-stop-line');
    assert.ok(personStopLine, 'traza el camino de la persona hacia la parada de subida');
    assert.deepEqual(JSON.parse(JSON.stringify(personStopLine.coords.at(-1))), [-34.6, -58.4]);

    const boardCallout = markers.find(m => String(m.opts?.icon?.html || '').includes('dir-stop-callout is-board is-unified'));
    assert.ok(boardCallout, 'muestra cartel único unificado en la parada de subida con caminata y arribo');
    assert.match(boardCallout.opts.icon.html, /3 min/);
    assert.equal(markers.find(m => String(m.opts?.icon?.html || '').includes('dir-live-pill-walk')), undefined, 'no muestra píldora suelta de caminata');

    // Traza líneas punteadas con halo de contraste para los 2 próximos colectivos (solo el trayecto restante hasta la parada)
    const busStopLines = polylines.filter(p => String(p.opts?.className || '').includes('dir-bus-stop-line'));
    const busStopHalos = polylines.filter(p => String(p.opts?.className || '').includes('dir-bus-stop-halo'));
    assert.equal(busStopLines.length, 2, 'muestra tramos punteados para los 2 próximos colectivos');
    assert.equal(busStopHalos.length, 2, 'dibuja halo de contraste debajo de cada tramo punteado');
    assert.equal(polylines.find(p => p.opts?.className === 'dir-bus-approach-preview'), undefined, 'no dibuja recorrido previo detrás de los colectivos ya ubicados');
    for (const line of busStopLines) {
        assert.ok(line.opts?.dashArray, 'el trayecto restante del colectivo es en línea punteada');
        assert.deepEqual(JSON.parse(JSON.stringify(line.coords.at(-1))), [-34.6, -58.4]);
    }
    // El tramo del 1º colectivo empieza en su posición y no incluye vértices anteriores ya pasados (-34.6200)
    const primaryLine = busStopLines.find(p => String(p.opts?.className || '').includes('is-primary'));
    assert.deepEqual(JSON.parse(JSON.stringify(primaryLine.coords[0])), [-34.605, -58.4]);
    assert.ok(!primaryLine.coords.some(pt => pt[0] < -34.606), 'solo muestra lo que le falta recorrer hasta la parada');

    // Muestra exactamente 2 etiquetas de colectivos (1º y 2º) con distancia y tiempo aproximado
    const busPills = markers.filter(m => String(m.opts?.icon?.html || '').includes('dir-live-pill-bus'));
    assert.equal(busPills.length, 2, 'muestra los 2 próximos colectivos con tiempo aproximado');
    const busHtmls = busPills.map(m => m.opts.icon.html);
    assert.ok(busHtmls.some(h => /🚌 ~\d+ min/.test(h)), 'etiqueta limpia del 1º colectivo con ETA');
    assert.ok(busHtmls.some(h => /2º · ~\d+ min/.test(h)), 'etiqueta limpia del 2º colectivo con ETA');

    // timing expone los 2 colectivos en dirección correcta (nunca el de sentido contrario)
    assert.equal(route._timing.trackedVehicles.length, 2);
    assert.deepEqual(Array.from(route._timing.trackedVehicles, v => v.vehicleKey), ['v60a-1', 'v60a-2']);
    assert.match(route._timing.nextLabel, /sig\./);

    assert.ok(circleTooltips.some(t => t.includes('Subís acá:')));
    assert.ok(circleTooltips.some(t => t.includes('Parada:')));
    assert.ok(circleTooltips.some(t => t.includes('Bajás acá:')));
});

test('subte muestra etiqueta ETA en vivo sobre la estación y bici resalta recorrido por bicisenda', () => {
    const nowTs = Math.floor(Date.now() / 1000);
    const markers = [];
    const polylines = [];
    const bikeTooltips = [];

    const { app } = createDirectionsApp({
        subteForecastByBaseStop: {
            D1: [{ routeId: 'LineaD', routeShort: 'D', destination: 'Congreso de Tucumán', arrivalTime: nowTs + 180 }]
        }
    }, {
        layers: { directionsRoute: { clearLayers() {} } },
        L: {
            polyline: (coords, opts) => {
                const p = { coords, opts, addTo() { return this; } };
                polylines.push(p);
                return p;
            },
            circleMarker: () => ({
                addTo() { return this; },
                bindTooltip(html) { bikeTooltips.push(html); return this; }
            }),
            marker: (coords, opts) => {
                const m = { coords, opts, addTo() { return this; }, bindTooltip() { return this; } };
                markers.push(m);
                return m;
            },
            divIcon: opts => opts
        }
    });

    app.directionsState.origin = { lat: -34.6080, lon: -58.3742, label: 'Inicio' };
    app.directionsState.destination = { lat: -34.5985, lon: -58.3989, label: 'Fin' };
    app.directionsState.isOpen = true;

    const subteRoute = {
        id: 'subte-d',
        type: 'subte',
        title: 'Línea D',
        durationMin: 12,
        distanceMeters: 2500,
        summaryPills: [],
        steps: [],
        legs: [
            { mode: 'walk', distanceMeters: 100, durationMin: 1, coords: [[-34.6080, -58.3742], [-34.6076, -58.3742]] },
            {
                mode: 'subte',
                lineId: 'LineaD',
                lineName: 'Línea D',
                color: '#008033',
                boardStopId: 'D1',
                boardStopName: 'Catedral',
                downstreamStopNames: ['9 de Julio', 'Congreso de Tucumán'],
                coords: [[-34.6076, -58.3742], [-34.5985, -58.3989]],
                stops: [
                    { id: 'D1', name: 'Catedral', lat: -34.6076, lon: -58.3742, role: 'board' },
                    { id: 'D5', name: 'Facultad de Medicina', lat: -34.5985, lon: -58.3989, role: 'alight' }
                ]
            }
        ]
    };

    app.drawDirectionsRoute(subteRoute, { fitBounds: false });
    const etaBadge = markers.find(m => String(m.opts?.icon?.html || '').includes('dir-live-pill-eta'));
    assert.ok(etaBadge, 'muestra etiqueta permanente de arribo en vivo en la estación de subida');
    assert.match(etaBadge.opts.icon.html, /Viene en 3 min/);

    markers.length = 0;
    polylines.length = 0;
    const bikeRoute = {
        id: 'ecobici',
        type: 'bike',
        title: 'Ecobici',
        durationMin: 14,
        distanceMeters: 2400,
        summaryPills: [],
        steps: [],
        legs: [
            {
                mode: 'bike',
                color: '#10b981',
                distanceMeters: 2200,
                coords: [[-34.6020, -58.3850], [-34.6000, -58.3920], [-34.5980, -58.3980]],
                stops: [
                    { id: 'B1', name: 'Plaza Lavalle', lat: -34.6020, lon: -58.3850, role: 'board' },
                    { id: 'B2', name: 'Facultad de Medicina', lat: -34.5980, lon: -58.3980, role: 'alight' }
                ]
            }
        ]
    };
    app.drawDirectionsRoute(bikeRoute, { fitBounds: false });
    const bikePill = markers.find(m => String(m.opts?.icon?.html || '').includes('dir-live-pill-bike'));
    assert.ok(bikePill, 'muestra etiqueta de bicisenda en el recorrido de bici');
    assert.match(bikePill.opts.icon.html, /Bicisenda/);
    assert.ok(bikeTooltips.some(t => t.includes('Retirás bici:')));
    assert.ok(bikeTooltips.some(t => t.includes('Devolvés bici:')));
    assert.ok(polylines.some(p => p.opts?.color === '#10b981' && p.opts?.weight === 6));
});

test('no recomienda bucle de Subte en viajes muy cortos (0 m o < 400 m)', async () => {
    const { app } = createDirectionsApp({
        subteStatic: {
            lines: {
                LineaA: { short: 'A', color: '#0072ce', stationIds: ['A1', 'A2', 'A3'] },
                LineaD: { short: 'D', color: '#008033', stationIds: ['D1', 'D2', 'D3'] }
            },
            stations: {
                A1: { name: 'Perú', lat: -34.6085, lon: -58.3748 },
                A2: { name: 'Piedras', lat: -34.6089, lon: -58.3790 },
                A3: { name: 'Lima', lat: -34.6091, lon: -58.3822 },
                D1: { name: 'Catedral', lat: -34.6076, lon: -58.3742 },
                D2: { name: '9 de Julio', lat: -34.6043, lon: -58.3802 },
                D3: { name: 'Tribunales', lat: -34.6018, lon: -58.3845 }
            }
        }
    });

    const samePointRoutes = await app.computeDirectionsRoutes(
        { lat: -34.6037, lon: -58.3816, label: 'Obelisco' },
        { lat: -34.6037, lon: -58.3816, label: 'Obelisco' }
    );
    assert.equal(samePointRoutes.length, 1);
    assert.equal(samePointRoutes[0].type, 'walk');

    const shortRoutes = await app.computeDirectionsRoutes(
        { lat: -34.6037, lon: -58.3816, label: 'Obelisco' },
        { lat: -34.6042, lon: -58.3810, label: 'Obelisco 60m' }
    );
    assert.ok(!shortRoutes.some(r => r.type === 'subte'), 'No debe sugerir subte para 60 metros');
});

test('conecta ramales particionados de tren (Mitre Retiro -> Tigre y Roca Constitución -> Ezeiza)', async () => {
    const { app } = createDirectionsApp({
        subteStatic: { lines: {}, stations: {} },
        trainStatic: {
            lines: {
                MITRE4: { name: 'Mitre', short: 'Mitre', color: '#ef4444', stationIds: ['M_RET', 'M_3FEB', 'M_BELR'] },
                MITRE2: { name: 'Mitre', short: 'Mitre', color: '#06b6d4', stationIds: ['M_EMPALME', 'M_BELC', 'M_TIGRE'] },
                ROCA8: { name: 'Roca', short: 'Roca', color: '#84cc16', stationIds: ['R_CONST', 'R_KOST', 'R_QUIL'] },
                ROCA1: { name: 'Roca', short: 'Roca', color: '#6366f1', stationIds: ['R_LOMAS', 'R_LANUS', 'R_YRI'] },
                ROCA6: { name: 'Roca', short: 'Roca', color: '#ec4899', stationIds: ['R_TEMP', 'R_BOSQ'] },
                ROCA3: { name: 'Roca', short: 'Roca', color: '#22c55e', stationIds: ['R_TURD', 'R_EZE'] }
            },
            stations: {
                M_RET: { name: 'Retiro', lat: -34.5908, lon: -58.3751 },
                M_3FEB: { name: '3 de Febrero', lat: -34.5724, lon: -58.4237 },
                M_BELR: { name: 'Belgrano R', lat: -34.5681, lon: -58.4648 },
                M_EMPALME: { name: 'Empalme Maldonado', lat: -34.5676, lon: -58.4133 },
                M_BELC: { name: 'Belgrano C', lat: -34.5586, lon: -58.4496 },
                M_TIGRE: { name: 'Tigre', lat: -34.4236, lon: -58.5817 },
                R_CONST: { name: 'Plaza Constitución', lat: -34.6290, lon: -58.3804 },
                R_KOST: { name: 'Darío Santillán y Maximiliano Kosteki', lat: -34.6619, lon: -58.3746 },
                R_QUIL: { name: 'Quilmes', lat: -34.7244, lon: -58.2607 },
                R_YRI: { name: 'Hipólito Yrigoyen', lat: -34.6536, lon: -58.3787 },
                R_LANUS: { name: 'Lanús', lat: -34.7077, lon: -58.3914 },
                R_LOMAS: { name: 'Lomas de Zamora', lat: -34.7606, lon: -58.3976 },
                R_TEMP: { name: 'Temperley', lat: -34.7757, lon: -58.3967 },
                R_BOSQ: { name: 'Bosques', lat: -34.8150, lon: -58.2290 },
                R_TURD: { name: 'Turdera', lat: -34.7951, lon: -58.4080 },
                R_EZE: { name: 'Ezeiza', lat: -34.8540, lon: -58.5229 }
            }
        }
    });

    const mitreRoutes = await app.computeDirectionsRoutes(
        { lat: -34.5914, lon: -58.3746, label: 'Retiro' },
        { lat: -34.4243, lon: -58.5816, label: 'Tigre' }
    );
    const mitre = mitreRoutes.find(r => r.type === 'train');
    assert.ok(mitre, 'Debe encontrar Tren Mitre de Retiro a Tigre');
    assert.equal(mitre.title, 'Mitre');

    const rocaRoutes = await app.computeDirectionsRoutes(
        { lat: -34.6278, lon: -58.3806, label: 'Constitución' },
        { lat: -34.8535, lon: -58.5227, label: 'Ezeiza' }
    );
    const roca = rocaRoutes.find(r => r.type === 'train');
    assert.ok(roca, 'Debe encontrar Tren Roca de Constitución a Ezeiza');
    assert.equal(roca.title, 'Roca');
});

test('encuentra combinación intermodal Tren + Subte para viaje GBA -> CABA y oculta caminatas > 60 min', async () => {
    const { app } = createDirectionsApp({
        subteStatic: {
            lines: {
                LineaH: { short: 'H', color: '#fec300', stationIds: ['H_ONCE', 'H_LASHERAS'] }
            },
            stations: {
                H_ONCE: { name: 'Once', lat: -34.6095, lon: -58.4062 },
                H_LASHERAS: { name: 'Las Heras', lat: -34.5874, lon: -58.3974 }
            }
        },
        trainStatic: {
            lines: {
                SARMIENTO1: { name: 'Sarmiento', short: 'Sarmiento', color: '#009ee2', stationIds: ['S_ONCE', 'S_MORON'] }
            },
            stations: {
                S_ONCE: { name: 'Once', lat: -34.6083, lon: -58.4075 },
                S_MORON: { name: 'Morón', lat: -34.6487, lon: -58.6212 }
            }
        }
    });

    const routes = await app.computeDirectionsRoutes(
        { lat: -34.6487, lon: -58.6212, label: 'Morón' },
        { lat: -34.5875, lon: -58.3970, label: 'Recoleta' }
    );
    assert.ok(routes.some(r => r.id.startsWith('intermodal-train-subte')), 'Debe sugerir Tren Sarmiento + Subte H');
    assert.ok(!routes.some(r => r.type === 'walk'), 'No debe sugerir caminar > 60 min');
});

test('ranking prioriza combinación de Subte mucho más rápida que colectivo o Ecobici directos', () => {
    const { app } = createDirectionsApp();
    const subteCombo = {
        id: 'subte-transfer-H-B',
        type: 'subte',
        title: 'Subte Líneas H y B',
        durationMin: 36,
        legs: [
            { mode: 'walk', distanceMeters: 200 },
            { mode: 'subte', lineName: 'Línea H' },
            { mode: 'subte', lineName: 'Línea B' },
            { mode: 'walk', distanceMeters: 200 }
        ]
    };
    const slowBus = {
        id: 'bus-65',
        type: 'bus',
        title: 'Línea 65A',
        durationMin: 60,
        legs: [
            { mode: 'walk', distanceMeters: 250 },
            { mode: 'bus', lineName: 'Línea 65A' },
            { mode: 'walk', distanceMeters: 200 }
        ]
    };
    const slowBike = {
        id: 'ecobici',
        type: 'bike',
        title: 'Ecobici',
        durationMin: 74,
        legs: [
            { mode: 'walk', distanceMeters: 200 },
            { mode: 'bike' },
            { mode: 'walk', distanceMeters: 200 }
        ]
    };
    const ranked = app.selectTopDirectionsRoutes([slowBike, slowBus, subteCombo], 3);
    assert.equal(ranked[0].id, 'subte-transfer-H-B');
});

test('syncRouteAfterWalkEnrichment sincroniza pasos, píldoras y formatDurationText formatea horas', () => {
    const { app } = createDirectionsApp();
    assert.equal(app.formatDurationText(45), '45 min');
    assert.equal(app.formatDurationText(60), '1 h');
    assert.equal(app.formatDurationText(75), '1 h 15 min');

    const route = {
        id: 'bus-59',
        type: 'bus',
        durationMin: 35,
        distanceMeters: 5000,
        summaryPills: [
            { icon: '🚶', text: '3m', color: '#64748b' },
            { icon: '🚌', text: 'Línea 59A', color: '#4f46e5' },
            { icon: '🚶', text: '2m', color: '#64748b' }
        ],
        legs: [
            { mode: 'walk', distanceMeters: 194, durationMin: 3 },
            { mode: 'bus', lineName: 'Línea 59A', distanceMeters: 4658, durationMin: 25 },
            { mode: 'walk', distanceMeters: 148, durationMin: 2 }
        ],
        steps: [
            { icon: '🚶', text: 'Caminar 194 m (~3 min) hasta Lavalle 1059' },
            { icon: '🚌', text: 'Tomar Línea 59A' },
            { icon: '🚶', text: 'Caminar 148 m (~2 min) hasta destino' }
        ]
    };

    app.syncRouteAfterWalkEnrichment(route, 0, 345);
    assert.equal(route.legs[0].distanceMeters, 345);
    assert.equal(route.legs[0].durationMin, 4);
    assert.equal(route.summaryPills[0].text, '4m');
    assert.match(route.steps[0].text, /345 m/);
    assert.match(route.steps[0].text, /~4 min/);
});

test('calculateDirectionsRoutes no bloquea más de ~1.5 s cuando SOFSE demora en responder', async () => {
    let resolveSlowSofse;
    const slowPromise = new Promise(resolve => { resolveSlowSofse = resolve; });
    const { app } = createDirectionsApp({}, {
        setTimeout,
        clearTimeout,
        getAppPath: () => '/trenes/arribosLinea',
        fetchAPI: async endpoint => {
            if (endpoint.includes('/trenes/arribosLinea')) return slowPromise;
            return { success: false };
        }
    });

    app.directionsState.origin = { lat: -34.5920, lon: -58.3750, label: 'Retiro' };
    app.directionsState.destination = { lat: -34.5590, lon: -58.4510, label: 'Belgrano C' };
    const t0 = Date.now();
    await app.calculateDirectionsRoutes();
    const elapsed = Date.now() - t0;

    assert.ok(app.directionsState.routes.some(r => r.type === 'train'), 'Debe devolver el tren sin quedarse esperando a SOFSE');
    assert.ok(elapsed < 2500, `No debe bloquear indefinidamente (tardó ${elapsed} ms)`);
    resolveSlowSofse({ success: false });
});

test('formatUsigStreetName capitaliza San y Santa correctamente', () => {
    const { app } = createDirectionsApp();
    assert.equal(app.formatUsigStreetName('SANTA FE AV.'), 'Av. Santa Fe');
    assert.equal(app.formatUsigStreetName('SAN MARTIN AV.'), 'Av. San Martin');
    assert.equal(app.formatUsigStreetName('SAN JUAN AV.'), 'Av. San Juan');
});

test('computeRouteDepartureTiming usa horario programado con aviso cuando no hay colectivo en tiempo real (GPS)', () => {
    const { app } = createDirectionsApp({ bus: [] });

    // Miércoles 16/12/2026 10:03:00 hora Argentina (13:03:00 UTC) -> service_id HI
    const nowMs = Date.UTC(2026, 11, 16, 13, 3, 0);
    // Cabecera sale cada 10 min desde 07:00:00 (25200) hasta 21:00:00 (75600)
    // Parada de subida está a 12 min (720 s) desde cabecera -> pasos a 10:02, 10:12, 10:22...
    const route = {
        id: 'bus-60c',
        type: 'bus',
        title: 'Línea 60C',
        durationMin: 28,
        distanceMeters: 5000,
        summaryPills: [],
        steps: [],
        legs: [
            { mode: 'walk', distanceMeters: 320, durationMin: 4, coords: [[-34.602, -58.402], [-34.600, -58.400]] },
            {
                mode: 'bus',
                lineName: 'Línea 60C',
                directionId: 0,
                fromName: 'Av. Cabildo 1000',
                toName: 'Constitución',
                coords: [[-34.600, -58.400], [-34.628, -58.380]],
                stops: [
                    { name: 'Av. Cabildo 1000', lat: -34.600, lon: -58.400, role: 'board' },
                    { name: 'Constitución', lat: -34.628, lon: -58.380, role: 'alight' }
                ],
                schedule: {
                    offsetSec: 720,
                    offsets: { HI: 720, SI: 600 },
                    windows: {
                        HI: [[25200, 75600, 600]],
                        SI: [[28800, 72000, 900]]
                    }
                }
            }
        ]
    };

    const timing = app.computeRouteDepartureTiming(route, nowMs);
    assert.equal(timing.source, 'scheduled');
    assert.equal(timing.isScheduled, true);
    assert.equal(timing.nextArrivalMin, 9); // 10:12 - 10:03 = 9 min
    assert.equal(timing.scheduledClockText, '10:12');
    assert.equal(timing.headwayMin, 10);
    assert.equal(timing.leaveInMin, 5); // 9 - 4 min caminata
    assert.equal(timing.headline, 'Salí en 5 min');
    assert.match(timing.subline, /prog\. 10:12/i);
    assert.match(timing.subline, /sin tiempo real/i);

    const compactHtml = app.buildRouteTimingHtml(timing, { routeIndex: 0, compact: true });
    assert.match(compactHtml, /is-scheduled/);
    assert.match(compactHtml, /Programado/);
    assert.match(compactHtml, /10:12/);

    const detailHtml = app.buildRouteTimingHtml(timing, { routeIndex: 0, compact: false });
    assert.match(detailHtml, /Programado/);
    assert.match(detailHtml, /10:12/);
    assert.match(detailHtml, /cada ~10 min/i);

    // Sábado 19/12/2026 08:05:00 AR (11:05:00 UTC) -> usa service_id SI (offset 10 min, cada 15 min desde 08:00 -> 08:10, 08:25)
    const satMs = Date.UTC(2026, 11, 19, 11, 5, 0);
    const satTiming = app.computeRouteDepartureTiming(route, satMs);
    assert.equal(satTiming.source, 'scheduled');
    assert.equal(satTiming.scheduledClockText, '08:10');
    assert.equal(satTiming.headwayMin, 15);

    // Madrugada fuera de horario habitual: 02:30:00 AR (05:30:00 UTC) -> próximo recién a las 07:12 (> 90 min)
    const nightMs = Date.UTC(2026, 11, 16, 5, 30, 0);
    const nightTiming = app.computeRouteDepartureTiming(route, nightMs);
    assert.equal(nightTiming.source, 'scheduled');
    assert.equal(nightTiming.status, 'scheduled-later');
    assert.match(nightTiming.headline, /Próximo programado 07:12/);
    assert.match(nightTiming.subline, /fuera de horario habitual/i);

    // Si hay GPS en vivo acercándose, prioriza GPS por sobre el horario programado
    const liveTs = Math.floor(nowMs / 1000);
    app.cache.bus = [{
        id: 'live-60c',
        route_short_name: '60C',
        direction: 0,
        latitude: -34.596,
        longitude: -58.400,
        bearing: 180,
        timestamp: liveTs - 5
    }];
    const liveTiming = app.computeRouteDepartureTiming(route, nowMs);
    assert.equal(liveTiming.source, 'gps');
    assert.equal(liveTiming.isScheduled, false);
});

test('renderDirectionsLiveOverlay dibuja píldora de horario programado cuando no hay GPS en vivo', () => {
    const markers = [];
    const baseLayer = {
        clearLayers() {},
        addTo() { return this; },
        hasLayer() { return true; }
    };
    const { app } = createDirectionsApp({ bus: [] }, {
        layers: { directionsRoute: baseLayer },
        L: {
            layerGroup: () => baseLayer,
            polyline: () => ({ addTo() { return this; } }),
            circleMarker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            marker: (coords, opts) => {
                const m = { coords, opts, addTo() { return this; }, bindTooltip() { return this; } };
                markers.push(m);
                return m;
            },
            divIcon: opts => opts
        }
    });

    app.directionsState.origin = { lat: -34.602, lon: -58.402, label: 'Origen' };
    app.directionsState.destination = { lat: -34.628, lon: -58.380, label: 'Destino' };
    const route = {
        id: 'bus-sched',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 200, durationMin: 3, coords: [[-34.602, -58.402], [-34.600, -58.400]] },
            {
                mode: 'bus',
                lineName: 'Línea 60C',
                color: '#f59e0b',
                coords: [[-34.600, -58.400], [-34.628, -58.380]],
                stops: [{ name: 'Parada Subida', lat: -34.600, lon: -58.400, role: 'board' }],
                schedule: {
                    offsetSec: 0,
                    windows: { HI: [[0, 86400, 600]], SI: [[0, 86400, 600]], DI: [[0, 86400, 600]] }
                }
            }
        ]
    };

    app.renderDirectionsLiveOverlay(route);
    const boardCallout = markers.find(m => String(m.opts?.icon?.html || '').includes('dir-stop-callout is-board is-unified'));
    assert.ok(boardCallout, 'muestra cartel único unificado en la parada con horario programado cuando no hay GPS');
    assert.match(boardCallout.opts.icon.html, /🕒 \d{2}:\d{2}/);
    assert.equal(markers.find(m => String(m.opts?.icon?.html || '').includes('dir-live-pill-scheduled')), undefined, 'no muestra píldora marrón separada');
});

test('computeRouteDepartureTiming no inventa servicio en fin de semana para ramales solo hábiles y alinea ETA compacta al segundo colectivo alcanzable', () => {
    const { app } = createDirectionsApp({ bus: [] });

    // 1) Ramal solo días hábiles (HI) consultado el sábado 19/12/2026 11:15 AR (14:15 UTC)
    const weekdayOnlyRoute = {
        id: 'bus-50b',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 240, durationMin: 3 },
            {
                mode: 'bus',
                lineName: 'Línea 50B',
                coords: [[-34.638, -58.405], [-34.610, -58.393]],
                stops: [{ name: 'Av. Caseros 3020', lat: -34.638, lon: -58.405, role: 'board' }],
                schedule: {
                    offsetSec: 1320, // 22 min
                    windows: { HI: [[30960, 42780, 720]] } // 08:36..11:53 -> pasa 08:58
                }
            }
        ]
    };
    const satMs = Date.UTC(2026, 11, 19, 14, 15, 0); // Sáb 11:15 AR
    const satTiming = app.computeRouteDepartureTiming(weekdayOnlyRoute, satMs);
    assert.equal(satTiming.source, 'scheduled');
    assert.equal(satTiming.status, 'scheduled-later');
    assert.match(satTiming.headline, /Próximo programado lun 08:58/);
    assert.match(satTiming.subline, /Sin servicio programado hoy/i);

    // 2) Miércoles 14:30 AR -> ya terminó el servicio de hoy, próximo es mañana 08:58
    const wedAfternoonMs = Date.UTC(2026, 11, 16, 17, 30, 0);
    const wedTiming = app.computeRouteDepartureTiming(weekdayOnlyRoute, wedAfternoonMs);
    assert.equal(wedTiming.status, 'scheduled-later');
    assert.match(wedTiming.headline, /Próximo programado mañana 08:58/);

    // 3) catchableIndex > 0: primer bondi en 2 min (10:02), caminata 6 min, segundo bondi en 12 min (10:12)
    const catchNextRoute = {
        id: 'bus-next',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6 },
            {
                mode: 'bus',
                lineName: 'Línea 60A',
                coords: [[-34.600, -58.400], [-34.590, -58.400]],
                stops: [{ name: 'Parada Test', lat: -34.600, lon: -58.400, role: 'board' }],
                schedule: {
                    offsetSec: 120, // +2 min -> 10:02, 10:12, 10:22
                    windows: { HI: [[25200, 75600, 600]] }
                }
            }
        ]
    };
    const wedMorningMs = Date.UTC(2026, 11, 16, 13, 0, 0); // Mié 10:00 AR
    const nextTiming = app.computeRouteDepartureTiming(catchNextRoute, wedMorningMs);
    assert.equal(nextTiming.status, 'leave-later-next');
    assert.equal(nextTiming.scheduledClockText, '10:12');
    assert.equal(nextTiming.catchableArrivalMin, 12);
    const compactHtml = app.buildRouteTimingHtml(nextTiming, { routeIndex: 0, compact: true });
    assert.match(compactHtml, /10:12 \(~12 min\)/);
    assert.doesNotMatch(compactHtml, /10:12 \(~2 min\)/);
});

test('validBranches y filtro de corredor ocultan colectivos fuera de ruta y ramales incompatibles en el mapa', () => {
    const nowMs = Date.UTC(2026, 11, 17, 20, 0, 0);
    const nowTs = Math.floor(nowMs / 1000);
    const ctx = loadScripts([
        'js/shared/utils.js',
        'js/features/directions.js',
        'js/features/markers-bus-overlay.js',
        'js/features/markers.js'
    ], {
        isFeatureEnabled: () => true,
        lineColors: {},
        getBusDisplayLine: v => String(v?.route_short_name || ''),
        getVehicleShortName: v => String(v?.route_short_name || ''),
        cache: {
            bus: [
                // 60C sobre Cabildo (ramal que NO va a Unicenter -> debe excluirse si validBranches es solo J/K/Ñ)
                { id: 'v60c', route_short_name: '60C', direction: 0, latitude: -34.5650, longitude: -58.4550, bearing: 325, timestamp: nowTs - 10 },
                // 60J sobre Cabildo (ramal válido aproximándose -> debe aceptarse)
                { id: 'v60j', route_short_name: '60J', direction: 0, latitude: -34.5650, longitude: -58.4550, bearing: 325, timestamp: nowTs - 10 },
                // 60J a 5 km fuera del corredor (en Vicente López / río) -> debe excluirse del mapa
                { id: 'v60j-far', route_short_name: '60J', direction: 0, latitude: -34.5200, longitude: -58.4700, bearing: 325, timestamp: nowTs - 10 }
            ],
            subteStatic: { lines: {}, stations: {} },
            trainStatic: { lines: {}, stations: {} },
            bike: []
        }
    });

    assert.deepEqual({ ...ctx.parseBusLineParts('60ENIE') }, { base: '60', branch: 'Ñ' });
    assert.deepEqual({ ...ctx.parseBusLineParts('60Ñ') }, { base: '60', branch: 'Ñ' });

    const route = {
        id: 'bus-60-unicenter',
        type: 'bus',
        title: 'Línea 60 (J, K, Ñ)',
        legs: [
            { mode: 'walk', distanceMeters: 80, durationMin: 1, coords: [[-34.5574, -58.4606], [-34.5574, -58.4602]] },
            {
                mode: 'bus',
                lineName: 'Línea 60Ñ',
                directionId: 0,
                validBranches: [
                    { line: '60J', branch: 'J', headsign: 'a Panamericana R', boardStop: '2647 CABILDO AV.', sameStop: true },
                    { line: '60K', branch: 'K', headsign: 'a Maschwitz', boardStop: '2647 CABILDO AV.', sameStop: true },
                    { line: '60Ñ', branch: 'Ñ', headsign: 'a Panamericana', boardStop: '2647 CABILDO AV.', sameStop: true }
                ],
                approachCoords: [[-34.5700, -58.4500], [-34.5650, -58.4550], [-34.5574, -58.4602]],
                coords: [[-34.5574, -58.4602], [-34.5380, -58.4765], [-34.5080, -58.5260]],
                stops: [
                    { name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, role: 'board' },
                    { name: 'PANAMERICANA 80', lat: -34.5080, lon: -58.5260, role: 'alight' }
                ]
            }
        ]
    };

    const active = ctx.getActiveRouteTransitIds(route, [route]);
    assert.equal(active.strictBranchLines.has('60'), true);
    assert.equal(active.busLineBranches.get('60').has('J'), true);
    assert.equal(active.busLineBranches.get('60').has('Ñ'), true);

    // 60C en el corredor es rechazado (ramal incompatible); 60J en el corredor pasa; 60J lejos del corredor es rechazado
    assert.equal(ctx.matchesDirectionsActiveBus(ctx.cache.bus[0], active), false);
    assert.equal(ctx.matchesDirectionsActiveBus(ctx.cache.bus[1], active), true);
    assert.equal(ctx.matchesDirectionsActiveBus(ctx.cache.bus[2], active), false);

    // timing.js toma el 60J válido y descarta el 60C incompatible
    const arrivals = ctx.getBusLegArrivals(route.legs[1], nowTs);
    assert.equal(arrivals.length, 1);
    assert.equal(arrivals[0].vehicleKey, 'v60j');
});

test('renderDirectionsResults y renderSelectedRouteDetail muestran destinos del cartel y si es rápido/expreso/común en vez de letras sueltas', () => {
    const { app, mockElements } = createDirectionsApp({ bus: [] });
    const route = {
        id: 'bus-60-cartel',
        type: 'bus',
        title: 'Línea 60 · Est. Escobar · Ing. Maschwitz · Rincón de Milberg',
        durationMin: 59,
        distanceMeters: 11200,
        summaryPills: [{ icon: '🚌', text: 'Línea 60', color: '#f59e0b' }],
        legs: [
            { mode: 'walk', distanceMeters: 80, durationMin: 1, coords: [[-34.5574, -58.4606], [-34.5574, -58.4602]] },
            {
                mode: 'bus',
                lineName: 'Línea 60Ñ',
                displayLineName: 'Línea 60',
                destination: 'Rincón de Milberg',
                destinationSummary: 'Est. Escobar · Ing. Maschwitz · Rincón de Milberg',
                serviceTypes: ['Semirrápido', 'Rápido'],
                hasCommonService: true,
                fromName: '2647 CABILDO AV.',
                toName: 'PARANÁ 3982-4000',
                coords: [[-34.5574, -58.4602], [-34.5080, -58.5260]],
                stops: [
                    { name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, role: 'board' },
                    { name: 'PARANÁ 3982-4000', lat: -34.5080, lon: -58.5260, role: 'alight' }
                ],
                validBranches: [
                    { line: '60Q', branch: 'Q', destination: 'Est. Escobar', via: 'x Jumbo', sameStop: true, boardStop: '2647 CABILDO AV.' },
                    { line: '60V', branch: 'V', destination: 'Est. Escobar', serviceType: 'Semirrápido', sameStop: true, boardStop: '2647 CABILDO AV.' },
                    { line: '60W', branch: 'W', destination: 'Est. Escobar', serviceType: 'Rápido', sameStop: true, boardStop: '2647 CABILDO AV.' },
                    { line: '60K', branch: 'K', destination: 'Ing. Maschwitz', via: 'x Panamericana', sameStop: true, boardStop: '2647 CABILDO AV.' },
                    { line: '60L', branch: 'L', destination: 'Ing. Maschwitz', via: 'x Au. Palazzo', sameStop: false, boardStop: '2975 CABILDO AV.' }
                ]
            }
        ],
        steps: [{ icon: '🚌', text: 'Tomar Línea 60 hacia Est. Escobar, Ing. Maschwitz (común o Semirrápido / Rápido)' }]
    };

    app.directionsState.routes = [route];
    app.directionsState.selectedRouteIndex = 0;
    app.renderDirectionsResults();
    const listHtml = mockElements.get('directions-results').innerHTML;
    assert.match(listHtml, /Ramales del 60 \(5\)/);
    assert.match(listHtml, /data-action="directions-select-branch"/);
    assert.match(listHtml, /Est\. Escobar/);
    assert.match(listHtml, /Ing\. Maschwitz/);
    assert.match(listHtml, /Semirrápido/);
    assert.match(listHtml, /Rápido/);
    assert.match(listHtml, /Común/);
    assert.match(listHtml, /60W/);

    app.renderSelectedRouteDetail(route, 0);
    const detailHtml = mockElements.get('directions-results').innerHTML;
    assert.match(detailHtml, /Cartel del 60 que te sirve/);
    assert.match(detailHtml, /Est\. Escobar/);
    assert.match(detailHtml, /Común \(x Jumbo\)/);
    assert.match(detailHtml, /Semirrápido/);
    assert.match(detailHtml, /Rápido/);
    assert.match(detailHtml, /También desde/);
});

test('selectTopDirectionsRoutes prioriza colectivo/subte/tren como #1 en viajes > 2.2 km por sobre pedalear en Ecobici', () => {
    const { app } = createDirectionsApp();
    const longBike = {
        id: 'ecobici-long',
        type: 'bike',
        title: 'Ecobici',
        durationMin: 36,
        distanceMeters: 6800,
        legs: [
            { mode: 'walk', distanceMeters: 200 },
            { mode: 'bike', distanceMeters: 6400 },
            { mode: 'walk', distanceMeters: 200 }
        ]
    };
    const directBus = {
        id: 'bus-151',
        type: 'bus',
        title: 'Línea 151',
        durationMin: 41,
        distanceMeters: 6300,
        legs: [
            { mode: 'walk', distanceMeters: 350 },
            { mode: 'bus', lineName: 'Línea 151', distanceMeters: 5600 },
            { mode: 'walk', distanceMeters: 350 }
        ]
    };

    const ranked = app.selectTopDirectionsRoutes([longBike, directBus], 5);
    assert.equal(ranked[0].id, 'bus-151', 'El colectivo debe auto-seleccionarse primero en viajes de ~6.5 km');
    assert.equal(ranked[1].id, 'ecobici-long', 'Ecobici sigue disponible como alternativa');
});

test('cámara inteligente enfoca Dónde subo (maxZoom 15) sin alejar a destino lejano, mantiene A/B arrastrables y permite alternar a Ruta completa / Bajada', () => {
    const fitCalls = [];
    const createdMarkers = [];
    const { app, mockElements } = createDirectionsApp({ bus: [] }, {
        layers: { directionsRoute: { clearLayers() {} } },
        map: {
            fitBounds(bounds, opts) {
                fitCalls.push({ points: bounds.points, maxZoom: opts?.maxZoom });
            },
            on() {},
            getSize: () => ({ x: 1200, y: 800 })
        },
        L: {
            polyline: () => ({ addTo() { return this; } }),
            circleMarker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            marker: (coords, opts) => {
                const m = { coords, opts, addTo() { return this; }, bindTooltip() { return this; }, on() { return this; } };
                createdMarkers.push(m);
                return m;
            },
            divIcon: opts => opts,
            latLngBounds: pts => ({ points: pts })
        }
    });

    app.directionsState.isOpen = true;
    app.directionsState.origin = { lat: -34.5605, lon: -58.4620, label: 'Moldes 2431' };
    app.directionsState.destination = { lat: -34.5895, lon: -58.4250, label: 'Scalabrini Ortiz 1500' };
    const route = {
        id: 'bus-151',
        type: 'bus',
        title: 'Línea 151',
        durationMin: 40,
        distanceMeters: 6400,
        summaryPills: [{ icon: '🚌', text: 'Línea 151', color: '#7c3aed' }],
        steps: [
            { icon: '🚶', text: 'Caminar 280 m hasta Av. Cabildo 2100' },
            { icon: '🚌', text: 'Tomar Línea 151' },
            { icon: '🚶', text: 'Bajar en Scalabrini Ortiz 1480 y caminar al destino' }
        ],
        legs: [
            { mode: 'walk', distanceMeters: 280, durationMin: 4, coords: [[-34.5605, -58.4620], [-34.5618, -58.4590]] },
            {
                mode: 'bus',
                lineName: 'Línea 151',
                color: '#7c3aed',
                fromName: '2100 CABILDO AV.',
                toName: '1480 SCALABRINI ORTIZ RAUL AV.',
                coords: [[-34.5618, -58.4590], [-34.5630, -58.4575], [-34.5890, -58.4255]],
                stops: [
                    { name: '2100 CABILDO AV.', lat: -34.5618, lon: -58.4590, role: 'board' },
                    { name: '1480 SCALABRINI ORTIZ RAUL AV.', lat: -34.5890, lon: -58.4255, role: 'alight' }
                ]
            },
            { mode: 'walk', distanceMeters: 90, durationMin: 1, coords: [[-34.5890, -58.4255], [-34.5895, -58.4250]] }
        ]
    };
    app.directionsState.routes = [route];
    app.selectDirectionsRoute(0);

    // 1. Encuadre inicial en modo 'boarding': maxZoom 15 (menos zoom para ver caminata + colectivos) y NO incluye el destino lejano (-34.5895)
    assert.equal(fitCalls.length, 1);
    assert.equal(fitCalls[0].maxZoom, 15);
    assert.ok(!fitCalls[0].points.some(pt => Math.abs(pt[0] - (-34.5895)) < 1e-4), 'No debe alejar la cámara hasta el destino lejano al abrir');

    // 2. Pines A y B siguen siendo arrastrables aun con ruta calculada
    const pinOrigin = createdMarkers.find(m => m.opts?.icon?.className === 'directions-pin-origin');
    const pinDest = createdMarkers.find(m => m.opts?.icon?.className === 'directions-pin-dest');
    assert.equal(pinOrigin?.opts?.draggable, true);
    assert.equal(pinDest?.opts?.draggable, true);

    // 3. La tarjeta muestra directamente dónde subís y pasos clicables
    const resultsHtml = mockElements.get('directions-results').innerHTML;
    assert.match(resultsHtml, /Subís en <strong>/);
    assert.match(resultsHtml, /data-action="directions-focus-step"/);

    // 4. Alternar a 'full' incluye todo el viaje; tocar el último paso enfoca la bajada (-34.5895) con maxZoom 17
    app.setDirectionsCameraMode('full', { collapseMobileSheet: false });
    assert.equal(fitCalls.at(-1).maxZoom, 16);
    assert.ok(fitCalls.at(-1).points.some(pt => Math.abs(pt[0] - (-34.5895)) < 1e-4));

    app.focusDirectionsStepOnMap(0, 2);
    assert.equal(fitCalls.at(-1).maxZoom, 17);
    assert.ok(fitCalls.at(-1).points.some(pt => Math.abs(pt[0] - (-34.5895)) < 1e-4));
});

test('estimateBusRideMinutes: viajes largos usan velocidad comercial mayor que los cortos y consideran paradas', () => {
    const app = loadScripts(['js/shared/utils.js', 'js/features/directions.js'], {});
    assert.equal(app.estimateBusRideMinutes(1000), 4);
    // ~10,5 km por avenidas (ej. 60 Cabildo -> Olivos): ~32 min, no ~48 min
    const long = app.estimateBusRideMinutes(10500);
    assert.ok(long >= 28 && long <= 36, `esperado 28-36, fue ${long}`);
    assert.ok(app.estimateBusRideMinutes(5000) < 5000 / (13.2 * 1000 / 60) + 0.5);
    // Misma distancia, menos paradas => más rápido (sin bono arbitrario por nombre)
    const fastStops = app.estimateBusRideMinutes(10800, 10);
    const localStops = app.estimateBusRideMinutes(10800, 42);
    assert.ok(fastStops < localStops, `10 paradas (${fastStops}m) debe ser más rápido que 42 paradas (${localStops}m)`);
});

test('syncRouteDurationWithTiming: descuenta espera duplicada cuando caminás 10 min y el bondi llega en 10 min, y usa HI/DI del GTFS', () => {
    const app = loadScripts(['js/shared/utils.js', 'js/features/directions.js'], {});
    const route = {
        type: 'bus',
        durationMin: 60,
        legs: [
            { mode: 'walk', durationMin: 10, distanceMeters: 780 },
            { mode: 'bus', lineName: 'Línea 60W', durationMin: 35, rideMinByService: { HI: 34, SI: 29, DI: 28 } },
            { mode: 'walk', durationMin: 7, distanceMeters: 540 }
        ]
    };
    // Lunes 20:50 AR (HI): caminás 10 min y el bondi pasa en 10 min => espera 0 min -> 10 + 34 + 7 = 51 min
    const mondayMs = Date.UTC(2026, 4, 4, 23, 50, 0);
    const timingMon = { status: 'leave-now', walkToStopMin: 10, catchableArrivalMin: 10, nextArrivalMin: 10, leaveInMin: 0 };
    const durMon = app.syncRouteDurationWithTiming(route, timingMon, mondayMs);
    assert.equal(durMon, 51);
    assert.equal(timingMon.waitAtStopMin, 0);
    assert.ok(timingMon.arriveAtText, 'calcula hora estimada de llegada');

    // Domingo 14:00 AR (DI): usa rideMinByService.DI (28 min) -> 10 + 28 + 7 = 45 min
    const sundayMs = Date.UTC(2026, 4, 3, 17, 0, 0);
    const timingSun = { status: 'leave-later', walkToStopMin: 10, catchableArrivalMin: 16, nextArrivalMin: 16, leaveInMin: 6 };
    const durSun = app.syncRouteDurationWithTiming(route, timingSun, sundayMs);
    assert.equal(durSun, 45);
    assert.equal(timingSun.waitAtStopMin, 0);

    // Ya en la parada (walk 0) esperando 6 min -> 0 + 6 + 34 + 7 = 47 min
    const atStopRoute = {
        type: 'bus',
        durationMin: 40,
        legs: [
            { mode: 'bus', lineName: 'Línea 60W', durationMin: 34 },
            { mode: 'walk', durationMin: 7, distanceMeters: 540 }
        ]
    };
    const timingAtStop = { status: 'at-stop', walkToStopMin: 0, nextArrivalMin: 6, catchableArrivalMin: 6, leaveInMin: 0 };
    assert.equal(app.syncRouteDurationWithTiming(atStopRoute, timingAtStop, mondayMs), 47);
});

test('selectDirectionsBusBranch: aislar ramal 60W actualiza tiempos, horarios, mapa y filtra GPS solo a 60W; volver a Todos restaura', () => {
    const mockElements = new Map();
    const makeEl = id => {
        const el = {
            id,
            hidden: false,
            innerHTML: '',
            textContent: '',
            value: '',
            dataset: {},
            style: {},
            classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
            setAttribute() {},
            addEventListener() {},
            querySelector() { return null; },
            querySelectorAll() { return []; }
        };
        mockElements.set(id, el);
        return el;
    };
    ['search', 'directions-results', 'directions-camera-bar', 'directions-camera-buses', 'directions-camera-alighting'].forEach(makeEl);

    const nowTs = Math.floor(Date.now() / 1000);
    const busVehicles = [
        { id: 'vW', route_short_name: '60W', direction: 0, latitude: -34.5605, longitude: -58.4565, speed: 6, timestamp: nowTs, trip_headsign: 'Rápido - IDA' },
        { id: 'vS', route_short_name: '60S', direction: 0, latitude: -34.5600, longitude: -58.4570, speed: 5, timestamp: nowTs, trip_headsign: 'a Escobar' },
        { id: 'vPlain', route_short_name: '60', direction: 0, latitude: -34.5602, longitude: -58.4568, speed: 5, timestamp: nowTs, trip_headsign: 'a Escobar' }
    ];

    const ctx = loadScripts(['js/shared/utils.js', 'js/features/markers-bus-overlay.js', 'js/features/markers-ui.js', 'js/features/markers.js', 'js/features/directions.js'], {
        document: {
            getElementById: id => mockElements.get(id) || null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener() {},
            body: { dataset: {}, classList: { toggle() {} } }
        },
        cache: { bus: busVehicles },
        activeTypes: { bus: true, subte: false, train: false, bike: false },
        map: {
            getZoom: () => 15,
            getBounds: () => ({ contains: () => true }),
            fitBounds() {},
            on() {},
            off() {},
            addLayer() {},
            removeLayer() {}
        },
        L: {
            latLngBounds: pts => ({ pts }),
            layerGroup: () => ({ addTo() { return this; }, clearLayers() {}, addLayer() {} }),
            polyline: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            circleMarker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            marker: () => ({ addTo() { return this; }, bindTooltip() { return this; }, on() { return this; } }),
            divIcon: opts => opts
        }
    });

    const schedW = { offsetSec: 300, windows: { HI: [[0, 86400, 480]] } };
    const schedS = { offsetSec: 600, windows: { HI: [[0, 86400, 1800]] } };
    const multiRoute = {
        id: 'bus-60-multi',
        type: 'bus',
        title: 'Línea 60 · Est. Escobar · Maschwitz',
        durationMin: 60,
        distanceMeters: 11800,
        summaryPills: [
            { icon: '🚶', text: '10m', color: '#64748b' },
            { icon: '🚌', text: 'Línea 60', color: '#f59e0b' },
            { icon: '🚶', text: '7m', color: '#64748b' }
        ],
        steps: [{ icon: '🚌', text: 'Tomar Línea 60' }],
        legs: [
            { mode: 'walk', durationMin: 10, distanceMeters: 780, coords: [[-34.565, -58.474], [-34.5574, -58.4602]] },
            {
                mode: 'bus',
                lineName: 'Línea 60S',
                displayLineName: 'Línea 60',
                color: '#f59e0b',
                durationMin: 48,
                distanceMeters: 10500,
                directionId: 0,
                headsign: 'a Escobar',
                fromName: '2647 CABILDO AV.',
                toName: 'PARANA 3919',
                coords: [[-34.5574, -58.4602], [-34.5080, -58.5260]],
                approachCoords: [[-34.564, -58.452], [-34.560, -58.457], [-34.5574, -58.4602]],
                stops: [
                    { name: '2647 CABILDO AV.', lat: -34.5574, lon: -58.4602, role: 'board' },
                    { name: 'PARANA 3919', lat: -34.5080, lon: -58.5260, role: 'alight' }
                ],
                schedule: schedS,
                validBranches: [
                    { line: '60W', branch: 'W', destination: 'Est. Escobar', serviceType: 'Rápido', via: 'x Autopista', busMinutes: 31, stopsCount: 16, distanceMeters: 10500, boardStop: '2647 CABILDO AV.', alightStop: 'PARANA 3919', sameStop: true, schedule: schedW },
                    { line: '60S', branch: 'S', destination: 'Escobar', busMinutes: 48, stopsCount: 16, distanceMeters: 10500, boardStop: '2647 CABILDO AV.', alightStop: 'PARANA 3919', sameStop: true, schedule: schedS }
                ]
            },
            { mode: 'walk', durationMin: 7, distanceMeters: 540, coords: [[-34.5080, -58.5260], [-34.5078, -58.5273]] }
        ]
    };

    ctx.directionsState.isOpen = true;
    ctx.directionsState.origin = { lat: -34.565, lon: -58.474, label: 'Roosevelt 3088' };
    ctx.directionsState.destination = { lat: -34.5078, lon: -58.5273, label: 'Paraná 3745' };
    ctx.directionsState.routes = [multiRoute];
    ctx.directionsState.selectedRouteIndex = 0;
    let renderMarkersCalls = 0;
    ctx.renderMarkers = () => { renderMarkersCalls += 1; };

    // 1. Aislar 60W Rápido
    assert.equal(ctx.selectDirectionsBusBranch(0, '60W'), true);
    assert.ok(renderMarkersCalls >= 1, 'vuelve a renderizar marcadores al aislar ramal');
    const busLegAfter = multiRoute.legs[1];
    assert.equal(busLegAfter.selectedBranch, '60W');
    assert.equal(busLegAfter.lineName, 'Línea 60W');
    assert.equal(busLegAfter.durationMin, 31);
    assert.deepEqual(busLegAfter.schedule, schedW);

    // 2. Filtro de mapa y GPS deja pasar SOLO 60W (oculta 60S y el 60 sin letra)
    const activeTransit = ctx.getActiveRouteTransitIds(multiRoute, [multiRoute]);
    assert.deepEqual([...activeTransit.busLineBranches.get('60')], ['W']);
    assert.equal(activeTransit.exactBranchOnlyLines.has('60'), true);
    assert.equal(ctx.matchesDirectionsActiveBus(busVehicles[0], activeTransit), true, '60W debe mostrarse');
    assert.equal(ctx.matchesDirectionsActiveBus(busVehicles[1], activeTransit), false, '60S debe ocultarse');
    assert.equal(ctx.matchesDirectionsActiveBus(busVehicles[2], activeTransit), false, '60 sin ramal debe ocultarse al fijar 60W');

    const arrivalsOnlyW = ctx.getBusLegArrivals(busLegAfter, nowTs);
    assert.equal(arrivalsOnlyW.length, 1);
    assert.equal(arrivalsOnlyW[0].vehicleKey, 'vW');

    // 3. El HTML muestra el selector colapsable con 60W seleccionado y badge "Solo 60W"
    const html = mockElements.get('directions-results').innerHTML;
    assert.match(html, /Solo 60W/);
    assert.match(html, /data-action="directions-select-branch"/);

    // 4. Volver a "all" restaura ambos ramales (60W y 60S)
    assert.equal(ctx.selectDirectionsBusBranch(0, 'all'), true);
    assert.equal(multiRoute.legs[1].selectedBranch, undefined);
    assert.equal(multiRoute.legs[1].validBranches.length, 2);
});

test('favoritos de viaje guardan ramal específico (60W) y detectLiveBusBranchSchemaMismatch resguarda GPS cuando GCBA renumera letras', () => {
    const app = loadScripts(['js/shared/utils.js', 'js/features/favorites.js', 'js/features/directions.js'], {});
    const origin = { lat: -34.5646, lon: -58.4744, label: 'Roosevelt 3088' };
    const dest = { lat: -34.5078, lon: -58.5273, label: 'Paraná 3745' };
    const branchMeta = { line: '60W', lineBase: '60', destination: 'Est. Escobar', serviceType: 'Rápido', serviceTier: 'fast' };

    const target = app.getTripFavoriteTarget(origin, dest, 20, branchMeta);
    assert.ok(target);
    assert.match(target.id, /_60W$/);
    assert.match(target.label, /60W Rápido/);
    const sanitized = app.sanitizeFavorite(target);
    assert.equal(sanitized?.preferredBranch?.line, '60W');
    assert.equal(sanitized?.preferredBranch?.serviceType, 'Rápido');
    assert.match(app.getTripFavoriteInfo(sanitized), /Solo 60W/);

    // Si el feed en vivo tiene 60A..60H (sin 60W ni 60V), detecta renumeración de GCBA
    const renamedFleet = [
        { route_short_name: '60A' },
        { route_short_name: '60D' },
        { route_short_name: '60H' }
    ];
    assert.equal(app.detectLiveBusBranchSchemaMismatch(renamedFleet, '60', new Set(['W', 'V'])), true);
    // Si el feed en vivo sí reporta 60W, mantiene filtrado estricto
    assert.equal(app.detectLiveBusBranchSchemaMismatch([...renamedFleet, { route_short_name: '60W' }], '60', new Set(['W', 'V'])), false);
});

test('compartir viaje con ramal (60W): buildShareSearch/parseShareParams, link WhatsApp y apertura directa al abrir la URL', () => {
    let openedArgs = null;
    let openedWaUrl = '';
    const app = loadScripts(['js/shared/utils.js', 'js/app/url-state.js'], {
        URLSearchParams,
        location: {
            origin: 'https://papamasro.github.io',
            pathname: '/transporte/',
            search: '',
            hash: '',
            href: 'https://papamasro.github.io/transporte/'
        },
        open: (url) => { openedWaUrl = url; },
        directionsState: {
            isOpen: true,
            origin: { lat: -34.56131, lon: -58.46693, label: 'Roosevelt 3088' },
            destination: { lat: -34.50872, lon: -58.52181, label: 'Paraná 3745' },
            walkBlocks: 20,
            selectedRouteIndex: 0,
            routes: [{ durationMin: 56 }]
        },
        getActiveSelectedBusBranchMeta: () => ({
            line: '60W',
            lineBase: '60',
            destination: 'Est. Escobar',
            serviceType: 'Rápido',
            serviceTier: 'fast'
        }),
        openDirectionsPanel: async (opts) => { openedArgs = opts; }
    });

    // 1. Generar payload de compartir y WhatsApp
    const payload = app.buildDirectionsSharePayload();
    assert.ok(payload?.url);
    assert.match(payload.url, /de=-34\.56131,-58\.46693/);
    assert.match(payload.url, /a=-34\.50872,-58\.52181/);
    assert.match(payload.url, /cuadras=20/);
    assert.match(payload.url, /ramal=60W/);
    assert.match(payload.url, /tier=fast/);
    assert.match(payload.text, /Línea 60W \(Est\. Escobar · Rápido\)/);

    assert.equal(app.shareDirectionsTripWhatsApp(), true);
    assert.match(openedWaUrl, /^https:\/\/wa\.me\/\?text=/);
    assert.match(decodeURIComponent(openedWaUrl), /ramal=60W/);

    // 2. La otra persona abre el link -> parseShareParams + initUrlState abren exactamente ese viaje y ramal
    const query = payload.url.slice(payload.url.indexOf('?'));
    const parsed = app.parseShareParams(query);
    assert.equal(parsed.trip?.origin?.label, 'Roosevelt 3088');
    assert.equal(parsed.trip?.destination?.label, 'Paraná 3745');
    assert.equal(parsed.trip?.walkBlocks, 20);
    assert.equal(parsed.trip?.preferredBranch?.line, '60W');
    assert.equal(parsed.trip?.preferredBranch?.serviceTier, 'fast');

    // 1. Si caminás 6 min, ignora un colectivo a 1 cuadra (~1 min) y señala el alcanzable (~8 min) y el muy justo (~5 min)
    const nowTsCatch = Math.floor(Date.now() / 1000);
    const { app: catchApp } = createDirectionsApp({
        bus: [
            { id: 'v-too-close', route_short_name: '60H', direction: 0, latitude: -34.6010, longitude: -58.4000, speed: 4, timestamp: nowTsCatch }, // ~110m (~1 min) -> inalcanzable caminando 6 min
            { id: 'v-tight', route_short_name: '60H', direction: 0, latitude: -34.6100, longitude: -58.4000, speed: 3.7, timestamp: nowTsCatch }, // ~1110m (~5 min) -> muy justo (1 min de margen) -> sí señalar
            { id: 'v-catchable', route_short_name: '60H', direction: 0, latitude: -34.6180, longitude: -58.4000, speed: 3.7, timestamp: nowTsCatch } // ~2000m (~9 min) -> alcanzable -> sí señalar
        ]
    });
    const catchRoute = {
        id: 'bus-60h-catch',
        type: 'bus',
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6, coords: [[-34.598, -58.402], [-34.600, -58.400]] },
            {
                mode: 'bus',
                lineName: 'Línea 60H',
                directionId: 0,
                approachCoords: [[-34.625, -58.400], [-34.600, -58.400]],
                coords: [[-34.600, -58.400], [-34.550, -58.400]],
                stops: [
                    { name: 'Parada', lat: -34.600, lon: -58.400, role: 'board' },
                    { name: 'Destino', lat: -34.550, lon: -58.400, role: 'alight' }
                ]
            }
        ]
    };
    const catchTiming = catchApp.computeRouteDepartureTiming(catchRoute, nowTsCatch * 1000);
    const trackedKeys = catchTiming.trackedVehicles.map(v => v.vehicleKey);
    assert.ok(!trackedKeys.includes('v-too-close'), 'No debe señalar el colectivo que pasa en ~1 min cuando caminás 6 min');
    assert.ok(trackedKeys.includes('v-tight'), 'Debe señalar el colectivo muy justo (~5 min con 1 min de margen)');
    assert.ok(trackedKeys.includes('v-catchable'), 'Debe señalar el colectivo alcanzable (~9 min)');

    const receiver = loadScripts(['js/shared/utils.js', 'js/app/url-state.js'], {
        URLSearchParams,
        location: { origin: 'https://papamasro.github.io', pathname: '/transporte/', search: query, hash: '' },
        document: { getElementById: () => null },
        map: { on() {}, getMaxZoom: () => 19 },
        activeTypes: { bus: true, subte: false, train: false, bike: false },
        openDirectionsPanel: async (opts) => { openedArgs = opts; }
    });
    const initRes = receiver.initUrlState();
    assert.equal(initRes.hasContext, true);
    assert.equal(openedArgs?.origin?.label, 'Roosevelt 3088');
    assert.equal(openedArgs?.destination?.label, 'Paraná 3745');
    assert.equal(openedArgs?.walkBlocks, 20);
    assert.equal(openedArgs?.preferredBranch?.line, '60W');
    assert.equal(openedArgs?.autoLocate, false);
});

test('APP_CONFIG.DIRECTIONS permite ajustar margen de colectivos alcanzables y zoom de Dónde subo', () => {
    const nowTs = Math.floor(Date.now() / 1000);
    const fitCalls = [];
    const { app } = createDirectionsApp({
        bus: [
            { id: 'v-tight-5m', route_short_name: '60H', direction: 0, latitude: -34.6100, longitude: -58.4000, speed: 3.7, timestamp: nowTs }, // ~5 min (con tolerance=0 y walk=6 min se descarta)
            { id: 'v-ok-9m', route_short_name: '60H', direction: 0, latitude: -34.6180, longitude: -58.4000, speed: 3.7, timestamp: nowTs } // ~9 min -> sí se señala
        ]
    }, {
        layers: { directionsRoute: { clearLayers() {} } },
        APP_CONFIG: {
            DIRECTIONS: {
                busHurryToleranceMin: 0,
                boardingMaxZoom: 14
            }
        },
        map: {
            fitBounds(bounds, opts) {
                fitCalls.push({ points: bounds.points, maxZoom: opts?.maxZoom });
            },
            on() {},
            getSize: () => ({ x: 1200, y: 800 })
        },
        L: {
            polyline: () => ({ addTo() { return this; } }),
            circleMarker: () => ({ addTo() { return this; }, bindTooltip() { return this; } }),
            marker: () => ({ addTo() { return this; }, bindTooltip() { return this; }, on() { return this; } }),
            divIcon: opts => opts,
            latLngBounds: pts => ({ points: pts })
        }
    });
    const route = {
        id: 'bus-60h-cfg',
        type: 'bus',
        title: 'Línea 60H',
        durationMin: 35,
        distanceMeters: 6000,
        summaryPills: [{ icon: '🚌', text: '60H', color: '#7c3aed' }],
        steps: [{ icon: '🚶', text: 'Caminar' }, { icon: '🚌', text: 'Tomar 60H' }],
        legs: [
            { mode: 'walk', distanceMeters: 480, durationMin: 6, coords: [[-34.598, -58.402], [-34.600, -58.400]] },
            {
                mode: 'bus',
                lineName: 'Línea 60H',
                directionId: 0,
                approachCoords: [[-34.625, -58.400], [-34.600, -58.400]],
                coords: [[-34.600, -58.400], [-34.550, -58.400]],
                stops: [
                    { name: 'Parada', lat: -34.600, lon: -58.400, role: 'board' },
                    { name: 'Destino', lat: -34.550, lon: -58.400, role: 'alight' }
                ]
            }
        ]
    };

    // Con busHurryToleranceMin = 0, el bondi de ~5 min NO se señala caminando 6 min
    const timing = app.computeRouteDepartureTiming(route, nowTs * 1000);
    const keys = timing.trackedVehicles.map(v => v.vehicleKey);
    assert.ok(!keys.includes('v-tight-5m'), 'Con busHurryToleranceMin=0 no debe señalar un bondi de 5 min si caminás 6 min');
    assert.ok(keys.includes('v-ok-9m'), 'Debe señalar el bondi alcanzable de 9 min');

    // Con boardingMaxZoom = 14, la cámara de Dónde subo usa maxZoom 14
    app.directionsState.isOpen = true;
    app.directionsState.origin = { lat: -34.598, lon: -58.402, label: 'Origen' };
    app.directionsState.destination = { lat: -34.550, lon: -58.400, label: 'Destino' };
    app.directionsState.routes = [route];
    app.selectDirectionsRoute(0);
    assert.equal(fitCalls[0]?.maxZoom, 14);
});

test('mergeSameLineBusRoutes fusiona Común y Expreso de la misma línea (ej. 194 y 57) en una sola tarjeta con todos los ramales', () => {
    const { app } = createDirectionsApp();
    const common194 = {
        id: 'bus-194-common',
        type: 'bus',
        serviceTier: 'common',
        title: 'Línea 194 · Zárate',
        durationMin: 33,
        distanceMeters: 10900,
        legs: [
            { mode: 'walk', distanceMeters: 850, durationMin: 11 },
            {
                mode: 'bus',
                lineName: 'Línea 194',
                durationMin: 16,
                validBranches: [
                    { line: '194A', destination: 'Zárate', busMinutes: 16, durationMin: 33 }
                ]
            },
            { mode: 'walk', distanceMeters: 420, durationMin: 6 }
        ]
    };
    const fast194 = {
        id: 'bus-194-fast',
        type: 'bus',
        serviceTier: 'fast',
        title: 'Línea 194 · Est. Escobar',
        durationMin: 41,
        distanceMeters: 10900,
        legs: [
            { mode: 'walk', distanceMeters: 850, durationMin: 11 },
            {
                mode: 'bus',
                lineName: 'Línea 194',
                durationMin: 15,
                validBranches: [
                    { line: '194E', destination: 'Est. Escobar', serviceType: 'Expreso', busMinutes: 15, durationMin: 41 }
                ]
            },
            { mode: 'walk', distanceMeters: 420, durationMin: 5 }
        ]
    };

    assert.equal(app.getRouteBusLinesKey(common194), app.getRouteBusLinesKey(fast194), 'Misma línea base debe tener la misma clave aunque difiera serviceTier');
    const merged = app.mergeSameLineBusRoutes(common194, fast194);
    const busLeg = merged.legs.find(l => l.mode === 'bus');
    assert.equal(merged.durationMin, 33);
    assert.deepEqual([...busLeg.validBranches.map(b => b.line)], ['194A', '194E']);
    assert.equal(busLeg.hasCommonService, true);
    assert.deepEqual([...busLeg.serviceTypes], ['Expreso']);
});

test('syncRouteDurationWithTiming acota esperas nocturnas extremas, no suma espera fantasma en scheduled-later y evita repetir Programado', () => {
    const { app } = createDirectionsApp();
    const route = {
        id: 'bus-168a-night',
        type: 'bus',
        durationMin: 69,
        legs: [
            { mode: 'walk', durationMin: 4, distanceMeters: 320 },
            { mode: 'bus', lineName: 'Línea 168A', durationMin: 59, distanceMeters: 13850 }
        ]
    };

    // 1) Espera nocturna extrema (targetEta = 165 min): se acota a máx 20 min, nunca 224 min (3h 44m)
    const nightTiming = {
        kind: 'transit',
        mode: 'bus',
        source: 'scheduled',
        status: 'leave-now-next',
        walkToStopMin: 4,
        catchableArrivalMin: 165,
        nextArrivalMin: 10,
        scheduledClockText: '23:16',
        headline: 'Programado 23:16 (~10 min)'
    };
    app.syncRouteDurationWithTiming(route, nightTiming, Date.now());
    assert.equal(route.durationMin, 83, 'Debe acotar la espera a 20 min (4 + 59 + 20 = 83), no sumar 161 min');

    // 2) scheduled-later (recién mañana): no suma espera fantasma de 10 min
    const tomorrowTiming = {
        kind: 'transit',
        mode: 'bus',
        source: 'scheduled',
        status: 'scheduled-later',
        walkToStopMin: 4,
        headwayMin: 20,
        nextArrivalMin: 400,
        scheduledClockText: 'mañana 06:49',
        headline: 'Próximo programado mañana 06:49'
    };
    app.syncRouteDurationWithTiming(route, tomorrowTiming, Date.now());
    assert.equal(route.durationMin, 63, 'scheduled-later debe mostrar el tiempo neto de viaje (4 + 59 = 63)');

    // 3) Compacto y expandido programado no repiten "Programado" ni "Próx. 23:16"
    const compactHtml = app.buildRouteTimingHtml({ ...nightTiming, status: 'missed' }, { compact: true });
    const visibleText = compactHtml.replace(/<[^>]+>/g, ' ');
    assert.equal((visibleText.match(/23:16/g) || []).length, 1, 'No debe repetir la hora 23:16 dos veces');
    assert.equal((visibleText.match(/Programado/gi) || []).length, 1, 'No debe repetir la palabra Programado dos veces');

    const tomorrowExpandedHtml = app.buildRouteTimingHtml(tomorrowTiming, { compact: false });
    const tomorrowVisible = tomorrowExpandedHtml.replace(/<[^>]+>/g, ' ');
    assert.equal((tomorrowVisible.match(/Programado/gi) || []).length, 1, 'En tarjeta expandida no debe repetir Programado dos veces');

    // 4) selectTopDirectionsRoutes oculta combinaciones lentísimas de relleno (> 1.6x de la mejor opción)
    const fastCombo = { id: 'c1', type: 'bus', durationMin: 184, legs: [{ mode: 'bus', durationMin: 60 }, { mode: 'bus', durationMin: 120 }] };
    const okCombo = { id: 'c2', type: 'bus', durationMin: 210, legs: [{ mode: 'bus', durationMin: 90 }, { mode: 'bus', durationMin: 115 }] };
    const absurdCombo = { id: 'c3', type: 'bus', durationMin: 319, legs: [{ mode: 'bus', durationMin: 160 }, { mode: 'bus', durationMin: 155 }] };
    const picked = app.selectTopDirectionsRoutes([fastCombo, okCombo, absurdCombo], 8);
    assert.deepEqual([...picked.map(r => r.id)], ['c1', 'c2'], 'Debe ocultar la combinación de 5h 19m cuando hay una de 3h 4m');
});

test('findBikeLanePath no muta la red entre búsquedas consecutivas y enrichBikeRouteWithStreetOrLane prioriza bicisenda si el desvío <= 35%', async () => {
    const fakeGeo = {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [-58.410, -34.600],
                        [-58.420, -34.600],
                        [-58.430, -34.600],
                        [-58.440, -34.600]
                    ]
                }
            },
            {
                type: 'Feature',
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [-58.440, -34.600],
                        [-58.440, -34.590],
                        [-58.440, -34.580]
                    ]
                }
            }
        ]
    };
    const { app } = createDirectionsApp({}, {
        fetch: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                code: 'Ok',
                routes: [{
                    distance: 3000,
                    geometry: {
                        coordinates: [[-58.410, -34.600], [-58.425, -34.590], [-58.440, -34.580]]
                    }
                }]
            })
        })
    });

    const net = app.getBikeRouteNetwork(fakeGeo);
    const edgeCountsBefore = net.adjacency.map(a => a.length);
    const p1 = app.findBikeLanePath(net, { lat: -34.600, lon: -58.410 }, { lat: -34.580, lon: -58.440 });
    const p2 = app.findBikeLanePath(net, { lat: -34.590, lon: -58.440 }, { lat: -34.600, lon: -58.420 });
    assert.ok(p1 && p1.coords.length >= 4);
    assert.ok(p2 && p2.coords.length >= 3);
    assert.deepEqual(net.adjacency.map(a => a.length), edgeCountsBefore, 'findBikeLanePath no debe mutar network.adjacency');

    // Desvío de 15% (3450 m bicisenda vs 3000 m calle) -> conserva bicisenda
    const routeNear = {
        type: 'bike',
        durationMin: 20,
        distanceMeters: 3450,
        summaryPills: [{ icon: '🚲', text: 'Ecobici (3.5 km)' }],
        steps: [{ icon: '🚲', text: 'Pedalear por ciclovías' }],
        legs: [{
            mode: 'bike',
            distanceMeters: 3450,
            durationMin: 15,
            toName: 'Destino',
            coords: [[-34.600, -58.410], [-34.600, -58.440], [-34.580, -58.440]],
            stops: [{ lat: -34.600, lon: -58.410 }, { lat: -34.580, lon: -58.440 }]
        }]
    };
    await app.enrichBikeRouteWithStreetOrLane(routeNear);
    assert.equal(routeNear.legs[0].usesBikeLane, true, 'Con desvío <= 35% debe conservar bicisenda');

    // Desvío de 80% (5400 m bicisenda vs 3000 m calle) -> pasa a ruta directa por calles
    const routeFar = {
        type: 'bike',
        durationMin: 28,
        distanceMeters: 5400,
        summaryPills: [{ icon: '🚲', text: 'Ecobici (5.4 km)' }],
        steps: [{ icon: '🚲', text: 'Pedalear por ciclovías' }],
        legs: [{
            mode: 'bike',
            distanceMeters: 5400,
            durationMin: 23,
            toName: 'Destino',
            coords: [[-34.600, -58.410], [-34.580, -58.440]],
            stops: [{ lat: -34.600, lon: -58.410 }, { lat: -34.580, lon: -58.440 }]
        }]
    };
    await app.enrichBikeRouteWithStreetOrLane(routeFar);
    assert.equal(routeFar.legs[0].usesBikeLane, false, 'Con desvío > 35% debe usar ruta directa por calles');
    assert.equal(routeFar.legs[0].distanceMeters, 3000);
});

test('searchPhotonLocations usa bbox AMBA, prioriza nombre del lugar (Centro Cultural Recoleta) y cae a Nominatim si Photon no encuentra', async () => {
    const requestedUrls = [];
    const { app } = createDirectionsApp({}, {
        fetch: async (url) => {
            requestedUrls.push(String(url));
            if (String(url).includes('photon.komoot.io') && String(url).includes('centro%20cultural')) {
                return {
                    ok: true,
                    json: async () => ({
                        features: [{
                            geometry: { coordinates: [-58.3924, -34.5865] },
                            properties: { name: 'Centro Cultural Recoleta', street: 'Junín', housenumber: '1930', city: 'Buenos Aires' }
                        }]
                    })
                };
            }
            if (String(url).includes('photon.komoot.io')) {
                return { ok: true, json: async () => ({ features: [] }) };
            }
            if (String(url).includes('nominatim.openstreetmap.org')) {
                return {
                    ok: true,
                    json: async () => ([{
                        name: 'Palacio Libertad - Domingo F. Sarmiento',
                        lat: '-34.6035',
                        lon: '-58.3694',
                        address: { road: 'Sarmiento', house_number: '151', suburb: 'San Nicolás' }
                    }])
                };
            }
            return { ok: false, json: async () => ({}) };
        }
    });

    const res1 = await app.searchPhotonLocations('centro cultural recoleta', undefined, '');
    assert.equal(res1.matches.length, 1);
    assert.equal(res1.matches[0].title, 'Centro Cultural Recoleta', 'Debe mostrar el nombre del lugar como título principal');
    assert.match(res1.matches[0].subtitle, /Junín 1930/);
    assert.ok(requestedUrls[0].includes('bbox=-59.0,-35.1,-57.8,-34.2'), 'Debe enviar bbox de AMBA a Photon');

    const res2 = await app.searchPhotonLocations('palacio libertad', undefined, '');
    assert.equal(res2.matches.length, 1);
    assert.equal(res2.matches[0].title, 'Palacio Libertad - Domingo F. Sarmiento');
    assert.ok(requestedUrls.some(u => u.includes('nominatim.openstreetmap.org')), 'Debe usar Nominatim de respaldo si Photon no devuelve resultados');
});




