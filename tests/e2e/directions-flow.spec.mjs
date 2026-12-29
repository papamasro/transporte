import { test, expect } from '@playwright/test';
import { installBackendMocks } from '../fixtures/mock-backend.mjs';
import { trackPageErrors, CONSENT_KEY, MAIN_BUS_CHIPS } from './helpers.mjs';

async function stubExternalGeocodingAndWalk(page) {
    await page.route('https://servicios.usig.buenosaires.gob.ar/**', route => {
        const url = new URL(route.request().url());
        const q = (url.searchParams.get('direccion') || '').toLowerCase();
        if (q.includes('santa fe')) {
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    direccionesNormalizadas: [
                        {
                            tipo: 'calle_altura',
                            altura: 2400,
                            cod_partido: 'caba',
                            nombre_calle: 'SANTA FE AV.',
                            nombre_localidad: 'CABA',
                            nombre_partido: 'CABA',
                            coordenadas: { x: '-58.401', y: '-34.595' }
                        }
                    ]
                })
            });
        }
        return route.fulfill({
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
        });
    });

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

test('flujo directo A -> B con acordeón inline, filtros por modo, opciones plegables y comparación simultánea en mapa', async ({ page }, testInfo) => {
    const errors = trackPageErrors(page);
    const isMobile = testInfo.project.name === 'mobile';

    await openFreshApp(page);

    // 1. Arranque estilo Google Maps: mapa 100% visible, barra flotante y sin modal tapando el centro
    await expect(page.locator('#top-shell')).toBeVisible();
    await expect(page.locator('#app-sheet')).toBeHidden();
    await expect(page.locator('#location-prompt-overlay')).toHaveClass(/hidden/);
    await expect(page.locator(MAIN_BUS_CHIPS)).toHaveCount(0);

    // 2. Tocar "Cómo llegar" abre el header A -> B directo (sin wizard de 4 pasos)
    await page.locator('#action-directions').click();
    await expect(page.locator('#top-shell')).toHaveAttribute('data-hidden', 'true');
    await expect(page.locator('#directions-top-bar')).toBeVisible();
    await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
    await expect(page.locator('#directions-origin')).toBeVisible();
    await expect(page.locator('#directions-dest')).toBeVisible();
    if (isMobile) {
        await expect(page.locator('#app-sheet')).not.toHaveAttribute('data-wizard', 'true');
    }

    // 3. Elegir origen en el mapa -> marca pin A y cierra el banner sin obligar a un wizard
    await page.locator('#directions-origin-map-btn').click();
    await expect(page.locator('#directions-map-banner')).toBeVisible();
    const freePoint = await page.evaluate(() => {
        const topBar = document.getElementById('directions-top-bar').getBoundingClientRect();
        const sheet = document.getElementById('app-sheet').getBoundingClientRect();
        const mobile = matchMedia('(max-width: 767px)').matches;
        const left = mobile ? 40 : sheet.right + 80;
        const top = mobile ? topBar.bottom + 40 : 120;
        const bottom = mobile ? sheet.top - 40 : window.innerHeight - 100;
        return { x: Math.round((left + window.innerWidth - 40) / 2), y: Math.round((top + bottom) / 2) };
    });
    await page.mouse.click(freePoint.x, freePoint.y);
    await expect(page.locator('.directions-pin-origin')).toHaveCount(1);

    // 4. Escribir destino y elegir sugerencia -> calcula automáticamente sin paso intermedio
    await page.locator('#directions-dest').fill('Santa Fe 2400');
    const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
    await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
    await firstSuggestion.click();

    // 5. Resultados en acordeón inline: opción 0 ya seleccionada; Paso a paso empieza oculto y se despliega con botón
    const cards = page.locator('#directions-results .directions-card');
    await expect(cards.first()).toBeVisible({ timeout: 10000 });
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(1);
    await expect(cards.first()).toHaveClass(/is-active/);
    await expect(cards.first().locator('.dir-accordion-body')).toBeVisible();
    const stepsToggle = cards.first().locator('[data-toggle-section="steps"]');
    await expect(stepsToggle).toBeVisible();
    await expect(stepsToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(cards.first().locator('.dir-timeline')).toBeHidden();
    await stepsToggle.click();
    await expect(stepsToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(cards.first().locator('.dir-timeline')).toBeVisible();

    // 6. Drawer plegable de caminata ("Hasta 10 cuadras" -> "Hasta 20 cuadras") recalcula en vivo
    await page.locator('#directions-options-toggle').click();
    await expect(page.locator('#directions-options-drawer')).toBeVisible();
    await expect(page.locator('#directions-walk-group [role="radio"]')).toHaveCount(3);
    await page.locator('#directions-walk-group [data-blocks="20"]').click();
    await expect(page.locator('#directions-options-label')).toContainText('20 cuadras');
    await expect(cards.first()).toBeVisible({ timeout: 10000 });

    // 7. Control de caminos en el mapa: el activo arranca tildado (✓), se puede sumar otro y también destildar todos para limpiar el mapa
    const firstCompareBtn = cards.first().locator('.dir-compare-toggle');
    await expect(firstCompareBtn).toHaveAttribute('aria-pressed', 'true');
    if (await cards.count() >= 2) {
        const secondCard = cards.nth(1);
        const compareBtn = secondCard.locator('.dir-compare-toggle');
        await expect(compareBtn).toBeVisible();
        await compareBtn.click();
        await expect(compareBtn).toHaveAttribute('aria-pressed', 'true');
        await expect(secondCard).toHaveClass(/is-compared/);
        // Al tocar la fila de la segunda opción se expande inline en el acordeón
        await secondCard.locator('.dir-accordion-head').click();
        await expect(secondCard).toHaveClass(/is-active/);
        await expect(secondCard.locator('.dir-accordion-body')).toBeVisible();
        // Destildar el recorrido activo lo quita del mapa
        await secondCard.locator('.dir-compare-toggle').click();
        await expect(secondCard.locator('.dir-compare-toggle')).toHaveAttribute('aria-pressed', 'false');
    } else {
        await firstCompareBtn.click();
        await expect(firstCompareBtn).toHaveAttribute('aria-pressed', 'false');
    }

    // 8. Tabs de filtro por modo ("Caminando" filtra la lista y "Todos" restaura)
    await page.locator('#directions-mode-tabs [data-dir-mode="walk"]').click();
    await expect(page.locator('#directions-mode-tabs [data-dir-mode="walk"]')).toHaveAttribute('aria-selected', 'true');
    await page.locator('#directions-mode-tabs [data-dir-mode="all"]').click();
    await expect(cards.first()).toBeVisible();

    expect(errors).toEqual([]);
});

test('buscador universal: buscar una dirección abre Place Card y "Cómo llegar" precarga destino B', async ({ page }) => {
    const errors = trackPageErrors(page);
    await openFreshApp(page);

    const searchInput = page.locator('#search');
    await searchInput.click();
    await searchInput.fill('Freire 535');

    const placeOption = page.locator('#search-results').getByRole('group', { name: 'Lugares y direcciones' }).getByRole('option').first();
    await expect(placeOption).toBeVisible({ timeout: 6000 });
    await placeOption.click();

    // Se abre la tarjeta del lugar (Place Card) con botón "Cómo llegar" y "Ver qué hay cerca"
    await expect(page.locator('#place-panel')).toHaveClass(/is-open/);
    await expect(page.locator('#place-title')).toContainText(/Freire/i);
    await expect(page.locator('#place-directions-btn')).toBeVisible();
    await expect(page.locator('#place-nearby-btn')).toBeVisible();

    // Tocar "Cómo llegar" abre el header A -> B con destino B ya precargado
    await page.locator('#place-directions-btn').click();
    await expect(page.locator('#directions-top-bar')).toBeVisible();
    await expect(page.locator('#directions-panel')).toHaveClass(/is-open/);
    await expect(page.locator('#directions-dest')).toHaveValue(/Freire/i);
    expect(errors).toEqual([]);
});

test('GPS impreciso en Cómo llegar muestra advertencia sin poner un pin erróneo', async ({ page }) => {
    const errors = trackPageErrors(page);
    await openFreshApp(page, `
        navigator.geolocation.watchPosition = (onPos) => {
            setTimeout(() => onPos({ coords: { latitude: -34.65, longitude: -58.45, accuracy: 1800 } }), 30);
            return 1;
        };
        navigator.geolocation.clearWatch = () => {};
    `);

    await page.locator('#action-directions').click();
    await expect(page.locator('#directions-top-bar')).toBeVisible();
    await expect(page.locator('#directions-origin-status')).toContainText(/aproximada/i, { timeout: 8000 });
    await expect(page.locator('.directions-pin-origin')).toHaveCount(0);
    expect(errors).toEqual([]);
});

test.describe('arranque con GPS preciso y cálculo directo al elegir destino', () => {
    test.use({ geolocation: { latitude: -34.6037, longitude: -58.3816 }, permissions: ['geolocation'] });

    test('GPS ok precarga origen A al abrir Cómo llegar y calcula opciones al elegir destino B', async ({ page }) => {
        const errors = trackPageErrors(page);
        const mock = await openFreshApp(page);

        await expect(page.locator('.user-location-icon')).toHaveCount(1, { timeout: 8000 });
        await page.locator('#action-directions').click();
        await expect(page.locator('#directions-top-bar')).toBeVisible();
        await expect(page.locator('.directions-pin-origin')).toHaveCount(1, { timeout: 8000 });

        await page.locator('#directions-dest').fill('Santa Fe 2400');
        const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
        await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
        await firstSuggestion.click();

        await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });
        await expect.poll(() => mock.count('/planificar-colectivo')).toBeGreaterThanOrEqual(1);
        expect(errors).toEqual([]);
    });
});

test('en mobile Cómo llegar NO bloquea el mapa con un modal centrado: header arriba + mapa libre + hoja abajo', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'solo en mobile');
    const errors = trackPageErrors(page);
    await openFreshApp(page);

    await page.locator('#action-directions').click();
    const topBar = page.locator('#directions-top-bar');
    const sheet = page.locator('#app-sheet');
    await expect(topBar).toBeVisible();
    await expect(sheet).toBeVisible();
    await expect(sheet).not.toHaveAttribute('data-wizard', 'true');

    await page.waitForTimeout(300);
    const topRect = await topBar.evaluate(el => el.getBoundingClientRect());
    const sheetRect = await sheet.evaluate(el => el.getBoundingClientRect());
    const viewport = page.viewportSize();

    // Header compacto arriba y hoja abajo dejando mapa visible entre ambos
    expect(topRect.top).toBeLessThanOrEqual(4);
    expect(topRect.bottom).toBeLessThan(viewport.height * 0.45);
    expect(sheetRect.top).toBeGreaterThan(topRect.bottom + 80);

    // Escribir en origen muestra sugerencias desplegables legibles en viewport sin tapar ni aplastar el input
    const originInput = page.locator('#directions-origin');
    await originInput.fill('Freire 535');
    const firstSuggestion = page.locator('#directions-suggestions .directions-suggestion-item').first();
    await expect(firstSuggestion).toBeVisible({ timeout: 6000 });
    await expect(firstSuggestion).toBeInViewport();
    const inputAndSuggRects = await page.evaluate(() => {
        const inp = document.getElementById('directions-origin').getBoundingClientRect();
        const sugg = document.getElementById('directions-suggestions').getBoundingClientRect();
        return { inputWidth: inp.width, inputBottom: inp.bottom, suggTop: sugg.top };
    });
    expect(inputAndSuggRects.inputWidth).toBeGreaterThan(180);
    expect(inputAndSuggRects.suggTop).toBeGreaterThanOrEqual(inputAndSuggRects.inputBottom - 2);
    expect(errors).toEqual([]);
});

test('selección orgánica con 2 toques directos en el mapa y cámara inicial enfocada en Dónde subo (zoom >= 15)', async ({ page }) => {
    const errors = trackPageErrors(page);
    await openFreshApp(page);

    await page.locator('#action-directions').click();
    await expect(page.locator('#directions-top-bar')).toBeVisible();

    // Esperar a que la hoja inferior termine de acomodarse (mobile)
    await page.waitForFunction(() => {
        if (!matchMedia('(max-width: 767px)').matches) return true;
        const topBar = document.getElementById('directions-top-bar').getBoundingClientRect();
        const sheet = document.getElementById('app-sheet').getBoundingClientRect();
        return sheet.top > topBar.bottom + 200;
    });

    // Calcular dos puntos libres sobre el mapa sin tocar primero el ícono de pin
    const pts = await page.evaluate(() => {
        const topBar = document.getElementById('directions-top-bar').getBoundingClientRect();
        const sheet = document.getElementById('app-sheet').getBoundingClientRect();
        const mobile = matchMedia('(max-width: 767px)').matches;
        const minX = mobile ? 50 : sheet.right + 80;
        const maxX = window.innerWidth - 60;
        const minY = mobile ? topBar.bottom + 40 : 120;
        const maxY = mobile ? sheet.top - 40 : window.innerHeight - 120;
        return {
            a: { x: Math.round(minX + (maxX - minX) * 0.35), y: Math.round(minY + (maxY - minY) * 0.35) },
            b: { x: Math.round(minX + (maxX - minX) * 0.72), y: Math.round(minY + (maxY - minY) * 0.72) }
        };
    });

    // 1º toque en el mapa -> marca Salida A automáticamente
    await page.mouse.click(pts.a.x, pts.a.y);
    await expect(page.locator('.directions-pin-origin')).toHaveCount(1);

    // 2º toque en el mapa -> marca Destino B y calcula recorridos automáticamente
    await page.mouse.click(pts.b.x, pts.b.y);
    await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#directions-camera-bar')).toBeVisible();
    await expect.poll(() => page.evaluate(() => globalThis.map.getZoom()), { timeout: 8000 }).toBeGreaterThanOrEqual(15);

    expect(errors).toEqual([]);
});

test('abrir un link compartido de viaje con ramal abre Cómo llegar con A, B y el ramal aislado', async ({ page }) => {
    const errors = trackPageErrors(page);
    await installBackendMocks(page);
    await stubExternalGeocodingAndWalk(page);
    await page.addInitScript((consentKey) => {
        localStorage.setItem(consentKey, JSON.stringify({ value: 'denied', timestamp: Date.now() }));
    }, CONSENT_KEY);
    const sharedUrl = './?de=-34.6037,-58.3816&a=-34.5885,-58.4105&de_txt=Obelisco&a_txt=Santa%20Fe%202400&cuadras=20&ramal=60A';
    await page.goto(sharedUrl, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#directions-top-bar')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#directions-origin')).toHaveValue('Obelisco');
    await expect(page.locator('#directions-dest')).toHaveValue('Santa Fe 2400');
    await expect(page.locator('#directions-results .directions-card').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#directions-share-trip-btn')).toBeVisible();
    await expect(page.locator('#directions-share-wa-btn')).toBeVisible();

    const activeBranch = await page.evaluate(() => {
        const idx = globalThis.directionsState?.selectedRouteIndex;
        const r = globalThis.directionsState?.routes?.[idx];
        const bl = r?.legs?.find(l => l.mode === 'bus');
        return bl?.selectedBranch || bl?.lineName || '';
    });
    expect(activeBranch).toMatch(/60A/);
    expect(errors).toEqual([]);
});

