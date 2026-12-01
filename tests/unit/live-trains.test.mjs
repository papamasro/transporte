import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function loadTrainMarkers() {
    return loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers.js'
    ], {
        APP_CONFIG: {},
        cache: { trainArrivalsByStation: {} }
    });
}

const STATIONS = [
    { id: 'S0', name: 'Retiro', lat: -34.590, lon: -58.375 },
    { id: 'S1', name: 'Lisandro de la Torre', lat: -34.570, lon: -58.425 },
    { id: 'S2', name: 'Belgrano C', lat: -34.558, lon: -58.450 },
    { id: 'S3', name: 'Tigre', lat: -34.424, lon: -58.581 }
];

const LINE = { short: 'Mitre', name: 'Línea Mitre', color: '#0ea5e9' };

test('deduplica por número de formación y descarta trenes a más de 6 min', () => {
    const app = loadTrainMarkers();
    const nowTs = 1_793_750_000;
    const arrivalsByStation = {
        S1: {
            data: {
                arrivals: [
                    // Formación 3010 llegando en 2 min a S1 y 5 min a S2 -> debe dibujarse UNA sola vez (antes de S1)
                    { numero: '3010', destino: 'Tigre', ramal: 'Tigre', plataforma: '1', estimatedArrivalTs: nowTs + 120 },
                    // Formación 3099 a 13 min -> no debe dibujarse en la vía
                    { numero: '3099', destino: 'Tigre', ramal: 'Tigre', plataforma: '1', estimatedArrivalTs: nowTs + 780 }
                ]
            }
        },
        S2: {
            data: {
                arrivals: [
                    { numero: '3010', destino: 'Tigre', ramal: 'Tigre', plataforma: '1', estimatedArrivalTs: nowTs + 300 }
                ]
            }
        }
    };

    const trains = app.computeLiveTrainsForLine('mitre', LINE, STATIONS, arrivalsByStation, nowTs);
    assert.equal(trains.length, 1);
    assert.equal(trains[0].info.numero, '3010');
    assert.equal(trains[0].info.stationName, 'Lisandro de la Torre');
    assert.equal(trains[0].info.shortDest, 'Tigre');
    assert.equal(trains[0].info.shortEta, '2m');
    // Viene de S0 (-34.590) hacia S1 (-34.570): queda entre S0 y S1.
    assert.ok(trains[0].lat < STATIONS[1].lat && trains[0].lat > STATIONS[0].lat);
    assert.ok(Number.isFinite(trains[0].info.bearing));
});

test('ubica el tren del lado correcto cuando circula en sentido inverso (hacia cabecera inicial)', () => {
    const app = loadTrainMarkers();
    const nowTs = 1_793_750_000;
    const arrivalsByStation = {
        S1: {
            data: {
                arrivals: [
                    { numero: '4020', destino: 'Retiro', ramal: 'Tigre', plataforma: '2', estimatedArrivalTs: nowTs + 150 }
                ]
            }
        },
        S0: {
            data: {
                arrivals: [
                    { numero: '4020', destino: 'Retiro', ramal: 'Tigre', plataforma: '2', estimatedArrivalTs: nowTs + 360 }
                ]
            }
        }
    };

    const trains = app.computeLiveTrainsForLine('mitre', LINE, STATIONS, arrivalsByStation, nowTs);
    assert.equal(trains.length, 1);
    // Va hacia Retiro (S0): viene desde Belgrano C (S2, -34.558) hacia S1 (-34.570).
    assert.ok(trains[0].lat > STATIONS[1].lat && trains[0].lat < STATIONS[2].lat);
    assert.equal(trains[0].info.shortDest, 'Retiro');
});

test('abrevia destinos largos de tren para el chip del mapa', () => {
    const app = loadTrainMarkers();
    assert.equal(app.formatShortTrainDestination('Plaza Constitución'), 'Constitución');
    assert.equal(app.formatShortTrainDestination('José León Suárez'), 'J. L. Suárez');
    assert.equal(app.formatShortTrainDestination('Sin destino'), '');
});
