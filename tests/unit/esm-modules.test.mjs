import test from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../../js/shared/geo.js';
import * as format from '../../js/shared/format.js';
import * as device from '../../js/shared/device.js';
import * as utils from '../../js/shared/utils.js';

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
