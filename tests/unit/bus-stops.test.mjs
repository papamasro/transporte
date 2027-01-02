import { test } from 'node:test';
import assert from 'node:assert/strict';
import { haversineMeters } from '../../js/shared/geo.js';
import { formatBusStopName, buildBusStopCardHtml } from '../../js/features/markers-ui.js';
import { groupNearbyBusStops, clusterNearbyBusStopHubs, normalizeNearbyStopKey } from '../../js/features/nearby/stops.js';

test('groupNearbyBusStops fusiona paradas de distintas líneas en la misma esquina (<= 45 m)', () => {
    const stops = [
        { name: 'Parada', lat: -34.56000, lon: -58.46000, distance: 120, lines: ['107A'] },
        // A ~22 m de la anterior, con mejor nombre
        { name: 'Av. Monroe y Av. Cabildo', lat: -34.56020, lon: -58.46000, distance: 140, lines: ['114B', '133'] },
        // A ~110 m: esquina distinta, no se fusiona
        { name: 'Blanco Encalada y Av. Cabildo', lat: -34.56100, lon: -58.46000, distance: 230, lines: ['60A'] }
    ];

    const grouped = groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].name, 'Av. Monroe y Av. Cabildo');
    assert.deepEqual([...grouped[0].lines].sort(), ['107A', '114B', '133']);
    assert.equal(grouped[1].name, 'Blanco Encalada y Av. Cabildo');
});

test('groupNearbyBusStops separa ida y vuelta sobre el eje de una avenida y las corre a su vereda derecha', () => {
    const stops = [
        // Dos paradas en veredas opuestas de Av. Santa Fe, geocodificadas a 2 m entre sí
        { name: '3427 SANTA FE AV.', lat: -34.586827, lon: -58.413430, distance: 120, bearing: 315, lines: ['152A', '68A'], destinations: { 152: ['Olivos'], 68: ['Pte. Saavedra'] } },
        { name: '3428 SANTA FE AV.', lat: -34.586813, lon: -58.413449, distance: 122, bearing: 135, lines: ['64A', '68B'], destinations: { 64: ['La Boca'], 68: ['Once'] } }
    ];

    const grouped = groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].bearing, 315);
    assert.equal(grouped[1].bearing, 135);
    // displayLat/displayLon quedan desplazadas ~20 m entre sí hacia las veredas derechas opuestas
    const sep = haversineMeters(
        grouped[0].displayLat, grouped[0].displayLon,
        grouped[1].displayLat, grouped[1].displayLon
    );
    assert.ok(sep >= 18, `Esperaba separación >= 18 m, obtuvo ${sep.toFixed(1)} m`);
    // Sus claves de marcador no colisionan aunque las coordenadas originales sean casi iguales
    assert.notEqual(normalizeNearbyStopKey(grouped[0]), normalizeNearbyStopKey(grouped[1]));
});

test('groupNearbyBusStops fusiona postes escalonados de la misma cuadra y mismo sentido (<= 75 m)', () => {
    const stops = [
        { name: '2212 CABILDO AV.', lat: -34.560929, lon: -58.457658, distance: 158, bearing: 318, lines: ['152A', '68A'], destinations: { 152: ['Olivos'] } },
        // A ~46 m sobre la misma cuadra y mismo sentido
        { name: '2254 CABILDO AV.', lat: -34.560581, lon: -58.457931, distance: 202, bearing: 320, lines: ['59A', '41A'], destinations: { 59: ['Vicente López'] } },
        // A ~15 m pero en sentido contrario (mano al centro)
        { name: '2215 CABILDO AV.', lat: -34.560900, lon: -58.457550, distance: 162, bearing: 138, lines: ['152B'], destinations: { 152: ['La Boca'] } }
    ];

    const grouped = groupNearbyBusStops(stops, 45);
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
    const stops = [
        { name: '2252 JURAMENTO AV.', lat: -34.561165, lon: -58.455208, distance: 122, lines: ['80A'] },
        { name: '2241 JURAMENTO AV.', lat: -34.561143, lon: -58.455169, distance: 127, lines: ['80B'] }
    ];

    const grouped = groupNearbyBusStops(stops, 45);
    assert.equal(grouped.length, 2);
});

test('formatBusStopName normaliza direcciones GCBA sin romper nombres mixtos', () => {
    assert.equal(formatBusStopName('2361 JURAMENTO AV.'), 'Av. Juramento 2361');
    assert.equal(formatBusStopName('469 LIBERTAD'), 'Libertad 469');
    assert.equal(formatBusStopName('Av. Monroe y Av. Cabildo'), 'Av. Monroe y Av. Cabildo');
});

test('buildBusStopCardHtml arma tarjeta sólida .tooltip-dark con chips por línea base', () => {
    const html = buildBusStopCardHtml({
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
    const html = buildBusStopCardHtml({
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
    const html = buildBusStopCardHtml({
        name: '<img src=x onerror=alert(1)>',
        lines: ['60']
    });
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
});

test('clusterNearbyBusStopHubs agrupa paradas cercanas de una esquina (ida y vuelta) en un solo hub', () => {
    const grouped = [
        { name: '2810 BALBIN AV.', lat: -34.56000, lon: -58.47000, distance: 120, bearing: 135, lines: ['107A', '114A'], destinations: { 107: ['Ciudad Univ.'] } },
        { name: '2815 BALBIN AV.', lat: -34.56020, lon: -58.47010, distance: 135, bearing: 315, lines: ['107B', '133A'], destinations: { 133: ['Barracas'] } },
        { name: '2530 MONROE AV.', lat: -34.56035, lon: -58.47015, distance: 150, bearing: 45, lines: ['151A'], destinations: { 151: ['Pza. Constitución'] } },
        // A ~200 m: otra esquina, queda separada
        { name: '3100 CRAMER AV.', lat: -34.56180, lon: -58.47000, distance: 310, bearing: 180, lines: ['67A'], destinations: { 67: ['Constitución'] } }
    ];

    const hubs = clusterNearbyBusStopHubs(grouped, 80);
    assert.equal(hubs.length, 2);
    assert.equal(hubs[0].subStops.length, 3);
    assert.match(hubs[0].name, /Balbin.*Monroe/i);
    assert.deepEqual([...hubs[0].lines].sort(), ['107A', '107B', '114A', '133A', '151A']);
    assert.equal(hubs[1].subStops, undefined);
    assert.equal(hubs[1].name, '3100 CRAMER AV.');
});

test('buildBusStopCardHtml renderiza secciones por dirección y sentido cuando la parada es un hub agrupado', () => {
    const html = buildBusStopCardHtml({
        name: 'Av. Balbín y Av. Monroe',
        distance: 120,
        lines: ['107', '151'],
        subStops: [
            { name: '2810 BALBIN AV.', bearing: 135, lines: ['107A'], destinations: { 107: ['Ciudad Univ.'] } },
            { name: '2530 MONROE AV.', bearing: 45, lines: ['151A'], destinations: { 151: ['Pza. Constitución'] } }
        ]
    }, { interactive: true });

    assert.match(html, /bus-stop-card-hub/);
    assert.match(html, /2 paradas en la zona · 120 m/);
    assert.match(html, /Av\. Balbin 2810/);
    assert.match(html, /Hacia el Sureste/);
    assert.match(html, /Ciudad Univ\./);
    assert.match(html, /Av\. Monroe 2530/);
    assert.match(html, /Pza\. Constitución/);
    assert.match(html, /data-stop-line="107"/);
    assert.match(html, /data-stop-line="151"/);
});
