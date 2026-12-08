import { test, expect } from '@playwright/test';
import { bootApp, dismissLocationPrompt, trackPageErrors, BUS_CLUSTERS, MAIN_BUS_CHIPS } from './helpers.mjs';

const streetTileRequests = mock => mock.count(item => item.tile && item.pathname.includes('World_Street_Map'));
const darkGrayTileRequests = mock => mock.count(item => item.tile && item.pathname.includes('World_Dark_Gray'));
const themeRadio = (page, name) => page.locator('#app-menu').getByRole('menuitemradio', { name });
const tilePaneFilter = page => page.locator('.leaflet-tile-pane').evaluate(el => getComputedStyle(el).filter);

test.describe('tema del mapa', () => {
    test('Automático con sistema claro usa el mapa claro; Oscuro aplica filtro oscuro sobre World_Street_Map y se recuerda', async ({ page }) => {
        const errors = trackPageErrors(page);
        const mock = await bootApp(page);
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'light');
        await expect(page.locator('html')).not.toHaveAttribute('data-map-dark-filter', 'true');
        expect(await tilePaneFilter(page)).toBe('none');
        expect(darkGrayTileRequests(mock)).toBe(0);

        await page.locator('#app-menu-btn').click();
        await expect(page.locator('#app-menu').getByRole('group', { name: 'Apariencia del mapa' })).toBeVisible();
        await expect(themeRadio(page, 'Automático')).toHaveAttribute('aria-checked', 'true');
        await themeRadio(page, 'Oscuro').click();
        await expect(page.locator('#app-menu')).toBeHidden();
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'dark');
        await expect(page.locator('html')).toHaveAttribute('data-map-dark-filter', 'true');
        expect(await tilePaneFilter(page)).toContain('invert(');
        expect(darkGrayTileRequests(mock)).toBe(0);
        await expect.poll(() => streetTileRequests(mock)).toBeGreaterThan(0);
        await expect(page.locator('.leaflet-control-attribution')).toContainText('Esri, HERE, Garmin');
        // Marcadores y burbujas siguen ahí sobre el fondo oscuro.
        await expect(page.locator(MAIN_BUS_CHIPS).first()).toBeVisible();
        await page.evaluate(() => map.setZoom(13, { animate: false }));
        await expect(page.locator(BUS_CLUSTERS).first()).toBeVisible();
        // En oscuro se mantienen las teselas con calles completas hasta z18+ (sin tope de z16).
        await page.evaluate(() => map.setZoom(18, { animate: false }));
        await expect.poll(() => {
            const zooms = mock.requests
                .filter(item => item.tile && item.pathname.includes('World_Street_Map'))
                .map(item => Number(item.pathname.match(/tile\/(\d+)\//)?.[1]));
            return Math.max(0, ...zooms);
        }).toBeGreaterThanOrEqual(18);

        await page.goto('./');
        await dismissLocationPrompt(page);
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'dark');
        await expect(page.locator('html')).toHaveAttribute('data-map-dark-filter', 'true');
        await page.locator('#app-menu-btn').click();
        await expect(themeRadio(page, 'Oscuro')).toHaveAttribute('aria-checked', 'true');
        await expect(themeRadio(page, 'Automático')).toHaveAttribute('aria-checked', 'false');
        await themeRadio(page, 'Claro').click();
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'light');
        await expect(page.locator('html')).not.toHaveAttribute('data-map-dark-filter', 'true');
        expect(await tilePaneFilter(page)).toBe('none');
        expect(errors).toEqual([]);
    });

    test('Automático sigue prefers-color-scheme: dark', async ({ page }) => {
        await page.emulateMedia({ colorScheme: 'dark' });
        const mock = await bootApp(page);
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'dark');
        await expect(page.locator('html')).toHaveAttribute('data-map-dark-filter', 'true');
        await expect.poll(() => streetTileRequests(mock)).toBeGreaterThan(0);
        expect(darkGrayTileRequests(mock)).toBe(0);
        await page.emulateMedia({ colorScheme: 'light' });
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'light');
        await expect(page.locator('html')).not.toHaveAttribute('data-map-dark-filter', 'true');
    });

    test('las opciones del mapa se recorren con flechas en el menú', async ({ page, isMobile }) => {
        test.skip(isMobile, 'Navegación por teclado: solo desktop');
        await bootApp(page);
        await page.locator('#app-menu-btn').focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Home');
        let found = false;
        for (let index = 0; index < 8 && !found; index += 1) {
            await page.keyboard.press('ArrowDown');
            found = await themeRadio(page, 'Oscuro').evaluate(el => el === document.activeElement);
        }
        expect(found).toBe(true);
        await page.keyboard.press('Enter');
        await expect(page.locator('html')).toHaveAttribute('data-map-theme', 'dark');
        await expect(page.locator('#app-menu-btn')).toBeFocused();
    });
});
