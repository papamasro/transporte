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

test('acquireUserLocationOnce descarta lecturas automáticas imprecisas (> 250 m) para no ubicar mal ni mover el mapa', async () => {
    const ctx = makeUiContext({
        watchPosition(onPos) {
            onPos({ coords: { latitude: -34.6037, longitude: -58.3816, accuracy: 950 } });
            return 21;
        },
        clearWatch() {}
    });

    const { promise } = ctx.acquireUserLocationOnce({ auto: true, refineMs: 40 });
    const res = await promise;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'imprecise');
    assert.equal(res.accuracy, 950);
});

test('acquireUserLocationOnce acepta una lectura precisa dentro de AMBA y permite cancelar', async () => {
    let clearedId = null;
    const ctx = makeUiContext({
        watchPosition(onPos) {
            setTimeout(() => onPos({ coords: { latitude: -34.6037, longitude: -58.3816, accuracy: 32 } }), 15);
            return 33;
        },
        clearWatch(id) { clearedId = id; }
    });

    const { promise } = ctx.acquireUserLocationOnce({ auto: true, refineMs: 100 });
    const res = await promise;
    assert.equal(res.ok, true);
    assert.equal(res.precision, 'exact');
    assert.equal(res.lat, -34.6037);
    assert.equal(clearedId, 33);

    // Cancelación inmediata limpia el watcher
    let cancelledWatch = null;
    const ctxCancel = makeUiContext({
        watchPosition() { return 44; },
        clearWatch(id) { cancelledWatch = id; }
    });
    const handle = ctxCancel.acquireUserLocationOnce({ auto: true, timeoutMs: 5000 });
    handle.cancel();
    const cancelRes = await handle.promise;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.reason, 'cancelled');
    assert.equal(cancelledWatch, 44);
});

test('_watchPrecisePosition cae a ubicación por red (enableHighAccuracy: false) si alta precisión falla o vence', async () => {
    const calls = [];
    const ctx = makeUiContext({
        watchPosition(_onPos, onErr, opts) {
            calls.push({ fn: 'watchPosition', highAccuracy: opts.enableHighAccuracy });
            setTimeout(() => onErr({ code: 2 }), 10);
            return 55;
        },
        getCurrentPosition(onPos, _onErr, opts) {
            calls.push({ fn: 'getCurrentPosition', highAccuracy: opts.enableHighAccuracy });
            setTimeout(() => onPos({ coords: { latitude: -34.6037, longitude: -58.3816, accuracy: 1800 } }), 10);
        },
        clearWatch() {}
    });

    const { promise } = ctx.acquireUserLocationOnce({ auto: false, refineMs: 50, timeoutMs: 1000 });
    const res = await promise;
    assert.equal(res.ok, true);
    assert.equal(res.precision, 'approximate');
    assert.equal(res.accuracy, 1800);
    assert.deepEqual(calls, [
        { fn: 'watchPosition', highAccuracy: true },
        { fn: 'getCurrentPosition', highAccuracy: false }
    ]);
});

test('acquireUserLocationOnce informa contexto inseguro cuando no hay HTTPS ni localhost', async () => {
    const ctx = loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        isSecureContext: false,
        navigator: { userAgent: '', geolocation: {} },
        addEventListener() {},
        matchMedia: () => ({ matches: false })
    });

    const { promise } = ctx.acquireUserLocationOnce({ auto: false });
    const res = await promise;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'insecure');
});

test('persistUserLocation conserva la dirección (label) y openDirectionsPanel la usa como respaldo ante GPS ±2 km', async () => {
    const store = new Map();
    const uiCtx = loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        localStorage: {
            getItem: k => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k)
        },
        navigator: { userAgent: '' },
        addEventListener() {},
        matchMedia: () => ({ matches: false })
    });

    const oldTs = Date.now() - 2 * 60 * 60 * 1000; // hace 2 horas (> 15 min, < 7 días)
    uiCtx.persistUserLocation({ lat: -34.5602, lon: -58.4701, label: 'Dr. Pedro I. Rivera 3005', timestamp: oldTs });
    const restored = uiCtx.getKnownUserLocation();
    assert.equal(restored.lat, -34.5602);
    assert.equal(restored.lon, -58.4701);
    assert.equal(restored.label, 'Dr. Pedro I. Rivera 3005');
    assert.equal(uiCtx.isLocationCacheFresh(restored), false);

    let centered = null;
    const elements = new Map();
    const makeEl = id => {
        const el = {
            id,
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            dataset: {},
            style: {},
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute() {},
            removeAttribute() {},
            addEventListener() {},
            querySelector: () => null,
            querySelectorAll: () => []
        };
        elements.set(id, el);
        return el;
    };
    ['directions-panel', 'directions-origin', 'directions-dest', 'directions-origin-status', 'directions-origin-status-text'].forEach(makeEl);

    const dirCtx = loadScripts(['js/shared/utils.js', 'js/features/directions.js'], {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        document: {
            readyState: 'complete',
            getElementById: id => elements.get(id) || null,
            addEventListener() {}
        },
        map: {
            setView(coords) { centered = coords; },
            getZoom: () => 14,
            on() {},
            off() {}
        },
        cache: {},
        getKnownUserLocation: () => restored,
        isLocationCacheFresh: loc => uiCtx.isLocationCacheFresh(loc),
        formatLocationAccuracy: m => `${(m / 1000).toFixed(1)} km`,
        acquireUserLocationOnce: () => ({
            promise: Promise.resolve({ ok: false, reason: 'imprecise', accuracy: 2000 }),
            cancel() {}
        })
    });

    await dirCtx.openDirectionsPanel({ autoLocate: true });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(dirCtx.directionsState.origin?.lat, -34.5602);
    assert.equal(dirCtx.directionsState.origin?.label, 'Dr. Pedro I. Rivera 3005');
    assert.match(elements.get('directions-origin-status-text').textContent, /última ubicación guardada/i);
    assert.ok(Array.isArray(centered));
});

test('GPS aproximado (±2 km) sin ubicación guardada centra la zona, dibuja halo y guía al usuario sin guardar en localStorage', async () => {
    const store = new Map();
    let centered = null;
    let approxHalo = null;
    let inputFocused = false;
    const elements = new Map();
    const makeEl = id => {
        const el = {
            id,
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            dataset: {},
            style: {},
            focus() { if (id === 'directions-origin') inputFocused = true; },
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute() {},
            removeAttribute() {},
            addEventListener() {},
            querySelector: () => null,
            querySelectorAll: () => []
        };
        elements.set(id, el);
        return el;
    };
    ['directions-panel', 'directions-origin', 'directions-dest', 'directions-origin-status', 'directions-origin-status-text'].forEach(makeEl);

    const dirCtx = loadScripts(['js/shared/utils.js', 'js/features/directions.js'], {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        localStorage: {
            getItem: k => store.get(k) ?? null,
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k)
        },
        document: {
            readyState: 'complete',
            getElementById: id => elements.get(id) || null,
            addEventListener() {}
        },
        map: {
            setView(coords) { centered = coords; },
            getZoom: () => 14,
            on() {},
            off() {}
        },
        L: {
            circle(coords, opts) {
                approxHalo = { coords, radius: opts.radius };
                return { addTo() { return this; } };
            }
        },
        layers: { directionsRoute: { clearLayers() {} } },
        cache: {},
        getKnownUserLocation: () => null,
        persistUserLocation: loc => store.set('persisted', JSON.stringify(loc)),
        formatLocationAccuracy: m => `${(m / 1000).toFixed(1)} km`,
        acquireUserLocationOnce: () => ({
            promise: Promise.resolve({ ok: false, reason: 'imprecise', lat: -34.5602, lon: -58.4701, accuracy: 2000 }),
            cancel() {}
        })
    });

    await dirCtx.openDirectionsPanel({ autoLocate: true });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(dirCtx.directionsState.origin, null);
    assert.equal(store.has('persisted'), false);
    assert.deepEqual([...centered], [-34.5602, -58.4701]);
    assert.equal(approxHalo?.radius, 2000);
    assert.equal(inputFocused, true);
    assert.match(elements.get('directions-origin-status-text').textContent, /Escribí tu dirección|clic en el mapa/i);
});
