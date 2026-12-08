import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

const ctx = loadScripts(['js/shared/geo.js', 'js/shared/format.js', 'js/shared/device.js']);

test('geo.js: computeBearingDeg, angleDiffDeg, offsetLatLonByMeters y projectPointOntoPolyline', () => {
    assert.equal(Math.round(ctx.computeBearingDeg(-34.60, -58.40, -34.59, -58.40)), 0);
    assert.equal(Math.round(ctx.computeBearingDeg(-34.60, -58.40, -34.60, -58.39)), 90);
    assert.equal(ctx.computeBearingDeg(-34.60, -58.40, -34.60, -58.40), null);

    assert.equal(ctx.angleDiffDeg(350, 10), 20);
    assert.equal(ctx.angleDiffDeg(0, 180), 180);
    assert.equal(ctx.parseFiniteBearing(-90), 270);
    assert.equal(ctx.parseFiniteBearing(''), null);

    const moved = ctx.offsetLatLonByMeters(-34.60, -58.40, 0, 111.32);
    assert.ok(Math.abs(moved.lat - (-34.599)) < 0.0002);

    const proj = ctx.projectPointOntoPolyline([[-34.61, -58.40], [-34.60, -58.40]], -34.605, -58.40);
    assert.ok(proj.offsetMeters < 1);
    assert.ok(proj.distAlongMeters > 500 && proj.distAlongMeters < 600);
    assert.equal(Math.round(proj.segmentBearing), 0);

    assert.equal(ctx.isInsideAmba(-34.6037, -58.3816), true);
    assert.equal(ctx.isInsideAmba(-31.42, -64.18), false);
});

test('format.js: formatDistanceText, formatLocationAccuracy y parseBusLineParts', () => {
    assert.equal(ctx.formatDistanceText(350), '350 m');
    assert.equal(ctx.formatDistanceText(1460), '1.5 km');
    assert.equal(ctx.formatDistanceText(NaN), '-');

    assert.equal(ctx.formatLocationAccuracy(42), '42 m');
    assert.equal(ctx.formatLocationAccuracy(2000), '2.0 km');
    assert.equal(ctx.formatLocationAccuracy(0), '');

    assert.deepEqual({ ...ctx.parseBusLineParts('Línea 19A') }, { base: '19', branch: 'A' });
    assert.deepEqual({ ...ctx.parseBusLineParts('60') }, { base: '60', branch: '' });
});
