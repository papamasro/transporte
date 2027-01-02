import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    computeLiveTrainsForLine,
    formatShortTrainDestination,
    computeTrainSegmentProgress,
    dedupeLiveTrainsAcrossLines,
    isTrainBackwardsGlitch
} from '../../js/features/markers/train-live.js';

const STATIONS = [
    { id: 'S0', name: 'Retiro', lat: -34.590, lon: -58.375 },
    { id: 'S1', name: 'Lisandro de la Torre', lat: -34.570, lon: -58.425 },
    { id: 'S2', name: 'Belgrano C', lat: -34.558, lon: -58.450 },
    { id: 'S3', name: 'Tigre', lat: -34.424, lon: -58.581 }
];

const LINE = { short: 'Mitre', name: 'Línea Mitre', color: '#0ea5e9' };

test('deduplica por número de formación y descarta trenes a más de 6 min', () => {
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

    const trains = computeLiveTrainsForLine('mitre', LINE, STATIONS, arrivalsByStation, nowTs);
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

    const trains = computeLiveTrainsForLine('mitre', LINE, STATIONS, arrivalsByStation, nowTs);
    assert.equal(trains.length, 1);
    // Va hacia Retiro (S0): viene desde Belgrano C (S2, -34.558) hacia S1 (-34.570).
    assert.ok(trains[0].lat > STATIONS[1].lat && trains[0].lat < STATIONS[2].lat);
    assert.equal(trains[0].info.shortDest, 'Retiro');
});

test('abrevia destinos largos de tren para el chip del mapa', () => {
    assert.equal(formatShortTrainDestination('Plaza Constitución'), 'Constitución');
    assert.equal(formatShortTrainDestination('José León Suárez'), 'J. L. Suárez');
    assert.equal(formatShortTrainDestination('Sin destino'), '');
});

test('computeTrainSegmentProgress avanza de forma continua incluso cuando eta > segmentSec y llega suave a 1', () => {
    const p360 = computeTrainSegmentProgress(360, 240);
    const p300 = computeTrainSegmentProgress(300, 240);
    const p240 = computeTrainSegmentProgress(240, 240);
    const p120 = computeTrainSegmentProgress(120, 240);
    const p15 = computeTrainSegmentProgress(15, 240);
    const p0 = computeTrainSegmentProgress(0, 240);

    assert.ok(p360 > 0 && p360 < p300, `Esperaba avance continuo (${p360} < ${p300})`);
    assert.ok(p300 < p240 && p240 < p120 && p120 < p15 && p15 < p0);
    assert.equal(p0, 1);
});

test('dedupeLiveTrainsAcrossLines evita duplicar una misma formación en ramales compartidos', () => {
    const dupes = [
        { key: 'num:3010', eta: 180, info: { numero: '3010', lineLabel: 'Mitre Suárez' } },
        { key: 'num:3010', eta: 110, info: { numero: '3010', lineLabel: 'Mitre Tigre' } },
        { key: 'roca::dest:ezeiza::1', eta: 90, info: { numero: '', lineLabel: 'Roca' } }
    ];
    const deduped = dedupeLiveTrainsAcrossLines(dupes);
    assert.equal(deduped.length, 2);
    const f3010 = deduped.find(t => t.info.numero === '3010');
    assert.equal(f3010.eta, 110);
    assert.equal(f3010.info.lineLabel, 'Mitre Tigre');
});

test('isTrainBackwardsGlitch frena retrocesos por demora SOFSE pero permite avanzar normalmente', () => {
    // Tren circulando hacia el Norte (bearing = 0):
    // Si el nuevo punto está 150 m al Sur -> es retroceso por demora SOFSE
    assert.equal(isTrainBackwardsGlitch(-34.560, -58.450, -34.5613, -58.450, 0), true);
    // Si el nuevo punto está 150 m al Norte -> avance normal
    assert.equal(isTrainBackwardsGlitch(-34.560, -58.450, -34.5587, -58.450, 0), false);
    // Si el salto es > 800 m (cambio de tramo/cabecera) -> no bloquear
    assert.equal(isTrainBackwardsGlitch(-34.560, -58.450, -34.575, -58.450, 0), false);
});
