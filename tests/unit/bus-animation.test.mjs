import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function loadAnimation(config = {}) {
    let now = 1000;
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], {
        APP_CONFIG: { BUS_ANIMATION: { minSegmentMs: 8000, maxSegmentMs: 45000, ...config }, POLLING: { busIntervalMs: 30000 } },
        performance: { now: () => now },
        matchMedia: () => ({ matches: false })
    });
    return { app, advance: ms => { now += ms; } };
}

const bus = (id, lat, lon, extra = {}) => ({ id, route_id: '1', route_short_name: '60', tip_id: `${id}-1`, latitude: lat, longitude: lon, ...extra });

test('el primer snapshot KV usa current.ts - prev.ts como duración del tramo', () => {
    const { app } = loadAnimation();
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)], [bus('1', -34.601, -58.4)], { currentTs: 100_000, prevTs: 70_000 });
    assert.equal(app.busAnimGetStats().segmentMs, 30_000);
});

test('la duración sigue al intervalo medido (EMA) dentro de [min, max]', () => {
    const { app, advance } = loadAnimation();
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    assert.equal(app.busAnimGetStats().segmentMs, null);

    // Primer intervalo medido: inicializa segmentMs (30 s)
    advance(30_000);
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    assert.equal(app.busAnimGetStats().segmentMs, 30_000);

    // Variación moderada (< 1.5x): peso estándar 0.4 (30000 * 0.6 + 35000 * 0.4 = 32000)
    advance(35_000);
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    assert.equal(app.busAnimGetStats().segmentMs, 32_000);

    // Intervalo significativamente más largo (>= 1.5x): adaptación rápida con peso 0.7
    // para evitar que la animación termine mucho antes de que llegue el siguiente snapshot.
    // 60 s se acota a maxSegmentMs = 45 s: 32000 * 0.3 + 45000 * 0.7 = 9600 + 31500 = 41100.
    advance(60_000);
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    assert.equal(app.busAnimGetStats().segmentMs, 41_100);

    advance(500);
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    assert.equal(app.busAnimGetStats().segmentMs, 41_100, 'intervalos < 1 s (refresh manual doble) no cuentan');
});

test('rumbo derivado del movimiento (cuantizado a 5°) solo si el dato no trae bearing', () => {
    const { app, advance } = loadAnimation();
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4), bus('2', -34.6, -58.4), bus('3', -34.6, -58.4, { bearing: 270 })]);
    advance(30_000);
    const next = [
        bus('1', -34.599, -58.4), // ~111 m al norte
        bus('2', -34.6, -58.39995), // ~4.6 m: no alcanza para derivar rumbo
        bus('3', -34.599, -58.4, { bearing: 270 })
    ];
    app.busAnimIngestSnapshot(next);
    assert.equal(next[0]._derivedBearing, 0);
    assert.equal(next[1]._derivedBearing, undefined);
    assert.equal(next[2]._derivedBearing, undefined);

    advance(30_000);
    const east = [bus('1', -34.599, -58.398)];
    app.busAnimIngestSnapshot(east);
    assert.ok(Math.abs(east[0]._derivedBearing - 90) <= 5, String(east[0]._derivedBearing));
    assert.equal(east[0]._derivedBearing % 5, 0);
});

test('saltos mayores a maxAnimatedJumpMeters no generan rumbo', () => {
    const { app, advance } = loadAnimation({ maxAnimatedJumpMeters: 2500 });
    app.busAnimIngestSnapshot([bus('1', -34.6, -58.4)]);
    advance(30_000);
    const jumped = [bus('1', -34.5, -58.4)];
    app.busAnimIngestSnapshot(jumped);
    assert.equal(jumped[0]._derivedBearing, undefined);
});

test('con busAnimation apagado no hace nada', () => {
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], { APP_FEATURE_FLAGS: { busAnimation: false }, APP_CONFIG: {}, performance: { now: () => 1 }, matchMedia: () => ({ matches: false }) });
    const vehicles = [bus('1', -34.6, -58.4)];
    app.busAnimIngestSnapshot(vehicles, [bus('1', -34.61, -58.4)], { currentTs: 2, prevTs: 1 });
    assert.equal(app.busAnimGetStats().segmentMs, null);
    assert.equal(vehicles[0]._derivedBearing, undefined);
});

test('usa el delta real de timestamp del coche (45 s) e ignora snapshots duplicados', () => {
    let now = 1000;
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], {
        APP_CONFIG: { BUS_ANIMATION: { minSegmentMs: 8000, maxSegmentMs: 70_000 }, POLLING: { busIntervalMs: 30_000 } },
        performance: { now: () => now },
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        document: { hidden: false, getElementById: () => null, addEventListener() {} },
        map: {
            on() {},
            containerPointToLayerPoint: () => ({ x: 0, y: 0 }),
            getSize: () => ({ x: 1000, y: 1000 }),
            latLngToLayerPoint: ([lat, lon]) => ({ x: (lon + 58.4) * 10_000 + 500, y: (lat + 34.6) * 10_000 + 500 })
        }
    });

    app.busAnimIngestSnapshot([bus('1', -34.602, -58.4, { timestamp: 1_793_750_000 })]);

    // Fetch a los 30 s pero GCBA devuelve exactamente el mismo timestamp/posición: no altera el reloj.
    now += 30_000;
    app.busAnimIngestSnapshot([bus('1', -34.602, -58.4, { timestamp: 1_793_750_000 })]);
    assert.equal(app.busAnimGetStats().segmentMs, null);

    // A los 60 s llega el reporte de GCBA de +45 s: un marker nuevo arranca en la posición previa con duración de 45 s.
    now += 30_000;
    app.busAnimIngestSnapshot([bus('1', -34.600, -58.4, { timestamp: 1_793_750_045 })]);

    let latLng = { lat: -34.600, lng: -58.4 };
    const marker = {
        getLatLng: () => latLng,
        setLatLng: ([lat, lng]) => { latLng = { lat, lng }; },
        isPopupOpen: () => false
    };
    app.busAnimPlaceNewMarker(marker, 'id:1', -34.600, -58.4);
    assert.equal(latLng.lat, -34.602);
    assert.equal(marker._busAnim?.duration, 45_000);
});

test('estira deltas cortos de timestamp al intervalo de polling (30 s) para evitar frenazos entre polls', () => {
    let now = 1000;
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], {
        APP_CONFIG: { BUS_ANIMATION: { minSegmentMs: 8000, maxSegmentMs: 70_000 }, POLLING: { busIntervalMs: 30_000 } },
        performance: { now: () => now },
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        document: { hidden: false, getElementById: () => null, addEventListener() {} },
        map: {
            on() {},
            containerPointToLayerPoint: () => ({ x: 0, y: 0 }),
            getSize: () => ({ x: 1000, y: 1000 }),
            latLngToLayerPoint: ([lat, lon]) => ({ x: (lon + 58.4) * 10_000 + 500, y: (lat + 34.6) * 10_000 + 500 })
        }
    });

    app.busAnimIngestSnapshot([bus('1', -34.602, -58.4, { timestamp: 1_793_750_000 })]);
    now += 30_000;
    // Reporte con delta corto de 10 s: debe estirarse al polling de 30 s
    app.busAnimIngestSnapshot([bus('1', -34.600, -58.4, { timestamp: 1_793_750_010 })]);

    let latLng = { lat: -34.602, lng: -58.4 };
    const marker = {
        getLatLng: () => latLng,
        setLatLng: ([lat, lng]) => { latLng = { lat, lng }; },
        isPopupOpen: () => false
    };
    app.busAnimPlaceNewMarker(marker, 'id:1', -34.600, -58.4);
    assert.equal(marker._busAnim?.duration, 30_000);
});

test('al entrar un colectivo en pantalla a mitad de ciclo (> 10 s), arranca interpolado y sigue en movimiento', () => {
    let now = 1000;
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], {
        APP_CONFIG: { BUS_ANIMATION: { minSegmentMs: 8000, maxSegmentMs: 70_000 }, POLLING: { busIntervalMs: 30_000 } },
        performance: { now: () => now },
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        document: { hidden: false, getElementById: () => null, addEventListener() {} },
        map: {
            on() {},
            containerPointToLayerPoint: () => ({ x: 0, y: 0 }),
            getSize: () => ({ x: 1000, y: 1000 }),
            latLngToLayerPoint: ([lat, lon]) => ({ x: (lon + 58.4) * 10_000 + 500, y: (lat + 34.6) * 10_000 + 500 })
        }
    });

    app.busAnimIngestSnapshot([bus('1', -34.602, -58.4, { timestamp: 1_793_750_000 })]);
    now += 30_000;
    app.busAnimIngestSnapshot([bus('1', -34.600, -58.4, { timestamp: 1_793_750_030 })]);

    // El usuario mueve el mapa 15 s después del snapshot (mitad del ciclo de 30 s)
    now += 15_000;
    let latLng = { lat: -34.600, lng: -58.4 };
    const marker = {
        getLatLng: () => latLng,
        setLatLng: ([lat, lng]) => { latLng = { lat, lng }; },
        isPopupOpen: () => false
    };
    app.busAnimPlaceNewMarker(marker, 'id:1', -34.600, -58.4);
    assert.ok(Math.abs(latLng.lat - (-34.601)) < 1e-6, `Esperaba punto medio -34.601, obtuvo ${latLng.lat}`);
    assert.equal(marker._busAnim?.duration, 15_000);
});

test('no anima marcha atrás si el dead reckoning se pasó de un semáforo y el dato real queda atrás', () => {
    let now = 1000;
    const app = loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-bus-overlay.js',
        'js/features/bus-animation.js'
    ], {
        APP_CONFIG: { BUS_ANIMATION: { minSegmentMs: 8000, maxSegmentMs: 70_000, deadReckoningMs: 18_000, deadReckoningMaxMeters: 60 }, POLLING: { busIntervalMs: 30_000 } },
        performance: { now: () => now },
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        document: { hidden: false, getElementById: () => null, addEventListener() {} },
        map: {
            on() {},
            containerPointToLayerPoint: () => ({ x: 0, y: 0 }),
            getSize: () => ({ x: 1000, y: 1000 }),
            latLngToLayerPoint: ([lat, lon]) => ({ x: (lon + 58.4) * 10_000 + 500, y: (lat + 34.6) * 10_000 + 500 })
        }
    });

    // El bondi venía hacia el norte (-34.602 -> -34.600)
    let latLng = { lat: -34.602, lng: -58.4 };
    const marker = {
        getLatLng: () => latLng,
        setLatLng: ([lat, lng]) => { latLng = { lat, lng }; },
        isPopupOpen: () => false
    };
    app.busAnimMoveMarker(marker, -34.600, -58.4, 'id:1');
    assert.ok(marker._busAnim && marker._busAnim.drMs > 0);

    // Pasa el tramo + 10 s de dead reckoning: el marcador proyectado quedó 35 m al norte (-34.59968)
    now += 40_000;
    latLng = { lat: -34.59968, lng: -58.4 };

    // Llega el nuevo reporte: el bondi avanzó solo 5 m en el semáforo (-34.59995), detrás del punto proyectado
    app.busAnimMoveMarker(marker, -34.59995, -58.4, 'id:1');
    assert.equal(marker._busAnim.done, true, 'Debe detenerse suavemente sin iniciar un tramo hacia atrás');
    assert.equal(latLng.lat, -34.59968, 'No debe saltar ni animar en reversa');
});
