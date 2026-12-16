// Utilidades geográficas puras compartidas (sin DOM ni estado global).

const AMBA_BOUNDS = { minLat: -35.2, maxLat: -34.1, minLon: -59.2, maxLon: -57.7 };

function toRadians(value) {
    return (value * Math.PI) / 180;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const earthRadius = 6371000;
    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Acepta [lat, lon] o { lat|latitude, lon|lng|longitude }.
function parseLatLon(point) {
    if (!point) return null;

    if (Array.isArray(point) && point.length >= 2) {
        const latFromArray = Number(point[0]);
        const lonFromArray = Number(point[1]);
        if (Number.isFinite(latFromArray) && Number.isFinite(lonFromArray)) {
            return { lat: latFromArray, lon: lonFromArray };
        }
    }

    const lat = Number(point?.lat ?? point?.latitude);
    const lon = Number(point?.lon ?? point?.lng ?? point?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon };
}

function isInsideAmba(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon)
        && lat >= AMBA_BOUNDS.minLat && lat <= AMBA_BOUNDS.maxLat
        && lon >= AMBA_BOUNDS.minLon && lon <= AMBA_BOUNDS.maxLon;
}

// Rumbo en grados [0, 360) desde (fromLat, fromLon) hacia (toLat, toLon). Devuelve null si coinciden.
function computeBearingDeg(fromLat, fromLon, toLat, toLon) {
    const lat1Num = Number(fromLat);
    const lon1Num = Number(fromLon);
    const lat2Num = Number(toLat);
    const lon2Num = Number(toLon);
    if (!Number.isFinite(lat1Num) || !Number.isFinite(lon1Num)
        || !Number.isFinite(lat2Num) || !Number.isFinite(lon2Num)) {
        return null;
    }
    const dLat = toRadians(lat2Num - lat1Num);
    const dLon = toRadians(lon2Num - lon1Num);
    if (Math.abs(dLat) < 1e-6 && Math.abs(dLon) < 1e-6) return null;
    const lat1 = toRadians(lat1Num);
    const lat2 = toRadians(lat2Num);
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    if (x === 0 && y === 0) return null;
    return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

// Diferencia angular mínima [0, 180] entre dos rumbos en grados.
function angleDiffDeg(a, b) {
    const diff = Math.abs(a - b) % 360;
    return diff > 180 ? 360 - diff : diff;
}

function parseFiniteBearing(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    return ((num % 360) + 360) % 360;
}

function offsetLatLonByMeters(lat, lon, bearingDeg, distanceMeters) {
    const rad = toRadians(bearingDeg);
    const dLat = (distanceMeters * Math.cos(rad)) / 111320;
    const cosLat = Math.max(Math.cos(toRadians(lat)), 0.2);
    const dLon = (distanceMeters * Math.sin(rad)) / (111320 * cosLat);
    return { lat: lat + dLat, lon: lon + dLon };
}

// Proyecta (lat, lon) sobre una polilínea de pares [lat, lon] y devuelve la distancia
// perpendicular mínima, la distancia acumulada desde el inicio y el rumbo del segmento.
function projectPointOntoPolyline(polyline, lat, lon) {
    if (!Array.isArray(polyline) || polyline.length < 2) return null;
    const kx = 111320 * Math.cos(toRadians(lat));
    const ky = 110540;
    let best = null;
    let cumulative = 0;

    for (let i = 0; i < polyline.length - 1; i += 1) {
        const a = polyline[i];
        const b = polyline[i + 1];
        const ax = (Number(a[1]) - lon) * kx;
        const ay = (Number(a[0]) - lat) * ky;
        const bx = (Number(b[1]) - lon) * kx;
        const by = (Number(b[0]) - lat) * ky;
        const dx = bx - ax;
        const dy = by - ay;
        const segLenSq = dx * dx + dy * dy;
        const segLen = Math.sqrt(segLenSq);
        const t = segLenSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / segLenSq)) : 0;
        const px = ax + t * dx;
        const py = ay + t * dy;
        const offsetMeters = Math.hypot(px, py);

        if (!best || offsetMeters < best.offsetMeters) {
            const segmentBearing = segLen > 0.5
                ? ((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360
                : null;
            best = {
                offsetMeters,
                distAlongMeters: cumulative + segLen * t,
                segmentBearing,
                segmentIndex: i,
                projLat: Number(a[0]) + (Number(b[0]) - Number(a[0])) * t,
                projLon: Number(a[1]) + (Number(b[1]) - Number(a[1])) * t
            };
        }
        cumulative += segLen;
    }
    return best;
}

globalThis.AMBA_BOUNDS = AMBA_BOUNDS;
globalThis.toRadians = toRadians;
globalThis.haversineMeters = haversineMeters;
globalThis.parseLatLon = parseLatLon;
globalThis.isInsideAmba = isInsideAmba;
globalThis.computeBearingDeg = computeBearingDeg;
globalThis.angleDiffDeg = angleDiffDeg;
globalThis.parseFiniteBearing = parseFiniteBearing;
globalThis.offsetLatLonByMeters = offsetLatLonByMeters;
globalThis.projectPointOntoPolyline = projectPointOntoPolyline;

Object.assign(globalThis, { toRadians, haversineMeters, parseLatLon, isInsideAmba, computeBearingDeg, angleDiffDeg, parseFiniteBearing, offsetLatLonByMeters, projectPointOntoPolyline, AMBA_BOUNDS });
export { toRadians, haversineMeters, parseLatLon, isInsideAmba, computeBearingDeg, angleDiffDeg, parseFiniteBearing, offsetLatLonByMeters, projectPointOntoPolyline, AMBA_BOUNDS };
