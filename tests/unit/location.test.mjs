import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function makeUiContext(geolocation) {
    return loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        navigator: { userAgent: '', geolocation },
        addEventListener() {},
        matchMedia: () => ({ matches: false })
    });
}

test('_watchPrecisePosition resuelve de inmediato si la primera lectura ya es precisa (<= 65 m)', async () => {
    let cleared = false;
    const ctx = makeUiContext({
        watchPosition(onPos) {
            onPos({ coords: { latitude: -34.6037, longitude: -58.3816, accuracy: 18 } });
            return 7;
        },
        clearWatch(id) {
            if (id === 7) cleared = true;
        }
    });

    const result = await new Promise((resolve, reject) => {
        ctx._watchPrecisePosition({ refineMs: 200, onDone: resolve, onError: reject });
    });

    assert.equal(result.coords.accuracy, 18);
    assert.equal(cleared, true);
});

test('_watchPrecisePosition afina una primera lectura gruesa y elige la de menor error', async () => {
    const updates = [];
    const ctx = makeUiContext({
        watchPosition(onPos) {
            onPos({ coords: { latitude: -34.61, longitude: -58.39, accuracy: 900 } });
            setTimeout(() => onPos({ coords: { latitude: -34.604, longitude: -58.382, accuracy: 1200 } }), 15);
            setTimeout(() => onPos({ coords: { latitude: -34.6037, longitude: -58.3816, accuracy: 28 } }), 30);
            return 11;
        },
        clearWatch() {}
    });

    const result = await new Promise((resolve, reject) => {
        ctx._watchPrecisePosition({
            refineMs: 300,
            onUpdate: pos => updates.push(pos.coords.accuracy),
            onDone: resolve,
            onError: reject
        });
    });

    assert.deepEqual(updates, [900, 28]);
    assert.equal(result.coords.accuracy, 28);
    assert.equal(result.coords.latitude, -34.6037);
});

test('_watchPrecisePosition devuelve la mejor lectura disponible cuando vence la ventana de afinado', async () => {
    const ctx = makeUiContext({
        watchPosition(onPos) {
            onPos({ coords: { latitude: -34.62, longitude: -58.40, accuracy: 1500 } });
            setTimeout(() => onPos({ coords: { latitude: -34.605, longitude: -58.383, accuracy: 220 } }), 20);
            return 15;
        },
        clearWatch() {}
    });

    const result = await new Promise((resolve, reject) => {
        ctx._watchPrecisePosition({
            refineMs: 80,
            onDone: resolve,
            onError: reject
        });
    });

    assert.equal(result.coords.accuracy, 220);
});
