import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function loadSubte(nowMs) {
    class MockDate extends Date {
        constructor(...args) {
            super(...(args.length === 0 ? [nowMs] : args));
        }
        static now() {
            return nowMs;
        }
    }
    return loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/subte.js',
        'js/features/markers-ui.js'
    ], {
        APP_CONFIG: {},
        Date: MockDate,
        lineColors: {},
        cache: {
            subteForecast: [],
            subteForecastByBaseStop: {},
            subteForecastByName: {},
            subteTimestamp: null
        }
    });
}

test('buildSubteForecastIndex suma delay cuando GCBA manda arrival.time === headerTs', () => {
    // 2026-11-30 20:55:49 AR (UTC-3) = 23:55:49Z
    const headerTs = Math.floor(Date.parse('2026-11-30T23:55:49Z') / 1000);
    const app = loadSubte(headerTs * 1000);
    app.buildSubteForecastIndex({
        Header: { timestamp: headerTs },
        Entity: [{
            ID: 'LineaA_A11',
            Linea: {
                Trip_Id: 'A11',
                Route_Id: 'LineaA',
                Direction_ID: 1,
                Estaciones: [
                    { stop_id: '1059N', stop_name: 'San Pedrito', arrival: { time: headerTs, delay: 120 }, departure: { time: headerTs + 144, delay: 144 } },
                    { stop_id: '1076N', stop_name: 'Plaza de Mayo', arrival: { time: headerTs + 300, delay: 300 }, departure: { time: headerTs + 324, delay: 324 } }
                ]
            }
        }]
    });

    const rows = app.getSubteStationForecast({ id: '1059', name: 'San Pedrito', routeId: 'LineaA' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].arrivalTime, headerTs + 120);
});

test('buildSubteTooltip muestra ETA real y hora redondeada (sin badge engañoso +1 min)', () => {
    // Hora actual: 20:56:10 AR; headerTs: 20:55:49 AR; tren llega a 20:56:49 (39 s -> En 1 min, Llega 20:57)
    const headerTs = Math.floor(Date.parse('2026-11-30T23:55:49Z') / 1000);
    const nowTs = Math.floor(Date.parse('2026-11-30T23:56:10Z') / 1000);
    const app = loadSubte(nowTs * 1000);
    app.cache.subteTimestamp = headerTs;
    app.buildSubteForecastIndex({
        Header: { timestamp: headerTs },
        Entity: [{
            ID: 'LineaB_B01',
            Linea: {
                Trip_Id: 'B01',
                Route_Id: 'LineaB',
                Direction_ID: 0,
                Estaciones: [
                    { stop_id: '1079S', stop_name: 'Carlos Pellegrini', arrival: { time: headerTs + 60, delay: 60 }, departure: { time: headerTs + 84, delay: 84 } },
                    { stop_id: '1077S', stop_name: 'Leandro N. Alem', arrival: { time: headerTs + 180, delay: 180 }, departure: { time: headerTs + 204, delay: 204 } }
                ]
            }
        }]
    });

    const html = app.buildSubteTooltip({ id: '1079', name: 'Carlos Pellegrini', lineShort: 'B', routeId: 'LineaB' }, '#eb0909');
    assert.match(html, /En 1 min/);
    assert.match(html, /Llega 20:57/);
    assert.doesNotMatch(html, /\+1 min/);
    assert.doesNotMatch(html, /Llega 20:56/);
});

test('buildSubteTooltip avisa si GCBA dejó de actualizar el feed hace más de 5 min', () => {
    const headerTs = Math.floor(Date.parse('2026-11-30T23:55:49Z') / 1000);
    const nowTs = headerTs + 3600;
    const app = loadSubte(nowTs * 1000);
    app.cache.subteTimestamp = headerTs;

    const html = app.buildSubteTooltip({ id: '1079', name: 'Carlos Pellegrini', lineShort: 'B', routeId: 'LineaB' }, '#eb0909');
    assert.match(html, /GCBA no actualiza los arribos desde las 20:55/);
});
