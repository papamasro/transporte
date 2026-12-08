import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function makeBootstrapEnv({
    controller = null,
    hidden = false,
    activeElement = null,
    offline = false,
    waitingWorker = null,
    initialStorage = {}
} = {}) {
    const swListeners = {};
    const regListeners = {};
    const storage = new Map(Object.entries(initialStorage));
    let reloadCount = 0;
    let updateCalls = 0;
    let bannerCallback = null;
    const postedMessages = [];

    const registration = {
        waiting: waitingWorker,
        installing: null,
        async update() {
            updateCalls += 1;
        },
        addEventListener(type, fn) {
            (regListeners[type] ||= []).push(fn);
        }
    };

    const doc = {
        readyState: 'complete',
        hidden,
        activeElement,
        getElementById: () => null,
        addEventListener() {}
    };

    const ctx = loadScripts(['js/app/bootstrap.js'], {
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval() {},
        APP_CONFIG: {},
        location: {
            protocol: 'https:',
            href: 'https://papamasro.github.io/transporte/',
            reload() { reloadCount += 1; }
        },
        sessionStorage: {
            getItem: key => (storage.has(key) ? storage.get(key) : null),
            setItem: (key, val) => storage.set(key, String(val))
        },
        navigator: {
            serviceWorker: {
                controller,
                async register() {
                    return registration;
                },
                addEventListener(type, fn) {
                    (swListeners[type] ||= []).push(fn);
                }
            }
        },
        document: doc,
        addEventListener() {},
        isFeatureEnabled: () => true,
        isAppOffline: () => offline,
        reportAppUpdateAvailable(cb) {
            bannerCallback = cb;
        },
        refreshLoop() {}
    });

    if (waitingWorker && !waitingWorker.postMessage) {
        waitingWorker.postMessage = msg => postedMessages.push(msg);
    }

    return {
        ctx,
        doc,
        registration,
        swListeners,
        regListeners,
        storage,
        postedMessages,
        getReloadCount: () => reloadCount,
        getUpdateCalls: () => updateCalls,
        getBannerCallback: () => bannerCallback,
        setOffline(value) { offline = value; }
    };
}

test('setupServiceWorker no recarga en la primera instalación, pero sí al actualizarse después', async () => {
    const env = makeBootstrapEnv({ controller: null });
    await env.ctx.setupServiceWorker();

    // Primera toma de control: no debe recargar.
    env.swListeners.controllerchange.forEach(fn => fn());
    assert.equal(env.getReloadCount(), 0);
    assert.equal(env.getBannerCallback(), null);

    // Segunda toma de control (deploy nuevo): debe recargar automáticamente.
    env.swListeners.controllerchange.forEach(fn => fn());
    assert.equal(env.getReloadCount(), 1);
    assert.ok(env.storage.has('radar-amba:sw-reloaded-at'));
});

test('controllerchange muestra banner en vez de recargar si el usuario está escribiendo', async () => {
    const env = makeBootstrapEnv({
        controller: { state: 'activated' },
        activeElement: { tagName: 'INPUT' }
    });
    await env.ctx.setupServiceWorker();

    env.swListeners.controllerchange.forEach(fn => fn());
    assert.equal(env.getReloadCount(), 0);
    assert.equal(typeof env.getBannerCallback(), 'function');

    // Al tocar "Actualizar" en el banner, recarga la app.
    env.getBannerCallback()();
    assert.equal(env.getReloadCount(), 1);
});

test('controllerchange en segundo plano difiere la recarga hasta volver a primer plano', async () => {
    const env = makeBootstrapEnv({
        controller: { state: 'activated' },
        hidden: true
    });
    await env.ctx.setupServiceWorker();

    env.swListeners.controllerchange.forEach(fn => fn());
    assert.equal(env.getReloadCount(), 0);

    env.doc.hidden = false;
    env.ctx.handleVisibilityChange();
    assert.equal(env.getReloadCount(), 1);
});

test('cooldown en sessionStorage evita loops de recarga y ofrece banner manual', async () => {
    const env = makeBootstrapEnv({
        controller: { state: 'activated' },
        initialStorage: { 'radar-amba:sw-reloaded-at': String(Date.now()) }
    });
    await env.ctx.setupServiceWorker();

    env.swListeners.controllerchange.forEach(fn => fn());
    assert.equal(env.getReloadCount(), 0);
    assert.equal(typeof env.getBannerCallback(), 'function');
});

test('checkForAppUpdate aplica throttling, omite offline y activa un SW en waiting', async () => {
    const waitingMessages = [];
    const env = makeBootstrapEnv({
        controller: { state: 'activated' },
        waitingWorker: { postMessage: msg => waitingMessages.push(msg) }
    });
    await env.ctx.setupServiceWorker();

    // El registro inicial con controller ya hizo un check y empujó al worker waiting.
    assert.equal(env.getUpdateCalls(), 1);
    assert.ok(waitingMessages.length >= 1);
    assert.equal(waitingMessages[0].type, 'SKIP_WAITING');

    // Un chequeo inmediato no forzado se omite por throttling.
    const throttled = await env.ctx.checkForAppUpdate();
    assert.equal(throttled, false);
    assert.equal(env.getUpdateCalls(), 1);

    // Forzado (p. ej. botón "Actualizar datos") sí chequea.
    const forced = await env.ctx.checkForAppUpdate({ force: true });
    assert.equal(forced, true);
    assert.equal(env.getUpdateCalls(), 2);

    // Offline no chequea ni siquiera forzado.
    env.setOffline(true);
    const offlineRes = await env.ctx.checkForAppUpdate({ force: true });
    assert.equal(offlineRes, false);
    assert.equal(env.getUpdateCalls(), 2);
});
