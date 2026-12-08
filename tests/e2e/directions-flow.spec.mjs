import { test, expect } from '@playwright/test';
import { installBackendMocks } from '../fixtures/mock-backend.mjs';
import { trackPageErrors, CONSENT_KEY, MAIN_BUS_CHIPS } from './helpers.mjs';

const SCRATCH_DIR = 'C:/Users/mausm/.gemini/antigravity/brain/4170ef3b-5101-4cb5-bd4a-2009d4f1e547/scratch';

async function stubExternalGeocodingAndWalk(page) {
    await page.route('https://servicios.usig.buenosaires.gob.ar/**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
            direccionesNormalizadas: [
                {
                    tipo: 'calle_altura',
                    altura: 535,
                    cod_partido: 'caba',
                    nombre_calle: 'FREIRE, RAMON, CAP. GRAL.',
                    nombre_localidad: 'CABA',
                    nombre_partido: 'CABA',
                    coordenadas: { x: '-58.447544', y: '-34.577537' }
                }
            ]
        })
    }));

    await page.route('https://photon.komoot.io/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname.includes('/reverse')) {
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    features: [{
                        properties: { street: 'Av. Corrientes', housenumber: '1234', city: 'Buenos Aires' },
                        geometry: { coordinates: [-58.384, -34.604] }
                    }]
                })
            });
        }
        return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                features: [{
                    properties: { street: 'Av. Santa Fe', housenumber: '2400', city: 'Buenos Aires' },
                    geometry: { coordinates: [-58.401, -34.595] }
                }]
            })
        });
    });

    await page.route('https://routing.openstreetmap.de/**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'Ok', routes: [] })
    }));
}

async function openFreshApp(page, extraInit = null) {
    await installBackendMocks(page);
    await stubExternalGeocodingAndWalk(page);
    await page.addInitScript(({ consentKey, initFn }) => {
        localStorage.setItem(consentKey, JSON.stringify({ value: 'denied', timestamp: Date.now() }));
        if (initFn) eval(initFn);
    }, { consentKey: CONSENT_KEY, initFn: extraInit });
    await page.goto('./');
}

test('flujo interactivo completo: arranque limpio -> salida + cuadras -> destino -> 3 opciones -> recorrido', async ({ page }, testInfo) => {
    const errors = trackPageErrors(page);
    const tag = testInfo.project.name;

    await openFreshApp(page);

    // 1. Arranque limpio: abre directamente en "Cómo llegar" paso 1, sin colectivos ni modal bloqueante
    const panel = page.locator('#directions-panel');
    await expect(panel).toHaveClass(/is-open/);
    await expect(panel).toHaveAttribute('data-step', 'origin');
    await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
    await expect(page.locator(MAIN_BUS_CHIPS)).toHaveCount(0);
    await expect(page.locator('#directions-map-banner')).toBeVisible();
    await expect(page.locator('#directions-next-dest')).toBeDisabled();

    await page.screenshot({ path: `${SCRATCH_DIR}/step1-origin-${tag}.png` });

    // Click en un punto libre del mapa para marcar origen (Pin A)
    const freePoint1 = await page.evaluate(() => {
        const sheet = document.getElementById('app-sheet').getBoundingClientRect();
        const mobile = matchMedia('(max-width: 767px)').matches;
        const left = mobile ? 40 : sheet.right + 80;
        const bottom = mobile ? sheet.top - 40 : window.innerHeight - 100;
        return { x: Math.round((left + window.innerWidth - 40) / 2), y: Math.round((90 + bottom) / 2) };
    });
    await page.mouse.click(freePoint1.x, freePoint1.y);

    await expect(page.locator('.directions-pin-origin')).toHaveCount(1);
    await expect(page.locator('#directions-next-dest')).toBeEnabled();

    // Elegir 15 cuadras a caminar en total
    await page.locator('#directions-walk-group [data-blocks="15"]').click();
    await expect(page.locator('#directions-walk-group [data-blocks="15"]')).toHaveAttribute('aria-checked', 'true');

    // Avanzar al paso 2 (Destino)
    await page.locator('#directions-next-dest').click();
    await expect(panel).toHaveAttribute('data-step', 'destination');
    await expect(page.locator('#directions-trip-summary')).toContainText('15 cuadras');

    await page.screenshot({ path: `${SCRATCH_DIR}/step2-dest-${tag}.png` });

    // Click en otro punto libre del mapa para marcar destino (Pin B)
    const freePoint2 = { x: freePoint1.x + 80, y: freePoint1.y - 30 };
    await page.mouse.click(freePoint2.x, freePoint2.y);

    await expect(page.locator('.directions-pin-dest')).toHaveCount(1);
    await expect(page.locator('#directions-find-routes')).toBeEnabled();

    // Calcular y mostrar las 3 opciones (paso 3)
    await page.locator('#directions-find-routes').click();
    await expect(panel).toHaveAttribute('data-step', 'options');
    const cards = page.locator('#directions-results .directions-card');
    await expect(cards.first()).toBeVisible({ timeout: 10000 });
    expect(await cards.count()).toBeGreaterThanOrEqual(1);
    expect(await cards.count()).toBeLessThanOrEqual(3);

    // En paso 3 todavía NO se eligió ruta
    const selectedBefore = await page.evaluate(() => globalThis.directionsState.selectedRouteIndex);
    expect(selectedBefore).toBeNull();

    await page.screenshot({ path: `${SCRATCH_DIR}/step3-options-${tag}.png` });

    // Elegir la primera opción -> pasa al paso 4 (Recorrido)
    await cards.first().click();
    await expect(panel).toHaveAttribute('data-step', 'route');
    await expect(page.locator('.dir-route-detail')).toBeVisible();
    await expect(page.locator('.dir-timeline')).toBeVisible();

    await page.screenshot({ path: `${SCRATCH_DIR}/step4-route-${tag}.png` });

    // Volver a las opciones
    await page.locator('#directions-back-options').click();
    await expect(panel).toHaveAttribute('data-step', 'options');
    await expect(cards.first()).toBeVisible();

    expect(errors).toEqual([]);
});

test('GPS automático impreciso no pone un pin erróneo ni mueve el mapa', async ({ page }) => {
    const errors = trackPageErrors(page);
    await openFreshApp(page, `
        navigator.geolocation.watchPosition = (onPos) => {
            setTimeout(() => onPos({ coords: { latitude: -34.65, longitude: -58.45, accuracy: 1800 } }), 30);
            return 1;
        };
        navigator.geolocation.clearWatch = () => {};
    `);

    await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
    await expect(page.locator('#directions-origin-status')).toContainText(/aproximada/i, { timeout: 6000 });
    await expect(page.locator('.directions-pin-origin')).toHaveCount(0);
    await expect(page.locator('#directions-next-dest')).toBeDisabled();
    expect(errors).toEqual([]);
});
