#!/usr/bin/env node
/**
 * Genera `js/app/env-config.js` a partir de variables de entorno (`.env` local y/o `process.env`).
 * `process.env` tiene prioridad sobre `.env`.
 *
 * Uso:
 *   npm run build:config
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const OUT_FILE = path.join(ROOT, 'js', 'app', 'env-config.js');

const DIRECTIONS_ENV_MAP = [
    { env: 'DIRECTIONS_BUS_HURRY_TOLERANCE_MIN', key: 'busHurryToleranceMin', min: 0, max: 15 },
    { env: 'DIRECTIONS_BUS_NEAR_FOCUS_DISTANCE_M', key: 'busNearFocusDistanceM', min: 200, max: 25000 },
    { env: 'DIRECTIONS_BUS_NEAR_FOCUS_MAX_ETA_MIN', key: 'busNearFocusMaxEtaMin', min: 1, max: 120 },
    { env: 'DIRECTIONS_BUS_TRACKED_VEHICLES_LIMIT', key: 'busTrackedVehiclesLimit', min: 1, max: 10 },
    { env: 'DIRECTIONS_BOARDING_MAX_ZOOM', key: 'boardingMaxZoom', min: 10, max: 19 },
    { env: 'DIRECTIONS_BOARDING_UPSTREAM_METERS', key: 'boardingUpstreamMeters', min: 0, max: 5000 },
    { env: 'DIRECTIONS_BOARDING_DOWNSTREAM_METERS', key: 'boardingDownstreamMeters', min: 0, max: 5000 },
    { env: 'DIRECTIONS_BUSES_FOCUS_MAX_ZOOM', key: 'busesFocusMaxZoom', min: 10, max: 19 },
    { env: 'DIRECTIONS_FULL_ROUTE_MAX_ZOOM', key: 'fullRouteMaxZoom', min: 10, max: 19 },
    { env: 'DIRECTIONS_ALIGHTING_MAX_ZOOM', key: 'alightingMaxZoom', min: 10, max: 19 },
    { env: 'DIRECTIONS_BIKE_LANE_MAX_DETOUR_RATIO', key: 'bikeLaneMaxDetourRatio', min: 1.05, max: 3 }
];

const CLUSTER_ENV_MAP = [
    { env: 'BUS_CLUSTER_MIN_SIZE', key: 'minClusterSize', min: 2, max: 50 }
];

function parseDotEnv(content) {
    const out = {};
    for (const rawLine of String(content || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key) out[key] = val;
    }
    return out;
}

const fileEnv = fs.existsSync(ENV_FILE) ? parseDotEnv(fs.readFileSync(ENV_FILE, 'utf8')) : {};
const readEnvGroup = (specs) => {
    const out = {};
    for (const spec of specs) {
        const raw = process.env[spec.env] !== undefined ? process.env[spec.env] : fileEnv[spec.env];
        if (raw === undefined || String(raw).trim() === '') continue;
        const num = Number(String(raw).trim());
        if (!Number.isFinite(num) || num < spec.min || num > spec.max) {
            console.warn(`⚠️  ${spec.env}="${raw}" fuera de rango [${spec.min}, ${spec.max}]; se ignora.`);
            continue;
        }
        out[spec.key] = num;
    }
    return out;
};
const directionsOverrides = readEnvGroup(DIRECTIONS_ENV_MAP);
const clusterOverrides = readEnvGroup(CLUSTER_ENV_MAP);

const dirJson = JSON.stringify(directionsOverrides, null, 4);
const clusterJson = JSON.stringify(clusterOverrides, null, 4);
const output = `// Archivo generado por \`npm run build:config\` a partir de \`.env\` / variables de entorno.
// No editar manualmente si usás \`.env\`: corré \`npm run build:config\` tras cambiar variables.
(() => {
    const existing = (globalThis.APP_CONFIG && typeof globalThis.APP_CONFIG === 'object')
        ? globalThis.APP_CONFIG
        : {};
    const existingDirections = (existing.DIRECTIONS && typeof existing.DIRECTIONS === 'object')
        ? existing.DIRECTIONS
        : {};
    const existingCluster = (existing.BUS_CLUSTER && typeof existing.BUS_CLUSTER === 'object')
        ? existing.BUS_CLUSTER
        : {};
    globalThis.APP_CONFIG = {
        ...existing,
        DIRECTIONS: {
            ...existingDirections,
            ...${dirJson.replace(/\n/g, '\n            ')}
        },
        BUS_CLUSTER: {
            ...existingCluster,
            ...${clusterJson.replace(/\n/g, '\n            ')}
        }
    };
})();

export {};
`;

fs.writeFileSync(OUT_FILE, output, 'utf8');
const count = Object.keys(directionsOverrides).length + Object.keys(clusterOverrides).length;
console.log(`✅ js/app/env-config.js actualizado (${count} override${count === 1 ? '' : 's'} de entorno).`);
