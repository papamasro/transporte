import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from './load-scripts.mjs';

function loadUi({ ua = '', maxTouchPoints = 0, standalone = false, displayModeStandalone = false, referrer = '' } = {}) {
    const listeners = {};
    const ctx = loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        location: { protocol: 'https:', href: 'https://papamasro.github.io/transporte/' },
        navigator: { userAgent: ua, maxTouchPoints, standalone },
        document: {
            referrer,
            getElementById: () => null
        },
        addEventListener(type, fn) {
            (listeners[type] ||= []).push(fn);
        },
        matchMedia: query => ({
            matches: displayModeStandalone && query === '(display-mode: standalone)'
        })
    });
    return { ctx, listeners };
}

test('detectInstallEnvironment distingue Safari, Chrome y navegadores in-app en iPhone', () => {
    const { ctx } = loadUi();

    const safari = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1'
    });
    assert.deepEqual({ ...safari }, { platform: 'ios', browser: 'safari', inApp: null, isStandalone: false });
    const safariGuide = ctx.buildInstallGuide(safari);
    assert.match(safariGuide.subtitle, /Safari/);
    assert.match(safariGuide.steps[1].html, /Deslizá hacia abajo/);
    assert.equal(safariGuide.showCopyLink, true);
    assert.ok(safariGuide.visualHtml && safariGuide.visualHtml.includes('ig-safari-mock'));
    assert.ok(Array.isArray(safariGuide.troubleshoot) && safariGuide.troubleshoot.length >= 2);
    assert.match(safariGuide.troubleshoot[0], /WhatsApp/i);

    const chromeIos = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/132.0.0.0 Mobile/15E148 Safari/604.1'
    });
    assert.deepEqual({ ...chromeIos }, { platform: 'ios', browser: 'chrome', inApp: null, isStandalone: false });
    const chromeGuide = ctx.buildInstallGuide(chromeIos);
    assert.match(chromeGuide.callout, /arriba a la derecha/i);
    assert.equal(chromeGuide.showCopyLink, true);

    const igIos = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22D60 Instagram 365.0'
    });
    assert.equal(igIos.platform, 'ios');
    assert.equal(igIos.inApp?.id, 'instagram');
    const igGuide = ctx.buildInstallGuide(igIos);
    assert.match(igGuide.callout, /Instagram/);
    assert.match(igGuide.callout, /Safari/);
    assert.equal(igGuide.showCopyLink, true);

    // WebView genérico de iOS (p. ej. WhatsApp / Telegram sin "Safari/" en el UA).
    const webviewIos = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
    });
    assert.equal(webviewIos.platform, 'ios');
    assert.equal(webviewIos.inApp?.id, 'webview');
    assert.equal(ctx.buildInstallGuide(webviewIos).showCopyLink, true);

    // iPadOS 13+ que se presenta como Macintosh con touch.
    const ipad = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
        maxTouchPoints: 5
    });
    assert.equal(ipad.platform, 'ios');
    assert.equal(ipad.browser, 'safari');
});

test('detectInstallEnvironment distingue Chrome, Samsung, Firefox y WebView in-app en Android', () => {
    const { ctx } = loadUi();

    const chromeAndroid = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
    });
    assert.deepEqual({ ...chromeAndroid }, { platform: 'android', browser: 'chrome', inApp: null, isStandalone: false });
    assert.match(ctx.buildInstallGuide(chromeAndroid).steps[1].html, /Instalar app/);

    const samsung = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36'
    });
    assert.equal(samsung.platform, 'android');
    assert.equal(samsung.browser, 'samsung');
    assert.match(ctx.buildInstallGuide(samsung).subtitle, /Samsung Internet/);

    const firefox = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0'
    });
    assert.equal(firefox.platform, 'android');
    assert.equal(firefox.browser, 'firefox');
    assert.match(ctx.buildInstallGuide(firefox).subtitle, /Firefox/);

    const webviewAndroid = ctx.detectInstallEnvironment({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36'
    });
    assert.equal(webviewAndroid.platform, 'android');
    assert.equal(webviewAndroid.inApp?.id, 'webview');
    const webviewGuide = ctx.buildInstallGuide(webviewAndroid);
    assert.match(webviewGuide.callout, /Chrome/);
    assert.equal(webviewGuide.showCopyLink, true);
});

test('beforeinstallprompt se captura temprano y cancelar no deshabilita el botón', async () => {
    const btn = { disabled: false, title: '', classList: { toggle() {} } };
    const label = { innerText: '' };
    const listeners = {};
    let openedGuide = null;

    const ctx = loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        location: { protocol: 'https:', href: 'https://papamasro.github.io/transporte/' },
        navigator: {
            userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
        },
        document: {
            referrer: '',
            getElementById(id) {
                if (id === 'install-app-btn') return btn;
                if (id === 'install-app-label') return label;
                return null;
            }
        },
        addEventListener(type, fn) {
            (listeners[type] ||= []).push(fn);
        },
        matchMedia: () => ({ matches: false }),
        alert(msg) { openedGuide = msg; }
    });

    // Evento disparado antes de setupInstallPrompt() (típico cuando el SW ya controla la página).
    let prevented = false;
    let prompted = false;
    assert.equal(listeners.beforeinstallprompt?.length, 1);
    listeners.beforeinstallprompt[0]({
        preventDefault() { prevented = true; },
        async prompt() { prompted = true; },
        userChoice: Promise.resolve({ outcome: 'dismissed' })
    });
    assert.equal(prevented, true);

    ctx.setupInstallPrompt();
    assert.equal(btn.disabled, false);

    // Primer clic dispara prompt nativo y el usuario cancela: el botón NO debe quedar deshabilitado.
    await ctx.installApp();
    assert.equal(prompted, true);
    assert.equal(btn.disabled, false);

    // Segundo clic abre la guía manual de Android en vez de quedar bloqueado.
    await ctx.installApp();
    assert.match(openedGuide || '', /Instalar app/);
});

test('install-banner se muestra en iPhone no instalado y se oculta al descartar o en standalone', () => {
    const store = new Map();
    const banner = { hidden: true };
    const titleEl = { textContent: '' };
    const subEl = { textContent: '' };
    const ctaEl = { textContent: '' };

    const ctx = loadScripts(['js/app/ui.js'], {
        setTimeout,
        clearTimeout,
        location: { protocol: 'https:', href: 'https://papamasro.github.io/transporte/' },
        navigator: {
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
            standalone: false
        },
        localStorage: {
            getItem: k => store.get(k) ?? null,
            setItem: (k, v) => store.set(k, String(v))
        },
        document: {
            referrer: '',
            getElementById(id) {
                if (id === 'install-banner') return banner;
                if (id === 'install-banner-title') return titleEl;
                if (id === 'install-banner-sub') return subEl;
                if (id === 'install-banner-cta') return ctaEl;
                return null;
            }
        },
        addEventListener() {},
        matchMedia: () => ({ matches: false })
    });

    ctx.updateInstallBanner();
    assert.equal(banner.hidden, false);
    assert.match(titleEl.textContent, /iPhone/);
    assert.equal(ctaEl.textContent, 'Ver cómo');

    // Al descartarlo, se oculta y persiste en localStorage
    ctx.dismissInstallBanner();
    assert.equal(banner.hidden, true);
    ctx.updateInstallBanner();
    assert.equal(banner.hidden, true);

    // En modo standalone nunca se muestra
    store.clear();
    ctx.updateInstallBanner({ platform: 'ios', browser: 'safari', inApp: null, isStandalone: true });
    assert.equal(banner.hidden, true);
});
