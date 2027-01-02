// Carga módulos del front en un contexto vm aislado para tests unitarios sin estado compartido entre tests.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ROOT = new URL('../../', import.meta.url);
const COMPOSITE_EXPANSIONS = {
    'js/shared/utils.js': ['js/shared/geo.js', 'js/shared/format.js', 'js/shared/device.js', 'js/shared/utils.js'],
    'js/app/ui.js': ['js/shared/geo.js', 'js/shared/format.js', 'js/shared/device.js', 'js/app/ui.js', 'js/app/pwa-install.js', 'js/app/location.js', 'js/app/location-prompt.js'],
    'js/app/bootstrap.js': ['js/app/store.js', 'js/app/sw-updater.js', 'js/app/polling.js', 'js/app/bootstrap.js'],
    'js/features/markers-bus-overlay.js': [
        'js/features/markers/bus-routes-data.js',
        'js/features/markers-bus-overlay.js'
    ],
    'js/features/directions.js': [
        'js/features/directions/state.js',
        'js/features/directions/geocoder.js',
        'js/features/directions/scoring.js',
        'js/features/directions/bike-router.js',
        'js/features/directions/transit-router.js',
        'js/features/directions/router.js',
        'js/features/directions/router-extras.js',
        'js/features/directions/timing-arrivals.js',
        'js/features/directions/timing.js',
        'js/features/directions/map-live.js',
        'js/features/directions/map.js',
        'js/features/directions/map-camera.js',
        'js/features/directions/ui.js',
        'js/features/directions/ui-origin.js',
        'js/features/directions/ui-results.js',
        'js/features/directions/ui-events.js'
    ],
    'js/features/nearby.js': [
        'js/features/nearby/data.js',
        'js/features/nearby/stops.js',
        'js/features/nearby/map.js',
        'js/features/nearby/ui.js'
    ],
    'js/features/markers.js': [
        'js/features/markers/bus-clusters.js',
        'js/features/markers/train-live.js',
        'js/features/markers/markers.js'
    ]
};

function expandPaths(paths) {
    const out = [];
    const seen = new Set();
    const push = p => {
        if (seen.has(p)) return;
        seen.add(p);
        out.push(p);
    };
    for (const p of paths) {
        const expanded = COMPOSITE_EXPANSIONS[p];
        if (expanded) expanded.forEach(push);
        else push(p);
    }
    return out;
}

// Quita declaraciones ES import/export de nivel superior para ejecutar en vm.Script clásico aislado.
function stripEsmSyntax(source) {
    return source
        .replace(/^export\s*\{[\s\S]*?\};\s*$/gm, '')
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
        .replace(/^import\s+['"][^'"]+['"];\s*$/gm, '');
}

export function loadScripts(paths, globals = {}) {
    const context = vm.createContext({
        console,
        URL,
        Map,
        Set,
        document: { readyState: 'complete', getElementById: () => null, addEventListener() {} },
        ...globals
    });
    context.globalThis = context;
    for (const path of expandPaths(paths)) {
        const source = stripEsmSyntax(readFileSync(new URL(path, ROOT), 'utf8'));
        vm.runInContext(source, context, { filename: path });
    }
    return context;
}
