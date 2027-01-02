import { test, expect } from '@playwright/test';
import { bootApp, trackPageErrors } from './helpers.mjs';

const sheetState = page => page.locator('#app-sheet').getAttribute('data-sheet-state');
const rectOf = (page, selector) => page.locator(selector).first().evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
});
// La hoja se mueve con una transición de transform: se espera a que quede quieta.
const sheetTop = page => page.evaluate(() => new Promise(resolve => {
    const sheet = document.getElementById('app-sheet');
    let last = Number.NaN;
    const check = () => {
        const top = sheet.getBoundingClientRect().top;
        if (Math.abs(top - last) < 0.5) resolve(top);
        else { last = top; setTimeout(check, 80); }
    };
    check();
}));

test.describe('hoja inferior y barra flotante (mobile)', () => {
    test.beforeEach(({}, testInfo) => {
        test.skip(testInfo.project.name !== 'mobile', 'solo en mobile');
    });

    test('explorar deja el mapa 100% libre y al abrir Alertas la hoja funciona con asa y teclado', async ({ page }) => {
        const errors = trackPageErrors(page);
        await bootApp(page);

        // En explorar no hay hoja ni modal tapando el mapa.
        await expect(page.locator('#app-sheet')).toHaveAttribute('data-view', 'main');
        await expect(page.locator('#app-sheet')).toBeHidden();
        await expect(page.locator('#top-shell')).toBeVisible();
        await expect(page.locator('#search')).toBeInViewport();
        await expect(page.locator('#action-directions')).toBeInViewport();

        // Al abrir un panel secundario aparece la hoja inferior arrastrable.
        await page.locator('#action-alerts').click();
        await expect(page.locator('#app-sheet')).toHaveAttribute('data-view', 'alerts');
        await expect(page.locator('#alerts-panel')).toHaveClass(/is-open/);
        const handle = page.locator('#panel-toggle');
        await expect(handle).toBeVisible();
        await expect(handle).toHaveAttribute('aria-controls', 'sheet-body');
        await expect(handle).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator('#sheet-body')).not.toHaveAttribute('inert', '');

        await handle.focus();
        await page.keyboard.press('Home');
        expect(await sheetState(page)).toBe('full');
        await page.keyboard.press('ArrowDown');
        expect(await sheetState(page)).toBe('half');
        await page.keyboard.press('End');
        expect(await sheetState(page)).toBe('peek');
        await expect(handle).toHaveAttribute('aria-expanded', 'false');
        await expect(page.locator('#sheet-body')).toHaveAttribute('inert', '');

        await handle.click();
        expect(await sheetState(page)).toBe('half');
        await expect(handle).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator('#sheet-body')).not.toHaveAttribute('inert', '');
        expect(errors).toEqual([]);
    });

    test('arrastrar el asa cambia de estado y un toque no queda como arrastre', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        await page.evaluate(() => setSheetState('peek'));
        await sheetTop(page);

        const handle = await rectOf(page, '#panel-toggle');
        const x = handle.left + handle.width / 2;
        const y = handle.top + handle.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let step = 1; step <= 10; step += 1) await page.mouse.move(x, y - step * 60);
        await page.mouse.up();
        await expect.poll(() => sheetState(page)).not.toBe('peek');
        await expect(page.locator('#panel-toggle')).toHaveAttribute('aria-expanded', 'true');
        await sheetTop(page);

        const expanded = await rectOf(page, '#panel-toggle');
        await page.mouse.move(x, expanded.top + expanded.height / 2);
        await page.mouse.down();
        for (let step = 1; step <= 10; step += 1) await page.mouse.move(x, expanded.top + step * 80);
        await page.mouse.up();
        await expect.poll(() => sheetState(page)).toBe('peek');
    });

    test('arrastre táctil hacia arriba abre la hoja completa', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        await page.evaluate(() => setSheetState('peek'));
        await sheetTop(page);

        const handle = await rectOf(page, '#panel-toggle');
        const x = handle.left + handle.width / 2;
        const y = handle.top + handle.height / 2;
        const cdp = await page.context().newCDPSession(page);
        const touch = (type, pointY) => cdp.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' ? [] : [{ x, y: pointY, id: 1 }]
        });
        await touch('touchStart', y);
        for (let step = 1; step <= 12; step += 1) await touch('touchMove', y - step * 55);
        await touch('touchEnd', y - 660);
        await expect.poll(() => sheetState(page)).toBe('full');
        await expect(page.locator('#sheet-body')).not.toHaveAttribute('inert', '');
    });

    test('zoom, atribución y botón de ubicación quedan sobre la hoja', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        for (const state of ['peek', 'half']) {
            await page.evaluate(value => setSheetState(value), state);
            const top = await sheetTop(page);
            for (const selector of ['.leaflet-control-zoom', '.leaflet-control-attribution', '#map-locate-fab']) {
                const rect = await rectOf(page, selector);
                expect(rect.bottom, `${selector} en ${state}`).toBeLessThanOrEqual(top + 2);
                expect(rect.height).toBeGreaterThan(0);
            }
        }
        // Botones de zoom táctiles: al menos 44 px.
        const zoomIn = await rectOf(page, '.leaflet-control-zoom-in');
        expect(zoomIn.height).toBeGreaterThanOrEqual(44);
    });

    test('alertas se abre en la hoja y Volver regresa a explorar enfocando el chip', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        await expect(page.locator('#alerts-panel')).toHaveClass(/is-open/);
        await expect(page.locator('#alerts-back')).toBeFocused();
        await expect(page.locator('#alerts-back')).toBeInViewport();
        expect(await page.locator('#app-sheet').getAttribute('data-view')).toBe('alerts');
        await page.keyboard.press('Enter');
        await expect(page.locator('#alerts-panel')).not.toHaveClass(/is-open/);
        await expect(page.locator('#action-alerts')).toBeFocused();
        expect(await page.locator('#app-sheet').getAttribute('data-view')).toBe('main');
        await expect(page.locator('#app-sheet')).toBeHidden();
    });
});

test.describe('barra flotante y panel acoplado (desktop)', () => {
    test.beforeEach(({}, testInfo) => {
        test.skip(testInfo.project.name !== 'desktop', 'solo en desktop');
    });

    test('barra flotante y chips arriba, mapa 100% pantalla y panel lateral al abrir Alertas', async ({ page }) => {
        await bootApp(page);
        const searchCard = await rectOf(page, '#gmaps-search-card');
        const mapRect = await rectOf(page, '#map');
        const viewport = page.viewportSize();

        expect(searchCard.left).toBe(16);
        expect(searchCard.top).toBe(16);
        expect(searchCard.width).toBeGreaterThanOrEqual(360);
        expect(searchCard.width).toBeLessThanOrEqual(440);
        expect(mapRect.left).toBe(0);
        expect(Math.abs(mapRect.right - viewport.width)).toBeLessThanOrEqual(1);
        await expect(page.locator('#app-sheet')).toBeHidden();
        // Leaflet conoce el tamaño real del contenedor.
        const size = await page.evaluate(() => map.getSize());
        expect(Math.abs(size.x - mapRect.width)).toBeLessThanOrEqual(1);
        await expect(page.locator('#action-favorites')).toBeVisible();
        await expect(page.locator('#panel-toggle')).toBeHidden();
        await expect(page.locator('#action-directions')).toBeVisible();
        await expect(page.locator('#action-nearby')).toBeVisible();

        // Al abrir Alertas, #app-sheet aparece acoplado a la izquierda debajo de la barra de búsqueda.
        await page.locator('#action-alerts').click();
        await expect(page.locator('#app-sheet')).toBeVisible();
        const sheet = await rectOf(page, '#app-sheet');
        expect(sheet.left).toBe(16);
        expect(sheet.top).toBeGreaterThanOrEqual(searchCard.bottom);
        expect(sheet.width).toBeGreaterThanOrEqual(380);
        expect(sheet.width).toBeLessThanOrEqual(440);
        expect(sheet.bottom).toBeLessThanOrEqual(viewport.height - 14);
    });

    test('al cambiar entre móvil y escritorio el mapa conserva el ancho esperado', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        await page.setViewportSize({ width: 600, height: 800 });
        await expect.poll(() => page.evaluate(() => map.getSize().x)).toBe(600);
        await expect(page.locator('#panel-toggle')).toBeVisible();
        await page.setViewportSize({ width: 1440, height: 900 });
        await expect.poll(() => page.evaluate(() => map.getSize().x)).toBe(1440);
        await expect(page.locator('#panel-toggle')).toBeHidden();
    });

    test('si el panel supera el alto disponible, conserva el tamaño máximo y permite scroll', async ({ page }) => {
        await bootApp(page);
        await page.locator('#action-alerts').click();
        await expect(page.locator('#alerts-container .alert-card').first()).toBeVisible();
        await page.setViewportSize({ width: 1024, height: 280 });
        const sheet = await rectOf(page, '#app-sheet');
        const body = await page.locator('#sheet-body').evaluate(element => ({
            scrollHeight: element.scrollHeight,
            clientHeight: element.clientHeight
        }));
        expect(sheet.bottom).toBeLessThanOrEqual(266);
        expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    });
});

test.describe('navegación principal', () => {
    test('muestra buscador universal, botón Cómo llegar, chips de capas y controles del mapa', async ({ page }) => {
        await bootApp(page);

        await expect(page.locator('#search')).toBeVisible();
        await expect(page.locator('#action-directions')).toBeVisible();
        await expect(page.locator('#action-nearby')).toContainText('Cerca');
        await expect(page.locator('#action-favorites')).toContainText('Guardados');
        await expect(page.locator('#action-alerts')).toHaveAttribute('aria-label', 'Alertas del servicio');

        // Capas de transporte agrupadas en el botón desplegable #map-layers-btn
        await expect(page.locator('#map-layers-btn')).toBeVisible();
        await expect(page.locator('#map-layers-popover')).toBeHidden();
        await page.locator('#map-layers-btn').click();
        await expect(page.locator('#map-layers-popover')).toBeVisible();
        await expect(page.locator('#t-bus')).toBeVisible();
        await expect(page.locator('#t-subte')).toBeVisible();
        await expect(page.locator('#t-train')).toBeVisible();
        await expect(page.locator('#t-bike')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#map-layers-popover')).toBeHidden();

        await expect(page.locator('#map-locate-fab')).toHaveAttribute('aria-label', 'Ir a mi ubicación');
        await expect(page.locator('#map-theme-fab')).toHaveCount(0);
        await expect(page.locator('#map-relocate-fab')).toHaveCount(0);

        await page.locator('#action-directions').click();
        await expect(page.locator('#directions-top-bar')).toBeVisible();
        await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
        await page.locator('#directions-back').click();
        await expect(page.locator('#directions-panel')).not.toHaveClass(/is-open/);
        await expect(page.locator('#top-shell')).toBeVisible();
    });
});

test.describe('menú "Más opciones"', () => {
    test('accesible con teclado: flechas, Escape y foco de vuelta', async ({ page }) => {
        await bootApp(page);
        const button = page.locator('#app-menu-btn');
        const menu = page.locator('#app-menu');
        await expect(button).toHaveAttribute('aria-haspopup', 'menu');
        await expect(button).toHaveAttribute('aria-expanded', 'false');
        await expect(menu).toBeHidden();

        await button.click();
        await expect(button).toHaveAttribute('aria-expanded', 'true');
        await expect(menu).toBeVisible();
        await expect(page.locator('#install-app-btn')).toBeFocused();
        await expect(menu.getByRole('menuitem', { name: /Actualizar/ })).toBeVisible();
        await expect(menu.getByRole('menuitem', { name: /Privacidad/ })).toBeVisible();
        // El menú entra completo en pantalla.
        const rect = await rectOf(page, '#app-menu');
        const viewport = page.viewportSize();
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(viewport.height);

        await page.keyboard.press('End');
        await expect(page.locator('#consent-settings-btn')).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(page.locator('#install-app-btn')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
        await expect(button).toHaveAttribute('aria-expanded', 'false');
        await expect(button).toBeFocused();

        await page.keyboard.press('ArrowDown');
        await expect(menu).toBeVisible();
        await page.mouse.click(10, page.viewportSize().height - 20);
        await expect(menu).toBeHidden();
    });

    test('Actualizar pide datos y Privacidad abre el banner', async ({ page }) => {
        const mock = await bootApp(page);
        const busRequests = () => mock.count(item => item.pathname.startsWith('/colectivos/vehiclePositions'));
        const before = busRequests();
        await page.locator('#app-menu-btn').click();
        await page.locator('#action-refresh').click();
        await expect.poll(busRequests).toBeGreaterThan(before);
        await expect(page.locator('#app-menu')).toBeHidden();

        await page.locator('#app-menu-btn').click();
        await page.locator('#consent-settings-btn').click();
        await expect(page.locator('#consent-banner')).toBeVisible();
    });
});

test.describe('línea de estado', () => {
    test('cantidad en vista y antigüedad del dato; aria-live solo en el estado', async ({ page }) => {
        await bootApp(page);
        await expect(page.locator('#unit-count')).toHaveText(/^\d[\d.]* en vista$/);
        await expect(page.locator('#last-update')).toHaveText(/recién|hace \d+ s/);
        await expect(page.locator('#status-text')).toHaveAttribute('aria-live', /polite|assertive/);
        expect(await page.locator('#map-status').getAttribute('aria-live')).toBeNull();
        expect(await page.locator('#unit-count').getAttribute('aria-live')).toBeNull();

        // El texto relativo avanza solo (tick cada 5 s) sin esperar al próximo refresh.
        await page.evaluate(() => {
            setMapStatusUpdated(Date.now() - 57_000);
            // Que un refresh del polling no lo vuelva a "recién" durante la espera.
            globalThis.setMapStatusUpdated = () => {};
        });
        await expect(page.locator('#last-update')).toHaveText(/hace 5\d s/);
        await expect(page.locator('#last-update')).toHaveText('hace 1 min', { timeout: 8000 });
    });
});
