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

test('buildBusStopCardHtml escapa HTML peligroso en el nombre de parada', () => {
    const app = loadStopHelpers();
    const html = app.buildBusStopCardHtml({
        name: '<img src=x onerror=alert(1)>',
        lines: ['60']
    });
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
});
