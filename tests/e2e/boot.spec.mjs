import { test, expect } from '@playwright/test';
import { bootApp, trackPageErrors, dismissLocationPrompt, CONSENT_KEY, MAIN_BUS_CHIPS } from './helpers.mjs';

test('arranca limpio estilo Google Maps: mapa 100% libre, barra flotante y sin colectivos amontonados', async ({ page }) => {
    const errors = trackPageErrors(page);
    const mock = await bootApp(page, { waitForBuses: false, zoom: null });

    await expect(page.locator('#status-dot')).toHaveAttribute('data-status', 'LIVE');
    await expect(page.locator('#status-text')).toHaveText('EN VIVO');
    await expect(page.locator('#top-shell')).toBeVisible();
    await expect(page.locator('#search')).toBeVisible();
    await expect(page.locator('#action-directions')).toBeVisible();
    await expect(page.locator('#quick-chips')).toBeVisible();
    await expect(page.locator('#app-sheet')).toHaveAttribute('data-view', 'main');
    await expect(page.locator('#app-sheet')).toBeHidden();
    await expect(page.locator('#directions-panel')).not.toHaveClass(/is-open/);
    expect(await page.locator(MAIN_BUS_CHIPS).count()).toBe(0);
    // Arranque enfocado y liviano: no dispara peticiones innecesarias de colectivos en vivo hasta que se pide.
    expect(mock.count('/colectivos/vehiclePositionsKV')).toBe(0);
    expect(mock.count('/colectivos/vehiclePositionsSimple')).toBe(0);
    // Fuente autoalojada: nada de Google Fonts.
    const fontFaces = await page.evaluate(() => Array.from(document.fonts).map(font => font.family));
    expect(fontFaces.some(family => family.includes('Outfit'))).toBe(true);
    expect(errors).toEqual([]);
});

test('no pide fuentes ni scripts a terceros salvo tiles', async ({ page }) => {
    const external = [];
    page.on('request', request => {
        const url = new URL(request.url());
        if (url.hostname !== '127.0.0.1') external.push(url.hostname);
    });
    await bootApp(page);
    const unexpected = external.filter(host => !['transporte-be.papamasro.workers.dev', 'server.arcgisonline.com', 'services.arcgisonline.com'].includes(host));
    expect(unexpected).toEqual([]);
});

test.describe('consentimiento de estadísticas', () => {
    test('no muestra el banner al arrancar y permite aceptar desde el menú', async ({ page }) => {
        const mock = await bootApp(page, { consent: null, dismissLocation: false, waitForBuses: false });
        const banner = page.locator('#consent-banner');
        await expect(banner).toBeHidden();
        expect(mock.count('/gtag')).toBe(0);

        await dismissLocationPrompt(page);
        await page.locator('#app-menu-btn').click();
        await page.locator('#consent-settings-btn').click();
        await expect(banner).toBeVisible();

        await page.locator('#consent-accept').click();
        await expect(banner).toBeHidden();
        await expect.poll(() => mock.count('/gtag')).toBe(1);
        const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).value, CONSENT_KEY);
        expect(stored).toBe('granted');

        await page.reload();
        await expect(page.locator('#consent-banner')).toBeHidden();
    });

    test('rechazar desde el menú no carga GA', async ({ page }) => {
        const mock = await bootApp(page, { consent: null, dismissLocation: false, waitForBuses: false });
        await dismissLocationPrompt(page);
        await page.locator('#app-menu-btn').click();
        await page.locator('#consent-settings-btn').click();
        await page.locator('#consent-reject').click();
        await expect(page.locator('#consent-banner')).toBeHidden();
        await page.waitForTimeout(300);
        expect(mock.count('/gtag')).toBe(0);
        const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).value, CONSENT_KEY);
        expect(stored).toBe('denied');
    });
});

test.describe('modal de ubicación (modo explorar)', () => {
    test('"Cambiar ubicación" desde el modo explorar abre la tarjeta y permite marcar/confirmar', async ({ page }) => {
        const errors = trackPageErrors(page);
        await bootApp(page, { waitForBuses: false });
        await page.locator('#app-menu-btn').click();
        await page.locator('#action-relocate').click();
        const overlay = page.locator('#location-prompt-overlay');
        await expect(overlay).not.toHaveClass(/hidden/);
        await expect(page.locator('#location-prompt-title')).toHaveText('Cambiar tu ubicación');
        await expect(page.locator('.location-pick-marker')).toHaveCount(1);
        await expect(page.locator('#location-prompt-confirm')).toBeEnabled();

        // Abrir dos veces no rompe nada.
        await page.evaluate(() => startRelocateUser());
        await expect(page.locator('.location-pick-marker')).toHaveCount(1);

        await page.locator('#location-prompt-confirm').click();
        await expect(overlay).toHaveClass(/hidden/);
        await expect(page.locator('.location-pick-marker')).toHaveCount(0);
        await expect(page.locator('.user-location-icon')).toHaveCount(1);
        expect(await page.evaluate(() => Number.isFinite(globalThis.cache.userLocation?.lat))).toBe(true);
        // Confirmar ubicación exacta abre automáticamente "Cerca tuyo" para mostrar qué hay alrededor.
        await expect(page.locator('#nearby-panel')).toHaveClass(/is-open/, { timeout: 8000 });
        expect(errors).toEqual([]);
    });

    test('atrapa el foco con Tab y Escape lo cierra', async ({ page, isMobile }) => {
        test.skip(isMobile, 'Navegación por teclado: solo desktop');
        await bootApp(page, { waitForBuses: false });
        await page.locator('#app-menu-btn').click();
        await page.locator('#action-relocate').click();
        await expect(page.locator('#location-prompt-overlay')).not.toHaveClass(/hidden/);

        const insideModal = () => page.evaluate(() => document.getElementById('location-prompt-modal').contains(document.activeElement));
        for (let index = 0; index < 6; index += 1) {
            await page.keyboard.press('Tab');
            expect(await insideModal()).toBe(true);
        }
        for (let index = 0; index < 3; index += 1) {
            await page.keyboard.press('Shift+Tab');
            expect(await insideModal()).toBe(true);
        }
        await page.keyboard.press('Escape');
        await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
    });
});

test.describe('ubicación silenciosa al arrancar con GPS preciso', () => {
    test.use({ geolocation: { latitude: -34.6037, longitude: -58.3816 }, permissions: ['geolocation'] });

    test('ubica el punto azul sin tapar el mapa con modales y al abrir Cómo llegar precarga origen', async ({ page }) => {
        await page.route('https://photon.komoot.io/**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ features: [] })
        }));
        await bootApp(page, { waitForBuses: false, zoom: null });
        await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
        await expect(page.locator('.user-location-icon')).toHaveCount(1, { timeout: 8000 });
        // Con GPS preciso, muestra automáticamente lo que hay cerca.
        await expect(page.locator('#nearby-panel')).toHaveClass(/is-open/, { timeout: 8000 });

        // Al abrir Cómo llegar, toma la ubicación detectada como salida A automáticamente.
        await page.locator('#action-directions').click();
        await expect(page.locator('#directions-top-bar')).toBeVisible();
        await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
        await expect(page.locator('.directions-pin-origin')).toHaveCount(1, { timeout: 8000 });
    });
});

test.describe('centrado automático del mapa al arrancar según ubicación', () => {
    test.use({ geolocation: { latitude: -34.578, longitude: -58.425 }, permissions: ['geolocation'] });

    test('centra el mapa en la ubicación GPS precisa fuera del Obelisco', async ({ page }) => {
        const errors = trackPageErrors(page);
        await bootApp(page, { waitForBuses: false, zoom: null });
        await expect(page.locator('.user-location-icon')).toHaveCount(1, { timeout: 8000 });
        await expect.poll(async () => {
            const center = await page.evaluate(() => {
                const c = map.getCenter();
                return { lat: c.lat, lng: c.lng };
            });
            return Math.hypot(center.lat - (-34.578), center.lng - (-58.425));
        }, { timeout: 8000 }).toBeLessThan(0.01);
        expect(errors).toEqual([]);
    });
});

test('ubicación aproximada en escritorio (> 250 m) centra la zona sin guardarla en localStorage', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'geolocation', {
            configurable: true,
            value: {
                watchPosition(onPos) {
                    setTimeout(() => onPos({ coords: { latitude: -34.5602, longitude: -58.4701, accuracy: 1500 } }), 30);
                    return 1;
                },
                clearWatch() {}
            }
        });
    });
    await bootApp(page, { waitForBuses: false, zoom: null });
    await expect.poll(async () => {
        const center = await page.evaluate(() => {
            const c = map.getCenter();
            return { lat: c.lat, lng: c.lng };
        });
        return Math.hypot(center.lat - (-34.5602), center.lng - (-58.4701));
    }, { timeout: 8000 }).toBeLessThan(0.015);
    const stored = await page.evaluate(() => localStorage.getItem('radaramba.user-location-v1'));
    expect(stored).toBeNull();
    // Muestra el punto aproximado arrastrable y el cartel guía; al arrastrarlo guarda la ubicación exacta.
    const approxIcon = page.locator('.user-approx-location-icon');
    await expect(approxIcon).toHaveCount(1, { timeout: 6000 });
    await expect(page.locator('.user-approx-hint')).toContainText(/arrastrá a tu ubicación/i);

    // Antes de confirmar la ubicación exacta, Cerca tuyo no se abre con el punto aproximado.
    await expect(page.locator('#nearby-panel')).not.toHaveClass(/is-open/);

    const box = await approxIcon.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 45, box.y + box.height / 2 + 30, { steps: 6 });
    await page.mouse.up();

    await expect(page.locator('.user-location-icon')).toHaveCount(1, { timeout: 6000 });
    await expect(page.locator('.user-approx-location-icon')).toHaveCount(0);
    await expect(page.locator('#nearby-panel')).toHaveClass(/is-open/, { timeout: 8000 });
    const savedAfterDrag = await page.evaluate(() => JSON.parse(localStorage.getItem('radaramba.user-location-v1') || 'null'));
    expect(Number.isFinite(savedAfterDrag?.lat)).toBe(true);
    expect(Number.isFinite(savedAfterDrag?.lon)).toBe(true);
    expect(errors).toEqual([]);
});
