import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { bootApp, dismissLocationPrompt } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const swSource = readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');
const CACHE_VERSION = swSource.match(/const CACHE_VERSION = '([^']+)'/)[1];
const PRECACHE_PATHS = [...swSource.match(/const PRECACHE_PATHS = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(match => match[1]);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2'
};

// Servidor efímero por test para cambiar sw.js en vivo: Chromium ignora page/context.route en scripts de SW.
async function startDynamicSwServer() {
    let swVersion = CACHE_VERSION;
    const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const base = '/transporte/';
        if (!url.pathname.startsWith(base)) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        let relative = decodeURIComponent(url.pathname.slice(base.length));
        if (relative === '' || relative.endsWith('/')) relative += 'index.html';
        if (relative === 'sw.js') {
            const body = Buffer.from(
                swSource.replace(`const CACHE_VERSION = '${CACHE_VERSION}';`, `const CACHE_VERSION = '${swVersion}';`)
            );
            res.writeHead(200, {
                'Content-Type': 'text/javascript; charset=utf-8',
                'Content-Length': body.length,
                'Cache-Control': 'no-store'
            });
            res.end(body);
            return;
        }
        const filePath = path.resolve(REPO_ROOT, relative);
        if (!filePath.startsWith(REPO_ROOT + path.sep)) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        try {
            const info = await stat(filePath);
            if (!info.isFile()) throw new Error('not file');
            const body = await readFile(filePath);
            res.writeHead(200, {
                'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
                'Content-Length': body.length,
                'Cache-Control': 'no-cache'
            });
            res.end(body);
        } catch {
            res.writeHead(404);
            res.end('Not found');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        baseUrl: `http://127.0.0.1:${port}/transporte/`,
        setSwVersion(version) { swVersion = version; },
        close: () => new Promise(resolve => server.close(resolve))
    };
}

test.describe('service worker', () => {
    test.use({ serviceWorkers: 'allow' });

    test('precachea el app shell y abre sin conexión', async ({ page, context }) => {
        await bootApp(page);
        const cached = await page.evaluate(async version => {
            await navigator.serviceWorker.ready;
            const cache = await caches.open(`radar-amba-shell-${version}`);
            const keys = await cache.keys();
            return { keys: keys.map(request => new URL(request.url).pathname), names: await caches.keys() };
        }, CACHE_VERSION);
        expect(cached.names).toContain(`radar-amba-shell-${CACHE_VERSION}`);
        const expected = PRECACHE_PATHS.map(path => new URL(path, 'http://x/transporte/').pathname);
        expect(cached.keys.sort()).toEqual([...new Set(expected)].sort());

        await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
        await context.setOffline(true);
        await page.reload();
        await expect(page.locator('#app-sheet')).toBeVisible();
        await expect(page.locator('#directions-panel')).toBeVisible();
        await expect(page.locator('#map.leaflet-container')).toBeVisible();
        expect(await page.evaluate(() => typeof L === 'object' && typeof busAnimGetStats === 'function')).toBe(true);
        expect(await page.evaluate(() => document.fonts.check('700 16px Outfit'))).toBe(true);

        // Un link compartido (con query) también abre desde el cache, bajo /transporte/.
        await page.goto('./?@=-34.6086,-58.3742,16&capa=subte');
        await expect(page.locator('#map.leaflet-container')).toBeVisible();
        expect(new URL(page.url()).pathname).toBe('/transporte/');
        await expect(page.locator('#t-subte')).toHaveAttribute('aria-pressed', 'true');
        expect(await page.evaluate(() => map.getZoom())).toBe(16);
        await expect(page.locator('.status-banner[data-banner="offline"]')).toContainText('Sin conexión');
        await expect(page.locator('#status-dot')).toHaveAttribute('data-status', 'OFFLINE');
        await context.setOffline(false);
    });

    test('actualiza automáticamente la PWA cuando aparece una versión nueva del SW', async ({ page }) => {
        const srv = await startDynamicSwServer();
        try {
            await bootApp(page, { path: srv.baseUrl, waitForBuses: false });
            await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

            // Marcador en window para confirmar que la página efectivamente se recargó.
            await page.evaluate(() => { globalThis.__beforeSwUpdate = true; });
            srv.setSwVersion(`${CACHE_VERSION}-next`);

            const reloaded = page.waitForEvent('load');
            await page.evaluate(() => checkForAppUpdate({ force: true }));
            await reloaded;

            await expect.poll(() => page.evaluate(() => globalThis.__beforeSwUpdate)).toBeUndefined();
            const cacheNames = await page.evaluate(() => caches.keys());
            expect(cacheNames).toContain(`radar-amba-shell-${CACHE_VERSION}-next`);
            expect(cacheNames).not.toContain(`radar-amba-shell-${CACHE_VERSION}`);
        } finally {
            await srv.close();
        }
    });

    test('muestra banner de nueva versión si el usuario está escribiendo al activarse un SW nuevo', async ({ page }) => {
        const srv = await startDynamicSwServer();
        try {
            await bootApp(page, { path: srv.baseUrl, waitForBuses: false, keepDirectionsOpen: true });
            await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

            const originInput = page.locator('#directions-origin');
            await originInput.focus();
            await originInput.fill('Corrientes 1234');

            srv.setSwVersion(`${CACHE_VERSION}-typing`);
            await page.evaluate(() => checkForAppUpdate({ force: true }));

            const updateBanner = page.locator('.status-banner[data-banner="update"]');
            await expect(updateBanner).toBeVisible();
            await expect(originInput).toHaveValue('Corrientes 1234');

            const reloaded = page.waitForEvent('load');
            await updateBanner.locator('[data-banner-action="apply-update"]').click();
            await reloaded;
        } finally {
            await srv.close();
        }
    });
});

test('index.html, js/main.js y PRECACHE_PATHS listan los mismos assets locales', async ({ request }) => {
    const html = await (await request.get('./index.html')).text();
    const localFromHtml = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="(\.\/[^"]+)"/g)]
        .map(match => match[1].split('?')[0]);
    const mainJs = await (await request.get('./js/main.js')).text();
    const localFromMain = [...mainJs.matchAll(/import\s+(?:[^'"]+from\s+)?'(\.\/[^']+)'/g)]
        .map(match => `./js/${match[1].slice(2)}`);
    const local = [...new Set([...localFromHtml, ...localFromMain])];
    expect(local.length).toBeGreaterThan(20);
    for (const path of local) expect(PRECACHE_PATHS, path).toContain(path);
    const manifest = await (await request.get('./manifest.webmanifest')).json();
    for (const icon of manifest.icons) {
        expect(PRECACHE_PATHS, icon.src).toContain(icon.src.startsWith('./') ? icon.src : `./${icon.src}`);
        expect((await request.get(icon.src)).ok(), icon.src).toBe(true);
    }
    expect(manifest.icons.filter(icon => icon.purpose === 'maskable').map(icon => icon.sizes).sort()).toEqual(['192x192', '512x512']);
});

test('error-reporter: sin duplicados y con tope por sesión', async ({ page }) => {
    const mock = await bootApp(page, {
        config: { ERROR_REPORTING: { allowLocalhost: true, maxPerSession: 2 } },
        dismissLocation: false,
        waitForBuses: false
    });
    await dismissLocationPrompt(page);
    await page.evaluate(() => {
        const fail = message => setTimeout(() => { throw new Error(message); }, 0);
        fail('falla A en https://example.com/x?lat=-34.603712&token=secreto');
        fail('falla A en https://example.com/x?lat=-34.603712&token=secreto');
        fail('falla B');
        fail('falla C');
        Promise.reject(new Error('rechazo D'));
    });
    await expect.poll(() => mock.count('/client-errors')).toBe(2);
    await page.waitForTimeout(500);
    expect(mock.count('/client-errors')).toBe(2);

    const reports = mock.requests.filter(item => item.pathname === '/client-errors').map(item => JSON.parse(item.body));
    expect(reports.map(report => report.message)).toEqual(['Uncaught Error: falla A en https://example.com/x', 'Uncaught Error: falla B']);
    expect(JSON.stringify(reports)).not.toContain('secreto');
    expect(JSON.stringify(reports)).not.toContain('-34.603712');
    expect(reports[0].appVersion).toBe(CACHE_VERSION);

    // El tope sobrevive a recargar (sessionStorage).
    await page.reload();
    await page.evaluate(() => setTimeout(() => { throw new Error('falla E'); }, 0));
    await page.waitForTimeout(500);
    expect(mock.count('/client-errors')).toBe(2);
});

test('guía de instalación: muestra pasos específicos en iPhone (Safari y WebView) y Android', async ({ page }) => {
    await bootApp(page, { waitForBuses: false });

    // iPhone Safari: abre modal con advertencia del botón Compartir de Safari y cerrar con Escape.
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'userAgent', {
            value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
            configurable: true
        });
    });
    await page.locator('#app-menu-btn').click();
    await page.locator('#install-app-btn').click();
    const overlay = page.locator('#install-guide-overlay');
    await expect(overlay).not.toHaveClass(/hidden/);
    await expect(page.locator('#install-guide-subtitle')).toContainText('Safari');
    await expect(page.locator('#install-guide-callout')).toContainText('Safari');
    await expect(page.locator('#install-guide-visual')).toBeVisible();
    await expect(page.locator('#install-guide-steps')).toContainText('Agregar a pantalla de inicio');
    await expect(page.locator('#install-guide-troubleshoot')).toBeVisible();
    await expect(page.locator('#install-guide-copy')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overlay).toHaveClass(/hidden/);

    // iPhone desde navegador interno (Instagram): pide abrir en Safari y ofrece copiar enlace.
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'userAgent', {
            value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22D60 Instagram 365.0',
            configurable: true
        });
    });
    await page.locator('#app-menu-btn').click();
    await page.locator('#install-app-btn').click();
    await expect(overlay).not.toHaveClass(/hidden/);
    await expect(page.locator('#install-guide-callout')).toContainText('Instagram');
    await expect(page.locator('#install-guide-copy')).toBeVisible();
    await page.locator('#install-guide-done').click();
    await expect(overlay).toHaveClass(/hidden/);
});

test('CSP estricta: bloquea scripts inline y no permite unsafe-inline en script-src', async ({ page }) => {
    await bootApp(page, { waitForBuses: false });
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    expect(csp).toBeTruthy();
    const scriptDirective = csp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src'));
    expect(scriptDirective).toBeTruthy();
    expect(scriptDirective).not.toContain('unsafe-inline');
    expect(scriptDirective).not.toContain('unsafe-eval');

    const result = await page.evaluate(() => new Promise(resolve => {
        let violated = false;
        const onViolation = event => {
            if (event.effectiveDirective.startsWith('script-src')) violated = true;
        };
        document.addEventListener('securitypolicyviolation', onViolation, { once: true });
        globalThis.__cspInlineRan = false;
        const s = document.createElement('script');
        s.textContent = 'globalThis.__cspInlineRan = true;';
        document.head.appendChild(s);
        setTimeout(() => {
            document.removeEventListener('securitypolicyviolation', onViolation);
            s.remove();
            resolve({ ran: globalThis.__cspInlineRan, violated });
        }, 50);
    }));
    expect(result.ran).toBe(false);
    expect(result.violated).toBe(true);
});
