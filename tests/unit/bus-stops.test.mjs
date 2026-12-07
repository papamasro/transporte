import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function loadStopHelpers() {
    return loadScripts([
        'js/shared/utils.js',
        'js/app/feature-flags.js',
        'js/features/markers-ui.js',
        'js/features/nearby.js'
    ], {
        APP_CONFIG: {},
        lineColors: {}
    });
}

test('groupNearbyBusStops fusiona paradas de distintas líneas en la misma esquina (<= 45 m)', () => {
    const app = loadStopHelpers();
    const stops = [
        { name: 'Parada', lat: -34.56000, lon: -58.46000, distance: 120, lines: ['107A'] },
        // A ~22 m de la anterior, con mejor nombre
        { name: 'Av. Monroe y Av. Cabildo', lat: -34.56020, lon: -58.46000, distance: 140, lines: ['114B', '133'] },
        // A ~110 m: esquina distinta, no se fusiona
        { name: 'Blanco Encalada y Av. Cabildo', lat: -34.56100, lon: -58.46000, distance: 230, lines: ['60A'] }
    ];

    const grouped = app.groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].name, 'Av. Monroe y Av. Cabildo');
    assert.deepEqual([...grouped[0].lines].sort(), ['107A', '114B', '133']);
    assert.equal(grouped[1].name, 'Blanco Encalada y Av. Cabildo');
});

test('groupNearbyBusStops separa ida y vuelta sobre el eje de una avenida y las corre a su vereda derecha', () => {
    const app = loadStopHelpers();
    const stops = [
        // Dos paradas en veredas opuestas de Av. Santa Fe, geocodificadas a 2 m entre sí
        { name: '3427 SANTA FE AV.', lat: -34.586827, lon: -58.413430, distance: 120, bearing: 315, lines: ['152A', '68A'], destinations: { 152: ['Olivos'], 68: ['Pte. Saavedra'] } },
        { name: '3428 SANTA FE AV.', lat: -34.586813, lon: -58.413449, distance: 122, bearing: 135, lines: ['64A', '68B'], destinations: { 64: ['La Boca'], 68: ['Once'] } }
    ];

    const grouped = app.groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].bearing, 315);
    assert.equal(grouped[1].bearing, 135);
    // displayLat/displayLon quedan desplazadas ~20 m entre sí hacia las veredas derechas opuestas
    const sep = app.haversineMeters(
        grouped[0].displayLat, grouped[0].displayLon,
        grouped[1].displayLat, grouped[1].displayLon
    );
    assert.ok(sep >= 18, `Esperaba separación >= 18 m, obtuvo ${sep.toFixed(1)} m`);
    // Sus claves de marcador no colisionan aunque las coordenadas originales sean casi iguales
    assert.notEqual(app.normalizeNearbyStopKey(grouped[0]), app.normalizeNearbyStopKey(grouped[1]));
});

test('groupNearbyBusStops fusiona postes escalonados de la misma cuadra y mismo sentido (<= 75 m)', () => {
    const app = loadStopHelpers();
    const stops = [
        { name: '2212 CABILDO AV.', lat: -34.560929, lon: -58.457658, distance: 158, bearing: 318, lines: ['152A', '68A'], destinations: { 152: ['Olivos'] } },
        // A ~46 m sobre la misma cuadra y mismo sentido
        { name: '2254 CABILDO AV.', lat: -34.560581, lon: -58.457931, distance: 202, bearing: 320, lines: ['59A', '41A'], destinations: { 59: ['Vicente López'] } },
        // A ~15 m pero en sentido contrario (mano al centro)
        { name: '2215 CABILDO AV.', lat: -34.560900, lon: -58.457550, distance: 162, bearing: 138, lines: ['152B'], destinations: { 152: ['La Boca'] } }
    ];

    const grouped = app.groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
    const north = grouped.find(item => item.bearing > 270);
    const south = grouped.find(item => item.bearing < 180);
    assert.ok(north && south);
    assert.deepEqual([...north.lines].sort(), ['152A', '41A', '59A', '68A']);
    assert.deepEqual([...north.destinations['152']], ['Olivos']);
    assert.deepEqual([...north.destinations['59']], ['Vicente López']);
    assert.deepEqual([...south.lines], ['152B']);
});

test('groupNearbyBusStops no fusiona alturas par e impar de la misma calle aunque falte bearing', () => {
    const app = loadStopHelpers();
    const stops = [
        { name: '2252 JURAMENTO AV.', lat: -34.561165, lon: -58.455208, distance: 122, lines: ['80A'] },
        { name: '2241 JURAMENTO AV.', lat: -34.561143, lon: -58.455169, distance: 127, lines: ['80B'] }
    ];

    const grouped = app.groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
});

test('formatBusStopName normaliza direcciones GCBA sin romper nombres mixtos', () => {
    const app = loadStopHelpers();
    assert.equal(app.formatBusStopName('2361 JURAMENTO AV.'), 'Av. Juramento 2361');
    assert.equal(app.formatBusStopName('469 LIBERTAD'), 'Libertad 469');
    assert.equal(app.formatBusStopName('Av. Monroe y Av. Cabildo'), 'Av. Monroe y Av. Cabildo');
});

test('buildBusStopCardHtml arma tarjeta sólida .tooltip-dark con chips por línea base', () => {
    const app = loadStopHelpers();
    const html = app.buildBusStopCardHtml({
        name: 'Av. Monroe y Av. Cabildo',
        distance: 140,
        lines: ['107A', '107B', '114', '60H', '60A']
    }, { interactive: true });

    assert.match(html, /class="tooltip-dark bus-stop-card is-popup"/);
    assert.match(html, /Av\. Monroe y Av\. Cabildo/);
    assert.match(html, /Parada de colectivo · 140 m/);
    assert.match(html, /data-stop-line="60"/);
    assert.match(html, /data-stop-line="107"/);
    assert.match(html, /data-stop-line="114"/);
    // Ramales 60A y 60H se muestran como un único chip 60.
    assert.equal((html.match(/data-stop-line="60"/g) || []).length, 1);
});

test('buildBusStopCardHtml muestra sentido cardinal y destinos por línea cuando existen', () => {
    const app = loadStopHelpers();
    const html = app.buildBusStopCardHtml({
        name: '3427 SANTA FE AV.',
        distance: 85,
        bearing: 315,
        lines: ['60A', '60C', '152A'],
        destinations: {
            60: ['Estación Vicente López', 'Pte. Saavedra'],
            152: ['Olivos']
        }
    }, { interactive: true });

    assert.match(html, /Av\. Santa Fe 3427/);
    assert.match(html, /Hacia el Noroeste/);
    assert.match(html, /bus-stop-dest-row is-interactive/);
    assert.match(html, /data-stop-line="60"/);
    assert.match(html, /Estación Vicente López \/ Pte\. Saavedra/);
    assert.match(html, /Olivos/);
});

test('buildBusStopCardHtml escapa HTML peligroso en el nombre de parada', () => {
    const app = loadStopHelpers();
    const html = app.buildBusStopCardHtml({
        name: '<img src=x onerror=alert(1)>',
        lines: ['60']
    });
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
});
