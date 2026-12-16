import { test, expect } from '@playwright/test';
import { installBackendMocks } from '../fixtures/mock-backend.mjs';
import { trackPageErrors, CONSENT_KEY, MAIN_BUS_CHIPS } from './helpers.mjs';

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
    const mock = await installBackendMocks(page);
    await stubExternalGeocodingAndWalk(page);
    await page.addInitScript(({ consentKey, initFn }) => {
        localStorage.setItem(consentKey, JSON.stringify({ value: 'denied', timestamp: Date.now() }));
        if (initFn) eval(initFn);
    }, { consentKey: CONSENT_KEY, initFn: extraInit });
    await page.goto('./');
    return mock;
}

test('flujo interactivo guiado: dónde estás -> qué querés hacer -> a dónde vas -> cuánto caminás -> opciones -> recorrido', async ({ page }, testInfo) => {
    const errors = trackPageErrors(page);
    const isMobile = testInfo.project.name === 'mobile';

    await openFreshApp(page);

    // 1. Arranque limpio: abre directo en Pregunta 1 con bajada clara de para qué sirve la app
    const panel = page.locator('#directions-panel');
    await expect(panel).toHaveClass(/is-open/);
    await expect(panel).toHaveAttribute('data-step', 'origin');
    await expect(page.locator('.dir-question-sub')).toBeVisible();
    await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
    await expect(page.locator(MAIN_BUS_CHIPS)).toHaveCount(0);
    await expect(page.locator('#directions-map-banner')).toBeHidden();
    await expect(page.locator('#directions-next-dest')).toBeHidden();
    await expect(page.locator('#directions-origin-gps-btn')).toBeInViewport();
    await expect(page.locator('#directions-origin-map-btn')).toBeInViewport();
    if (isMobile) {
        await expect(page.locator('#app-sheet')).toHaveAttribute('data-wizard', 'true');
        await expect(page.locator('#app-sheet')).toHaveAttribute('data-sheet-state', 'half');
    }

    // Elegir origen en el mapa: baja la hoja en celu, muestra aviso y botón "Estoy acá"
    await page.locator('#directions-origin-map-btn').click();
    await expect(page.locator('#directions-map-banner')).toBeVisible();
    const freePoint1 = await page.evaluate(() => {
        const sheet = document.getElementById('app-sheet').getBoundingClientRect();
        const mobile = matchMedia('(max-width: 767px)').matches;
        const left = mobile ? 40 : sheet.right + 80;
        const bottom = mobile ? sheet.top - 40 : window.innerHeight - 100;
        return { x: Math.round((left + window.innerWidth - 40) / 2), y: Math.round((90 + bottom) / 2) };
    });
    await page.mouse.click(freePoint1.x, freePoint1.y);

    await expect(page.locator('.directions-pin-origin')).toHaveCount(1);
    await expect(page.locator('#directions-map-banner-action')).toHaveText('Estoy acá');
    await page.locator('#directions-map-banner-action').click();

    // 2. Pregunta 2: ¿Qué querés hacer? -> 3 opciones visibles (cerca / en vivo / ir a un destino)
    await expect(panel).toHaveAttribute('data-step', 'intent');
    await expect(page.locator('#directions-intent-nearby')).toBeInViewport();
    await expect(page.locator('#directions-intent-live')).toBeInViewport();
    await expect(page.locator('#directions-intent-directions')).toBeInViewport();
    await page.locator('#directions-intent-directions').click();

    // 3. Pregunta 3: ¿A dónde vas? -> tocar una sugerencia pasa sola a la pregunta 4
    await expect(panel).toHaveAttribute('data-step', 'destination');
    await expect(page.locator('#directions-dest')).toBeInViewport();
    await page.locator('#directions-dest').fill('Santa Fe 2400');
    const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
    await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
    await firstSuggestion.click();

    // 4. Pregunta 4: ¿Cuánto querés caminar? -> 3 botones grandes; tocar uno busca viajes enseguida
    await expect(panel).toHaveAttribute('data-step', 'walk');
    await expect(page.locator('#directions-walk-group .dir-walk-option')).toHaveCount(3);
    await page.locator('#directions-walk-group [data-blocks="20"]').click();

    // Opciones de viaje
    await expect(panel).toHaveAttribute('data-step', 'options');
    await expect(page.locator('#directions-trip-summary')).toContainText('20 cuadras');
    const cards = page.locator('#directions-results .directions-card');
    await expect(cards.first()).toBeVisible({ timeout: 10000 });
    expect(await cards.count()).toBeGreaterThanOrEqual(1);
    expect(await cards.count()).toBeLessThanOrEqual(3);

    const selectedBefore = await page.evaluate(() => globalThis.directionsState.selectedRouteIndex);
    expect(selectedBefore).toBeNull();

    // Elegir la primera opción -> pasa al recorrido en el mapa
    await cards.first().click();
    await expect(panel).toHaveAttribute('data-step', 'route');
    await expect(page.locator('.dir-route-detail')).toBeVisible();
    await expect(page.locator('.dir-timeline')).toBeVisible();

    // Volver a las opciones
    await page.locator('#directions-back-options').click();
    await expect(panel).toHaveAttribute('data-step', 'options');
    await expect(cards.first()).toBeVisible();

    expect(errors).toEqual([]);
});

test('GPS automático impreciso no pone un pin erróneo ni avanza solo', async ({ page }) => {
    const errors = trackPageErrors(page);
    await openFreshApp(page, `
        navigator.geolocation.watchPosition = (onPos) => {
            setTimeout(() => onPos({ coords: { latitude: -34.65, longitude: -58.45, accuracy: 1800 } }), 30);
            return 1;
        };
        navigator.geolocation.clearWatch = () => {};
    `);

    await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
    await expect(page.locator('#directions-panel')).toHaveAttribute('data-step', 'origin');
    await expect(page.locator('#directions-origin-status')).toContainText(/aproximada/i, { timeout: 8000 });
    await expect(page.locator('.directions-pin-origin')).toHaveCount(0);
    await expect(page.locator('#directions-next-dest')).toBeHidden();
    expect(errors).toEqual([]);
});

test.describe('arranque rápido con GPS preciso y precarga inmediata de servicios', () => {
    test.use({ geolocation: { latitude: -34.6037, longitude: -58.3816 }, permissions: ['geolocation'] });

    test('GPS ok precarga servicios, pregunta qué hacer y al elegir destino completa el viaje', async ({ page }) => {
        const errors = trackPageErrors(page);
        const mock = await openFreshApp(page);

        const panel = page.locator('#directions-panel');
        await expect(panel).toHaveAttribute('data-step', 'intent', { timeout: 8000 });
        await expect.poll(() => mock.count('/paradas-cercanas')).toBeGreaterThanOrEqual(1);
        await expect.poll(() => mock.count('/subtes/forecastGTFS')).toBeGreaterThanOrEqual(1);
        await expect.poll(() => mock.count('/colectivos/vehiclePositionsKV') + mock.count('/colectivos/vehiclePositionsSimple')).toBeGreaterThanOrEqual(1);

        await page.locator('#directions-intent-directions').click();
        await expect(panel).toHaveAttribute('data-step', 'destination');
        await page.locator('#directions-dest').fill('Santa Fe 2400');
        const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
        await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
        await firstSuggestion.click();

        await expect(panel).toHaveAttribute('data-step', 'walk');
        await page.locator('#directions-walk-group [data-blocks="10"]').click();

        await expect(panel).toHaveAttribute('data-step', 'options');
        await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });
        expect(errors).toEqual([]);
    });

    test('desde ¿Qué querés hacer? se puede abrir Ver transportes cerca o Ver transporte en vivo', async ({ page }) => {
        const errors = trackPageErrors(page);
        await openFreshApp(page);

        const panel = page.locator('#directions-panel');
        await expect(panel).toHaveAttribute('data-step', 'intent', { timeout: 8000 });

        await page.locator('#directions-intent-nearby').click();
        await expect(page.locator('#nearby-panel')).toHaveClass(/is-open/);
        await expect(page.locator('#nearby-container .nearby-section').first()).toBeVisible({ timeout: 8000 });

        // Volver y probar "Ver transporte en vivo" desde el asistente
        await page.locator('#nearby-back').click();
        await page.evaluate(() => openDirectionsPanel({ autoLocate: false }));
        await expect(panel).toHaveAttribute('data-step', 'intent');
        await page.locator('#directions-intent-live').click();
        await expect(page.locator('#live-panel')).toHaveClass(/is-open/);
        await expect(page.locator('#t-bus')).toHaveAttribute('aria-pressed', 'true');
        expect(errors).toEqual([]);
    });
});

test('en mobile el modal de preguntas queda centrado, marca claro dónde escribir y sube al enfocar', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'solo en mobile');
    const errors = trackPageErrors(page);
    await openFreshApp(page);

    const sheet = page.locator('#app-sheet');
    const originInput = page.locator('#directions-origin');
    const originLabel = page.locator('label[for="directions-origin"]');

    await expect(sheet).toHaveAttribute('data-wizard', 'true');
    await expect(originLabel).toBeVisible();
    await expect(originInput).toBeInViewport();

    // Esperar que asiente la posición centrada del modal
    const measureRect = () => sheet.evaluate(el => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
    });
    await page.waitForTimeout(350);
    const resting = await measureRect();
    const viewport = page.viewportSize();

    // Centrado horizontal y verticalmente en el celu (con aire arriba y abajo)
    expect(resting.left).toBeGreaterThanOrEqual(10);
    expect(viewport.width - resting.right).toBeGreaterThanOrEqual(10);
    expect(resting.top).toBeGreaterThan(40);
    expect(viewport.height - resting.bottom).toBeGreaterThan(40);
    expect(Math.abs((resting.top + resting.bottom) / 2 - viewport.height / 2)).toBeLessThan(40);

    // Al tocar el recuadro para escribir, el modal se eleva para dejar espacio al teclado y sugerencias
    await originInput.focus();
    await expect(sheet).toHaveAttribute('data-input-focused', 'true');
    await page.waitForTimeout(350);
    const focused = await measureRect();
    expect(focused.top).toBeLessThan(resting.top);
    await expect(originInput).toBeInViewport();

    // Escribir muestra sugerencias visibles dentro del viewport
    await originInput.fill('Freire 535');
    const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
    await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
    await expect(firstSuggestion).toBeInViewport();

    // Elegir la sugerencia -> ir a "Ir a un destino" -> verificar que "¿A dónde vas?" también queda centrado y claro
    await firstSuggestion.click();
    await expect(page.locator('#directions-panel')).toHaveAttribute('data-step', 'intent');
    await page.locator('#directions-intent-directions').click();
    await expect(page.locator('#directions-panel')).toHaveAttribute('data-step', 'destination');
    await expect(page.locator('label[for="directions-dest"]')).toBeVisible();
    const destInput = page.locator('#directions-dest');
    await expect(destInput).toBeInViewport();
    await page.waitForTimeout(350);
    const destResting = await measureRect();
    expect(Math.abs((destResting.top + destResting.bottom) / 2 - viewport.height / 2)).toBeLessThan(40);

    await destInput.focus();
    await expect(sheet).toHaveAttribute('data-input-focused', 'true');
    await page.waitForTimeout(350);
    const destFocused = await measureRect();
    expect(destFocused.top).toBeLessThan(destResting.top);
    await expect(destInput).toBeInViewport();

    expect(errors).toEqual([]);
});
