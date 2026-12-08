import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeBearingDeg,
    angleDiffDeg,
    parseFiniteBearing,
    offsetLatLonByMeters,
    projectPointOntoPolyline,
    isInsideAmba
} from '../../js/shared/geo.js';
import {
    formatDistanceText,
    formatLocationAccuracy,
    parseBusLineParts
} from '../../js/shared/format.js';

test('geo.js: computeBearingDeg, angleDiffDeg, offsetLatLonByMeters y projectPointOntoPolyline', () => {
    assert.equal(Math.round(computeBearingDeg(-34.60, -58.40, -34.59, -58.40)), 0);
    assert.equal(Math.round(computeBearingDeg(-34.60, -58.40, -34.60, -58.39)), 90);
    assert.equal(computeBearingDeg(-34.60, -58.40, -34.60, -58.40), null);

    assert.equal(angleDiffDeg(350, 10), 20);
    assert.equal(angleDiffDeg(0, 180), 180);
    assert.equal(parseFiniteBearing(-90), 270);
    assert.equal(parseFiniteBearing(''), null);

    const moved = offsetLatLonByMeters(-34.60, -58.40, 0, 111.32);
    assert.ok(Math.abs(moved.lat - (-34.599)) < 0.0002);

    const proj = projectPointOntoPolyline([[-34.61, -58.40], [-34.60, -58.40]], -34.605, -58.40);
    assert.ok(proj.offsetMeters < 1);
    assert.ok(proj.distAlongMeters > 500 && proj.distAlongMeters < 600);
    assert.equal(Math.round(proj.segmentBearing), 0);

    assert.equal(isInsideAmba(-34.6037, -58.3816), true);
    assert.equal(isInsideAmba(-31.42, -64.18), false);
});

test('format.js: formatDistanceText, formatLocationAccuracy y parseBusLineParts', () => {
    assert.equal(formatDistanceText(350), '350 m');
    assert.equal(formatDistanceText(1460), '1.5 km');
    assert.equal(formatDistanceText(NaN), '-');

    assert.equal(formatLocationAccuracy(42), '42 m');
    assert.equal(formatLocationAccuracy(2000), '2.0 km');
    assert.equal(formatLocationAccuracy(0), '');

    assert.deepEqual(parseBusLineParts('Línea 19A'), { base: '19', branch: 'A' });
    assert.deepEqual(parseBusLineParts('60'), { base: '60', branch: '' });
});
