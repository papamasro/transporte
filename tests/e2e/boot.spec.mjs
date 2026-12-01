import { test, expect } from '@playwright/test';
import { bootApp, trackPageErrors, dismissLocationPrompt, CONSENT_KEY, MAIN_BUS_CHIPS } from './helpers.mjs';

test('arranca sin errores de consola, con colectivos y estado en vivo', async ({ page }) => {
    const errors = trackPageErrors(page);
    const mock = await bootApp(page);

    await expect(page.locator('#status-dot')).toHaveAttribute('data-status', 'LIVE');
    await expect(page.locator('#status-text')).toHaveText('EN VIVO');
    await expect(page.locator('#unit-count')).toHaveText(/^\d[\d.]* en vista$/);
    await expect(page.locator('#last-update')).toHaveText(/recién|hace \d+ s/);
    expect(await page.locator(MAIN_BUS_CHIPS).count()).toBeGreaterThan(50);
    // Primera carga: la ruta KV (trae el snapshot previo para animar); nada más de colectivos.
    expect(mock.count('/colectivos/vehiclePositionsKV')).toBe(1);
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

test.describe('modal de ubicación', () => {
    test('"Omitir por ahora" cierra el modal y deja el mapa usable', async ({ page }) => {
        await bootApp(page, { dismissLocation: false, waitForBuses: false });
        const overlay = page.locator('#location-prompt-overlay');
        await expect(overlay).not.toHaveClass(/hidden/);
        await page.locator('#location-prompt-dismiss').click();
        await expect(overlay).toHaveClass(/hidden/);
        await expect(page.locator(MAIN_BUS_CHIPS).first()).toBeVisible();
    });

    test('atrapa el foco con Tab y Escape lo cierra', async ({ page, isMobile }) => {
        test.skip(isMobile, 'Navegación por teclado: solo desktop');
        await bootApp(page, { dismissLocation: false, waitForBuses: false });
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

    // Punto libre del mapa: debajo de la tarjeta y por encima de la hoja (mobile) / a la derecha del panel.
    async function clickFreeMapPoint(page) {
        const point = await page.evaluate(() => {
            const card = document.getElementById('location-prompt-modal').getBoundingClientRect();
            const sheet = document.getElementById('app-sheet').getBoundingClientRect();
            const mobile = matchMedia('(max-width: 767px)').matches;
            const bottom = mobile ? sheet.top : window.innerHeight;
            const left = mobile ? 0 : sheet.right;
            return { x: Math.round((left + window.innerWidth) / 2), y: Math.round((card.bottom + bottom) / 2) };
        });
        // Aunque haya un colectivo justo ahí, mientras se marca la ubicación el toque llega al mapa.
        await page.mouse.click(point.x, point.y);
    }

    test('aparece al instante; tocar el mapa pone el pin y Confirmar guarda la ubicación', async ({ page }) => {
        const errors = trackPageErrors(page);
        await bootApp(page, { dismissLocation: false, waitForBuses: false });
        const overlay = page.locator('#location-prompt-overlay');
        await expect(overlay).not.toHaveClass(/hidden/);
        await expect(page.locator('#location-prompt-confirm')).toBeDisabled();

        await clickFreeMapPoint(page);
        await expect(page.locator('.location-pick-marker')).toHaveCount(1);
        await expect(page.locator('#location-prompt-confirm')).toBeEnabled();
        await expect(page.locator('#location-prompt-coords')).toBeVisible();
        await expect(page.locator('#location-prompt-modal')).toHaveAttribute('data-state', 'picked');

        // Botones siguen vivos tras el error de GPS (sin permiso en el test).
        await page.locator('#location-prompt-gps').click();
        await expect(page.locator('#location-prompt-gps')).toHaveAttribute('aria-busy', 'false');

        await page.locator('#location-prompt-confirm').click();
        await expect(overlay).toHaveClass(/hidden/);
        await expect(page.locator('.location-pick-marker')).toHaveCount(0);
        await expect(page.locator('.user-location-icon')).toHaveCount(1);
        expect(await page.evaluate(() => Number.isFinite(globalThis.cache.userLocation?.lat))).toBe(true);
        expect(await page.evaluate(() => document.body.classList.contains('is-picking-location'))).toBe(false);
        expect(errors).toEqual([]);
    });

    test('"Cambiar ubicación" reabre la tarjeta con el pin listo para confirmar', async ({ page }) => {
        await bootApp(page, { waitForBuses: false });
        await page.locator('#map-relocate-fab').click();
        const overlay = page.locator('#location-prompt-overlay');
        await expect(overlay).not.toHaveClass(/hidden/);
        await expect(page.locator('#location-prompt-title')).toHaveText('Cambiar tu ubicación');
        await expect(page.locator('.location-pick-marker')).toHaveCount(1);
        await expect(page.locator('#location-prompt-confirm')).toBeEnabled();
        // Abrir dos veces no rompe nada.
        await page.evaluate(() => startRelocateUser());
        await expect(page.locator('.location-pick-marker')).toHaveCount(1);
        await page.locator('#location-prompt-close').click();
        await expect(overlay).toHaveClass(/hidden/);
        await expect(page.locator('.location-pick-marker')).toHaveCount(0);
    });
});

test.describe('modal de ubicación con GPS', () => {
    test.use({ geolocation: { latitude: -34.6037, longitude: -58.3816 }, permissions: ['geolocation'] });

    test('el GPS automático pone el pin y "Reintentar GPS" sigue funcionando', async ({ page }) => {
        await bootApp(page, { dismissLocation: false, waitForBuses: false });
        await expect(page.locator('#location-prompt-overlay')).not.toHaveClass(/hidden/);
        await expect(page.locator('#location-prompt-confirm')).toBeEnabled();
        await expect(page.locator('#location-prompt-gps-label')).toHaveText('Reintentar GPS');
        await page.locator('#location-prompt-gps').click();
        await expect(page.locator('#location-prompt-gps')).toHaveAttribute('aria-busy', 'false');
        await expect(page.locator('#location-prompt-text')).toHaveAttribute('data-tone', 'success');
        await page.locator('#location-prompt-confirm').click();
        await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
    });
});
