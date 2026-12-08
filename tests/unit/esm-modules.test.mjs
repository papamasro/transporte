import test from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../../js/shared/geo.js';
import * as format from '../../js/shared/format.js';
import * as device from '../../js/shared/device.js';
import * as utils from '../../js/shared/utils.js';
import * as busRoutesData from '../../js/features/markers/bus-routes-data.js';
import * as scoring from '../../js/features/directions/scoring.js';
import * as bikeRouter from '../../js/features/directions/bike-router.js';
import * as router from '../../js/features/directions/router.js';
import * as timing from '../../js/features/directions/timing.js';
import * as geocoder from '../../js/features/directions/geocoder.js';
import * as stops from '../../js/features/nearby/stops.js';
import * as trainLive from '../../js/features/markers/train-live.js';
import * as subte from '../../js/features/subte.js';

test('los módulos compartidos se importan nativamente como ES Modules', () => {
    assert.equal(typeof geo.haversineMeters, 'function');
    assert.equal(typeof geo.computeBearingDeg, 'function');
    assert.equal(geo.isInsideAmba(-34.6037, -58.3816), true);

    assert.equal(format.formatDistanceText(850), '850 m');
    assert.deepEqual(format.parseBusLineParts('Línea 19A'), { base: '19', branch: 'A' });

    assert.equal(typeof device.prefersReducedMotion, 'function');
    assert.equal(utils.escapeHtml('<b>19</b>'), '&lt;b&gt;19&lt;/b&gt;');
    assert.equal(utils.matchesLineToken('60a', '60'), true);
});

test('los módulos puros de features se importan nativamente sin vm ni globalThis', () => {
    // bus-routes-data: decodificación de polyline y selección de recorridos por línea
    const pts = busRoutesData.decodeStaticPolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    assert.equal(pts.length, 3);
    assert.ok(Math.abs(pts[0].lat - 38.5) < 1e-4 && Math.abs(pts[0].lon - (-120.2)) < 1e-4);
    const filtered = busRoutesData.selectRecorridosForLine([
        { route_short_name: '60A' },
        { route_short_name: '160A' }
    ], '60');
    assert.equal(filtered.length, 1);

    // directions/scoring: ranking y comparación de rutas
    const directFast = { id: 'a', type: 'subte', durationMin: 18, legs: [{ mode: 'walk', distanceMeters: 200 }, { mode: 'subte' }] };
    const transferSlow = { id: 'b', type: 'subte', durationMin: 16, legs: [{ mode: 'subte' }, { mode: 'subte' }] };
    assert.ok(scoring.compareDirectionsRoutes(directFast, transferSlow) < 0);
    const top = scoring.selectTopDirectionsRoutes([transferSlow, directFast], 3);
    assert.equal(top[0].id, 'a');
    assert.equal(top[1].tag, 'Más rápido');

    // directions/bike-router: grafo y Dijkstra sobre ciclovía
    const network = bikeRouter.getBikeRouteNetwork({
        features: [{
            geometry: { type: 'LineString', coordinates: [[-58.42, -34.58], [-58.41, -34.58], [-58.41, -34.59]] }
        }]
    });
    const bikePath = bikeRouter.findBikeLanePath(network, { lat: -34.58, lon: -58.42 }, { lat: -34.59, lon: -58.41 });
    assert.ok(bikePath && bikePath.coords.length >= 3 && bikePath.distanceMeters > 1000);

    // directions/router, timing, geocoder, nearby/stops, train-live, subte
    assert.equal(typeof router.computeRoutes, 'function');
    assert.equal(typeof timing.filterArrivalsByDirection, 'function');
    assert.equal(geocoder.formatUsigStreetName('CORRIENTES AV.'), 'Av. Corrientes');
    assert.equal(geocoder.isInsideAmbaCoords(-34.60, -58.38), true);
    assert.equal(typeof stops.groupNearbyBusStops, 'function');
    assert.equal(trainLive.formatShortTrainDestination('Plaza Constitución'), 'Constitución');
    assert.equal(typeof subte.buildSubteForecastIndex, 'function');
});
