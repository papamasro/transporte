import { test, expect } from '@playwright/test';
import { bootApp, openSearchPanel, dismissLocationPrompt, trackPageErrors } from './helpers.mjs';

const FAVORITES_KEY = 'radaramba.favorites-v1';
const storedFavorites = page => page.evaluate(key => JSON.parse(localStorage.getItem(key) || 'null'), FAVORITES_KEY);

async function openSubteStationPopup(page, key) {
    await page.evaluate(async stationKey => {
        if (!activeTypes.subte) await toggleType('subte');
        const [routeId, stopId] = stationKey.split(':');
        const station = globalThis.cache.subteStatic.stations[stopId];
        map.setView(getVisibleMapCenter([station.lat, station.lon], 16), 16, { animate: false });
        renderMarkers({ force: true });
        markerStores.subteStations.get(`${routeId}:${stopId}`).openPopup();
    }, key);
    await expect(page.locator('.leaflet-popup-content')).toBeVisible();
}

test.describe('favoritos y viajes guardados', () => {
    test('guardar un viaje A -> B desde Cómo llegar, verlo en Guardados y reabrirlo tras recargar', async ({ page }) => {
        const errors = trackPageErrors(page);
        await page.route('https://routing.openstreetmap.de/**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'Ok', routes: [] })
        }));
        await bootApp(page, { waitForBuses: false });

        // Abrir Cómo llegar y cargar salida A + destino B
        await page.locator('#action-directions').click();
        await expect(page.locator('#directions-top-bar')).toBeVisible();
        await page.evaluate(async () => {
            directionsState.origin = { lat: -34.6037, lon: -58.3816, label: 'Obelisco, San Nicolás' };
            directionsState.destination = { lat: -34.595, lon: -58.401, label: 'Av. Santa Fe 2400, Recoleta' };
            renderDirectionsInputs();
            await calculateDirectionsRoutes();
        });
        await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });

        // Botón Guardar viaje visible y funcional
        const saveTripBtn = page.locator('#directions-save-trip-btn');
        await expect(saveTripBtn).toBeVisible();
        await expect(saveTripBtn).toHaveAttribute('aria-pressed', 'false');
        await saveTripBtn.click();
        await expect(saveTripBtn).toHaveAttribute('aria-pressed', 'true');
        await expect(saveTripBtn).toContainText('Guardado');
        await expect(page.locator('#toast-region')).toContainText('en favoritos');

        // Persiste en localStorage como kind: 'trip'
        const saved = (await storedFavorites(page)).items;
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ kind: 'trip', type: 'directions' });

        // Recargar la página: el badge del chip Guardados muestra 1 y el panel lista el viaje guardado
        await page.reload();
        await dismissLocationPrompt(page);
        await expect(page.locator('#favorites-count-badge')).toHaveText('1');
        await page.locator('#action-favorites').click();
        await expect(page.locator('#favorites-panel')).toHaveClass(/is-open/);
        const tripBtn = page.locator('#favorites-trips-list .favorite-item.is-trip [data-fav-open]').first();
        await expect(tripBtn).toBeVisible();
        await expect(tripBtn).toContainText('Obelisco');
        await expect(tripBtn).toContainText('Av. Santa Fe 2400');

        // Seleccionar el viaje guardado abre Cómo llegar y calcula las opciones automáticamente
        await tripBtn.click();
        await expect(page.locator('#favorites-panel')).not.toHaveClass(/is-open/);
        await expect(page.locator('#directions-top-bar')).toBeVisible();
        await expect(page.locator('#directions-origin')).toHaveValue(/Obelisco/);
        await expect(page.locator('#directions-dest')).toHaveValue(/Santa Fe 2400/);
        await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });
        await expect(page.locator('#directions-save-trip-btn')).toHaveAttribute('aria-pressed', 'true');
        expect(errors).toEqual([]);
    });

    test('☆ guarda estación, aparece en Guardados, se abre desde ahí y se puede quitar con Editar', async ({ page }) => {
        const errors = trackPageErrors(page);
        await bootApp(page);

        await openSubteStationPopup(page, 'LineaA:A1');
        const star = page.locator('.leaflet-popup-content .fav-star');
        await expect(star).toHaveAttribute('aria-pressed', 'false');
        await expect(star).toHaveAccessibleName('Favorito: Plaza de Mayo');
        await star.click();
        await expect(star).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('#toast-region')).toContainText('Guardaste Plaza de Mayo en favoritos');
        await expect(page.locator('.leaflet-popup-content')).toBeVisible();

        expect((await storedFavorites(page)).items).toEqual([
            expect.objectContaining({ kind: 'station', type: 'subte', id: 'LineaA:A1', label: 'Plaza de Mayo' })
        ]);

        // Recargar y abrir desde Guardados
        await page.goto('./');
        await dismissLocationPrompt(page);
        await expect(page.locator('#favorites-count-badge')).toHaveText('1');
        await page.locator('#action-favorites').click();
        await expect(page.locator('#favorites-panel')).toHaveClass(/is-open/);
        const favOpen = page.locator('#favorites-list .favorite-item [data-fav-open]').first();
        await expect(favOpen).toContainText('Plaza de Mayo');

        // Editar y quitar el favorito deja estado vacío
        await page.locator('#favorites-edit').click();
        await expect(page.locator('#favorites-edit')).toHaveAttribute('aria-pressed', 'true');
        await page.locator('#favorites-list .favorite-item [data-fav-remove]').first().click();
        await expect(page.locator('#favorites-empty')).toBeVisible();
        await expect(page.locator('#favorites-count-badge')).toBeHidden();
        expect((await storedFavorites(page)).items).toEqual([]);
        expect(errors).toEqual([]);
    });

    test('la estrella de una línea desde sugerencias guarda y aparece en Guardados', async ({ page }) => {
        await bootApp(page);
        await openSearchPanel(page);
        await page.locator('#search').click();
        await page.locator('#search').pressSequentially('60', { delay: 40 });
        const option = page.locator('#search-results [role="option"]').first();
        await option.locator('.fav-star').click();
        await expect(option.locator('.fav-star')).toHaveAttribute('data-fav-pressed', 'true');
        // Tocar la ☆ no elige la sugerencia.
        await expect(page.locator('#search-results')).toBeVisible();
        expect((await storedFavorites(page)).items).toContainEqual(
            expect.objectContaining({ kind: 'line', type: 'bus', id: '60', label: '60' })
        );
        await expect(page.locator('#favorites-count-badge')).toHaveText('1');
    });

    test('una estrella marcada permite quitar un favorito directo desde el buscador', async ({ page }) => {
        await page.addInitScript(key => {
            localStorage.setItem(key, JSON.stringify({ v: 1, items: [
                { kind: 'line', type: 'bus', id: '60', label: '60', line: '60' }
            ] }));
        }, FAVORITES_KEY);
        await bootApp(page);
        await openSearchPanel(page);
        await page.locator('#search').fill('60');
        const star = page.locator('#search-results [role="option"] .fav-star').first();
        await expect(star).toHaveAttribute('data-fav-pressed', 'true');
        await star.click();
        await expect(star).toHaveAttribute('data-fav-pressed', 'false');
        expect((await storedFavorites(page)).items).toEqual([]);
    });

    test('se conservan y muestran los favoritos de Ecobici guardados previamente', async ({ page }) => {
        await page.addInitScript(key => {
            localStorage.setItem(key, JSON.stringify({ v: 1, items: [
                { kind: 'station', type: 'bike', id: '2', label: '002 - Retiro I', color: '#10b981', lat: -34.5924, lon: -58.3747 }
            ] }));
        }, FAVORITES_KEY);
        await bootApp(page);
        await page.locator('#action-favorites').click();
        await expect(page.locator('#favorites-list .favorite-item')).toContainText('002 - Retiro I');
        expect((await storedFavorites(page)).items).toEqual([
            expect.objectContaining({ kind: 'station', type: 'bike', id: '2', label: '002 - Retiro I' })
        ]);
    });

    test('localStorage manipulado: se valida, se escapa y se limita a 30', async ({ page }) => {
        const errors = trackPageErrors(page);
        await page.addInitScript(key => {
            const evil = '<img src=x onerror="window.__xss=1">';
            const items = [
                { kind: 'station', type: 'subte', id: 'LineaA:A1', label: evil, color: 'red;background:url(https://evil.test/x)', lat: -34.6, lon: -58.37 },
                { kind: 'line', type: 'bus', id: '"><script>window.__xss=2</script>', label: 'x' },
                { kind: 'evil', type: 'bus', id: '60', label: 'x' },
                { kind: 'station', type: 'stop', id: 'sin-coordenadas', label: 'x' },
                { kind: 'trip', type: 'directions', id: 'bad-trip', origin: { lat: 'nope', lon: 0 }, destination: { lat: -34.5, lon: -58.5 } },
                'texto',
                null,
                ...Array.from({ length: 40 }, (_, index) => ({ kind: 'line', type: 'bus', id: String(index + 1), label: String(index + 1) }))
            ];
            localStorage.setItem(key, JSON.stringify({ v: 1, items }));
        }, FAVORITES_KEY);
        await bootApp(page);
        await page.locator('#action-favorites').click();
        await expect(page.locator('#favorites-list .favorite-item')).toHaveCount(30);
        expect(await page.locator('#favorites-panel img, #favorites-panel script').count()).toBe(0);
        expect(await page.evaluate(key => globalThis.parseFavoritesPayload(JSON.parse(localStorage.getItem(key))).length, FAVORITES_KEY)).toBe(30);
        await page.waitForTimeout(200);
        expect(await page.evaluate(() => typeof window.__xss)).toBe('undefined');
        expect(errors).toEqual([]);

        // Con 30 guardados no se suma otro.
        await page.locator('#favorites-back').click();
        await openSearchPanel(page);
        await page.locator('#search').click();
        await page.locator('#search').pressSequentially('60', { delay: 40 });
        await page.locator('#search-results [role="option"]').first().locator('.fav-star').click();
        await expect(page.locator('#toast-region')).toContainText('Podés guardar hasta 30 favoritos');
        expect(await page.evaluate(key => globalThis.parseFavoritesPayload(JSON.parse(localStorage.getItem(key))).length, FAVORITES_KEY)).toBe(30);
    });
});
