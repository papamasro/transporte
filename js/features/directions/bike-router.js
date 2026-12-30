// Enrutador de Ecobici sobre la red de ciclovías (grafo + Dijkstra).
import { haversineMeters } from '../../shared/geo.js';
import { formatDistanceText } from '../../shared/format.js';
import { getMaxWalkRadiusMeters } from './state.js';

const bikeRouteNetworkCache = new WeakMap();
const BIKE_ROUTE_SNAP_DISTANCE_M = 900;
const BIKE_INTERSECTION_BRIDGE_M = 35;
const BIKE_ROUTER_DEFAULT_URL = 'https://routing.openstreetmap.de/routed-bike/route/v1/bike';
const BIKE_ROUTE_TIMEOUT_MS = 3500;
const BIKE_ROUTE_CACHE_MAX = 150;
const BIKE_CONNECTOR_STREET_MIN_M = 80;
const bikeStreetRouteCache = new Map();
let bikeRouterCooldownUntilMs = 0;

function getBikeLaneMaxDetourRatio() {
    const raw = Number(globalThis.APP_CONFIG?.DIRECTIONS?.bikeLaneMaxDetourRatio);
    return Number.isFinite(raw) && raw >= 1.05 && raw <= 3 ? raw : 1.35;
}

function getBikeRouteNetwork(source) {
    if (!source || typeof source !== 'object' || !Array.isArray(source.features)) return null;
    const cached = bikeRouteNetworkCache.get(source);
    if (cached) return cached;

    const coordinates = [];
    const adjacency = [];
    const edges = [];
    const nodeIds = new Map();
    const edgeIds = new Set();

    function getNodeId(coordinate) {
        const lon = Number(coordinate?.[0]);
        const lat = Number(coordinate?.[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return -1;
        const key = `${Math.round(lon * 100000)}:${Math.round(lat * 100000)}`;
        if (nodeIds.has(key)) return nodeIds.get(key);
        const id = coordinates.length;
        nodeIds.set(key, id);
        coordinates.push([lat, lon]);
        adjacency.push([]);
        return id;
    }

    function addLine(line) {
        if (!Array.isArray(line)) return;
        let previousId = -1;
        for (const coordinate of line) {
            const currentId = getNodeId(coordinate);
            if (currentId < 0) {
                previousId = -1;
                continue;
            }
            if (previousId >= 0 && previousId !== currentId) {
                const edgeKey = `${Math.min(previousId, currentId)}:${Math.max(previousId, currentId)}`;
                if (!edgeIds.has(edgeKey)) {
                    const from = coordinates[previousId];
                    const to = coordinates[currentId];
                    const distance = haversineMeters(from[0], from[1], to[0], to[1]);
                    if (distance > 0) {
                        edgeIds.add(edgeKey);
                        edges.push({ from: previousId, to: currentId, distance });
                        adjacency[previousId].push({ to: currentId, distance });
                        adjacency[currentId].push({ to: previousId, distance });
                    }
                }
            }
            previousId = currentId;
        }
    }

    source.features.forEach(feature => {
        const geometry = feature?.geometry;
        if (geometry?.type === 'LineString') {
            addLine(geometry.coordinates);
        } else if (geometry?.type === 'MultiLineString') {
            geometry.coordinates?.forEach(addLine);
        }
    });

    // Conectar cortes chicos (<= 35 m) en esquinas donde GCBA digitalizó dos tramos de ciclovía sin compartir vértice exacto.
    const cellDeg = 0.0004; // ~44 m
    const grid = new Map();
    for (let id = 0; id < coordinates.length; id += 1) {
        const gx = Math.floor(coordinates[id][1] / cellDeg);
        const gy = Math.floor(coordinates[id][0] / cellDeg);
        const cellKey = `${gx}:${gy}`;
        let bucket = grid.get(cellKey);
        if (!bucket) { bucket = []; grid.set(cellKey, bucket); }
        bucket.push(id);
    }
    for (let id = 0; id < coordinates.length; id += 1) {
        const [lat, lon] = coordinates[id];
        const gx = Math.floor(lon / cellDeg);
        const gy = Math.floor(lat / cellDeg);
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const bucket = grid.get(`${gx + dx}:${gy + dy}`);
                if (!bucket) continue;
                for (const otherId of bucket) {
                    if (otherId <= id) continue;
                    const edgeKey = `${id}:${otherId}`;
                    if (edgeIds.has(edgeKey)) continue;
                    const dist = haversineMeters(lat, lon, coordinates[otherId][0], coordinates[otherId][1]);
                    if (dist > 0 && dist <= BIKE_INTERSECTION_BRIDGE_M) {
                        edgeIds.add(edgeKey);
                        edges.push({ from: id, to: otherId, distance: dist });
                        adjacency[id].push({ to: otherId, distance: dist });
                        adjacency[otherId].push({ to: id, distance: dist });
                    }
                }
            }
        }
    }

    const network = { coordinates, adjacency, edges };
    bikeRouteNetworkCache.set(source, network);
    return network;
}

function findNearestBikeRoutePoint(network, point) {
    const latitudeScale = 110540;
    const longitudeScale = 111320 * Math.cos(point.lat * Math.PI / 180);
    let nearest = null;

    network.edges.forEach(edge => {
        const from = network.coordinates[edge.from];
        const to = network.coordinates[edge.to];
        const dx = (to[1] - from[1]) * longitudeScale;
        const dy = (to[0] - from[0]) * latitudeScale;
        const lengthSquared = dx * dx + dy * dy;
        if (lengthSquared === 0) return;

        const px = (point.lon - from[1]) * longitudeScale;
        const py = (point.lat - from[0]) * latitudeScale;
        const fraction = Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared));
        const lat = from[0] + (to[0] - from[0]) * fraction;
        const lon = from[1] + (to[1] - from[1]) * fraction;
        const distance = haversineMeters(point.lat, point.lon, lat, lon);
        if (distance <= BIKE_ROUTE_SNAP_DISTANCE_M && (!nearest || distance < nearest.distance)) {
            nearest = { edge, fraction, coordinate: [lat, lon], distance };
        }
    });

    return nearest;
}

function findBikeLanePath(network, startPoint, endPoint) {
    if (!network?.edges.length) return null;
    const start = findNearestBikeRoutePoint(network, startPoint);
    const end = findNearestBikeRoutePoint(network, endPoint);
    if (!start || !end) return null;

    const startId = network.coordinates.length;
    const endId = startId + 1;
    const adjacency = network.adjacency.slice();
    adjacency.push([], []);
    const cloned = new Set([startId, endId]);
    const ensureCloned = (idx) => {
        if (!cloned.has(idx)) {
            adjacency[idx] = adjacency[idx].slice();
            cloned.add(idx);
        }
    };
    const addTemporaryEdge = (from, to, distance) => {
        ensureCloned(from);
        ensureCloned(to);
        adjacency[from].push({ to, distance });
        adjacency[to].push({ to: from, distance });
    };

    addTemporaryEdge(startId, start.edge.from, start.edge.distance * start.fraction);
    addTemporaryEdge(startId, start.edge.to, start.edge.distance * (1 - start.fraction));
    addTemporaryEdge(endId, end.edge.from, end.edge.distance * end.fraction);
    addTemporaryEdge(endId, end.edge.to, end.edge.distance * (1 - end.fraction));
    if (start.edge.from === end.edge.from && start.edge.to === end.edge.to ||
        start.edge.from === end.edge.to && start.edge.to === end.edge.from) {
        addTemporaryEdge(startId, endId, start.edge.distance * Math.abs(start.fraction - end.fraction));
    }

    const distances = new Float64Array(adjacency.length);
    distances.fill(Infinity);
    const previous = new Int32Array(adjacency.length);
    previous.fill(-1);
    const heap = [];
    const push = (item) => {
        heap.push(item);
        let index = heap.length - 1;
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (heap[parent].distance <= item.distance) break;
            heap[index] = heap[parent];
            index = parent;
        }
        heap[index] = item;
    };
    const pop = () => {
        const first = heap[0];
        const last = heap.pop();
        if (heap.length > 0) {
            let index = 0;
            while (true) {
                const left = index * 2 + 1;
                const right = left + 1;
                if (left >= heap.length) break;
                const child = right < heap.length && heap[right].distance < heap[left].distance ? right : left;
                if (heap[child].distance >= last.distance) break;
                heap[index] = heap[child];
                index = child;
            }
            heap[index] = last;
        }
        return first;
    };

    distances[startId] = 0;
    push({ id: startId, distance: 0 });
    while (heap.length > 0) {
        const current = pop();
        if (current.distance !== distances[current.id]) continue;
        if (current.id === endId) break;
        adjacency[current.id].forEach(edge => {
            const distance = current.distance + edge.distance;
            if (distance < distances[edge.to]) {
                distances[edge.to] = distance;
                previous[edge.to] = current.id;
                push({ id: edge.to, distance });
            }
        });
    }
    if (!Number.isFinite(distances[endId])) return null;

    const path = [];
    for (let id = endId; id >= 0; id = previous[id]) {
        path.push(id);
        if (id === startId) break;
    }
    if (path[path.length - 1] !== startId) return null;
    path.reverse();

    const pathCoordinates = path.map(id => id === startId
        ? start.coordinate
        : id === endId ? end.coordinate : network.coordinates[id]);
    const routeCoordinates = [[startPoint.lat, startPoint.lon], ...pathCoordinates, [endPoint.lat, endPoint.lon]];
    const compactCoordinates = routeCoordinates.filter((coordinate, index) => {
        if (index === 0) return true;
        const previousCoordinate = routeCoordinates[index - 1];
        return haversineMeters(
            coordinate[0], coordinate[1],
            previousCoordinate[0], previousCoordinate[1]
        ) >= 0.5;
    });
    let distanceMeters = 0;
    for (let index = 1; index < compactCoordinates.length; index += 1) {
        distanceMeters += haversineMeters(
            compactCoordinates[index - 1][0], compactCoordinates[index - 1][1],
            compactCoordinates[index][0], compactCoordinates[index][1]
        );
    }
    return {
        coords: compactCoordinates,
        distanceMeters,
        startConnectorMeters: start.distance,
        endConnectorMeters: end.distance,
        laneStartCoord: start.coordinate,
        laneEndCoord: end.coordinate
    };
}

async function fetchBikeStreetPath(fromLat, fromLon, toLat, toLon) {
    if (typeof fetch !== 'function') return null;
    if (!Number.isFinite(fromLat) || !Number.isFinite(fromLon) || !Number.isFinite(toLat) || !Number.isFinite(toLon)) {
        return null;
    }
    const key = `${fromLat.toFixed(5)},${fromLon.toFixed(5)}->${toLat.toFixed(5)},${toLon.toFixed(5)}`;
    if (bikeStreetRouteCache.has(key)) return bikeStreetRouteCache.get(key);
    if (Date.now() < bikeRouterCooldownUntilMs) return null;

    const baseUrl = (globalThis.APP_CONFIG?.API?.bikeRouterBaseUrl || BIKE_ROUTER_DEFAULT_URL).replace(/\/+$/, '');
    const url = `${baseUrl}/${fromLon.toFixed(6)},${fromLat.toFixed(6)};${toLon.toFixed(6)},${toLat.toFixed(6)}?overview=full&geometries=geojson`;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
        ? setTimeout(() => controller.abort(), BIKE_ROUTE_TIMEOUT_MS)
        : null;
    try {
        const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
        if (res?.status === 429) {
            bikeRouterCooldownUntilMs = Date.now() + 45000;
            return null;
        }
        if (!res?.ok) return null;
        const data = await res.json();
        const best = data?.routes?.[0];
        const raw = best?.geometry?.coordinates;
        if (!Array.isArray(raw) || raw.length < 2) return null;
        const coords = raw
            .map(pt => [Number(pt[1]), Number(pt[0])])
            .filter(pt => Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
        if (coords.length < 2) return null;
        let distanceMeters = Number(best?.distance);
        if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
            distanceMeters = 0;
            for (let i = 1; i < coords.length; i += 1) {
                distanceMeters += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
            }
        }
        const out = { coords, distanceMeters: Math.round(distanceMeters) };
        if (bikeStreetRouteCache.size >= BIKE_ROUTE_CACHE_MAX) {
            const oldest = bikeStreetRouteCache.keys().next().value;
            if (oldest !== undefined) bikeStreetRouteCache.delete(oldest);
        }
        bikeStreetRouteCache.set(key, out);
        return out;
    } catch {
        return null;
    } finally {
        if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
    }
}

function updateBikeRouteMetrics(route, bikeLeg, newCoords, newDistMeters, usesBikeLane) {
    const oldDist = Number(bikeLeg.distanceMeters) || 0;
    const oldMin = Number(bikeLeg.durationMin) || 0;
    const newDist = Math.max(50, Math.round(newDistMeters));
    const newMin = Math.max(2, Math.round(newDist / 230));
    bikeLeg.coords = newCoords;
    bikeLeg.distanceMeters = newDist;
    bikeLeg.durationMin = newMin;
    bikeLeg.usesBikeLane = usesBikeLane;

    if (Number.isFinite(route.distanceMeters) && oldDist > 0) {
        route.distanceMeters = Math.max(newDist, route.distanceMeters - oldDist + newDist);
    }
    if (Number.isFinite(route.durationMin) && oldMin > 0) {
        route.durationMin = Math.max(newMin, route.durationMin - oldMin + newMin);
    }
    const kmLabel = `${Math.round((newDist / 1000) * 10) / 10} km`;
    if (Array.isArray(route.summaryPills)) {
        const bikePill = route.summaryPills.find(p => p && p.icon === '🚲');
        if (bikePill) bikePill.text = `Ecobici (${kmLabel})`;
    }
    if (Array.isArray(route.steps)) {
        const bikeStep = route.steps.find(s => s && s.icon === '🚲');
        if (bikeStep) {
            const destName = bikeLeg.toName || 'la estación destino';
            bikeStep.text = usesBikeLane
                ? `Pedalear ${formatDistanceText(newDist)} por ciclovías hasta Estación ${destName} (~${newMin} min)`
                : `Pedalear ${formatDistanceText(newDist)} por calles hasta Estación ${destName} (~${newMin} min)`;
        }
    }
}

// Prioriza ciclovías si el desvío frente a calles directas no supera el margen configurado (default 35 %).
// Además rutea por calles los conectores largos (> 80 m) entre estación y ciclovía para evitar líneas rectas.
async function enrichBikeRouteWithStreetOrLane(route) {
    if (!route || route.type !== 'bike' || !Array.isArray(route.legs)) return route;
    const bikeLeg = route.legs.find(l => l && l.mode === 'bike');
    if (!bikeLeg || !Array.isArray(bikeLeg.stops) || bikeLeg.stops.length < 2) return route;
    const stO = bikeLeg.stops[0];
    const stD = bikeLeg.stops[1];
    if (!Number.isFinite(Number(stO?.lat)) || !Number.isFinite(Number(stD?.lat))) return route;

    const streetPath = await fetchBikeStreetPath(Number(stO.lat), Number(stO.lon), Number(stD.lat), Number(stD.lon));
    if (!streetPath) return route;

    const laneDist = Number(bikeLeg.distanceMeters) || Infinity;
    const maxDetourRatio = getBikeLaneMaxDetourRatio();

    if (laneDist <= streetPath.distanceMeters * maxDetourRatio) {
        // Conservar ciclovía, pero rutear por calles los conectores largos (> 80 m) desde/hasta las estaciones.
        let coords = Array.isArray(bikeLeg.coords) ? bikeLeg.coords.slice() : [];
        const needStartConn = Number(bikeLeg._startConnectorMeters) > BIKE_CONNECTOR_STREET_MIN_M && Array.isArray(bikeLeg._laneStartCoord);
        const needEndConn = Number(bikeLeg._endConnectorMeters) > BIKE_CONNECTOR_STREET_MIN_M && Array.isArray(bikeLeg._laneEndCoord);
        if ((needStartConn || needEndConn) && coords.length >= 2) {
            const [startConn, endConn] = await Promise.all([
                needStartConn ? fetchBikeStreetPath(Number(stO.lat), Number(stO.lon), bikeLeg._laneStartCoord[0], bikeLeg._laneStartCoord[1]) : null,
                needEndConn ? fetchBikeStreetPath(bikeLeg._laneEndCoord[0], bikeLeg._laneEndCoord[1], Number(stD.lat), Number(stD.lon)) : null
            ]);
            if (startConn?.coords?.length >= 2) {
                coords = [...startConn.coords, ...coords.slice(1)];
            }
            if (endConn?.coords?.length >= 2) {
                coords = [...coords.slice(0, -1), ...endConn.coords];
            }
            let totalM = 0;
            for (let i = 1; i < coords.length; i += 1) {
                totalM += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
            }
            if (totalM <= streetPath.distanceMeters * maxDetourRatio) {
                updateBikeRouteMetrics(route, bikeLeg, coords, totalM, true);
                return route;
            }
        } else {
            bikeLeg.usesBikeLane = true;
            return route;
        }
    }

    // Si la ciclovía implica un desvío grande (> 35 %), usar la ruta directa en bici por calles.
    updateBikeRouteMetrics(route, bikeLeg, streetPath.coords, streetPath.distanceMeters, false);
    return route;
}

function findBikeRoute(origin, destination, _distDirect) {
    const bikes = Array.isArray(globalThis.cache?.bike) ? globalThis.cache.bike : [];
    if (bikes.length === 0) return null;

    // Estaciones dentro del máximo de cuadras elegido (alrededor del origen y del destino)
    const maxWalkRadius = getMaxWalkRadiusMeters();
    const nearOrigin = bikes
        .map(b => ({ ...b, d: haversineMeters(origin.lat, origin.lon, b.lat, b.lon) }))
        .filter(b => b.d <= maxWalkRadius)
        .sort((a, b) => a.d - b.d);

    const nearDest = bikes
        .map(b => ({ ...b, d: haversineMeters(destination.lat, destination.lon, b.lat, b.lon) }))
        .filter(b => b.d <= maxWalkRadius)
        .sort((a, b) => a.d - b.d);

    if (nearOrigin.length === 0 || nearDest.length === 0) return null;

    // Priorizar estación con bicis disponibles en origen; si ninguna tiene, tomar la más cercana
    const originWithBikes = nearOrigin.filter(b => Number(b.num_bikes_available || 0) > 0);
    const stO = originWithBikes.length > 0 ? originWithBikes[0] : nearOrigin[0];

    // Priorizar estación con anclajes disponibles en destino; si ninguna tiene, tomar la más cercana
    const destWithDocks = nearDest.filter(b => Number(b.num_docks_available || 0) > 0);
    const stD = destWithDocks.length > 0 ? destWithDocks[0] : nearDest[0];

    if (stO.station_id === stD.station_id) return null;
    if (stO.d + stD.d > maxWalkRadius) return null;

    const walk1Dist = Math.round(stO.d * 1.25);
    const walk1Min = Math.max(1, Math.round(walk1Dist / 80));
    const walk2Dist = Math.round(stD.d * 1.25);
    const walk2Min = Math.max(1, Math.round(walk2Dist / 80));

    const network = getBikeRouteNetwork(globalThis.cache?.bikeRoutes);
    const bikePath = findBikeLanePath(network, stO, stD);
    if (!bikePath) return null;
    const bikeRouteCoords = bikePath.coords;
    const bikeDist = Math.round(bikePath.distanceMeters);
    const bikeMin = Math.max(2, Math.round(bikeDist / 230)); // ~14 km/h en bici

    const bikeStops = [
        { id: stO.station_id, name: stO.name, lat: stO.lat, lon: stO.lon, role: 'board' },
        { id: stD.station_id, name: stD.name, lat: stD.lat, lon: stD.lon, role: 'alight' }
    ];

    const totalDurationMin = walk1Min + 2 + bikeMin + walk2Min; // 2 min desbloqueo

    return {
        id: 'ecobici',
        type: 'bike',
        title: 'Ecobici',
        durationMin: totalDurationMin,
        distanceMeters: walk1Dist + bikeDist + walk2Dist,
        summaryPills: [
            { icon: '🚶', text: `${walk1Min}m`, color: '#64748b' },
            { icon: '🚲', text: `Ecobici (${Math.round(bikeDist / 1000 * 10) / 10} km)`, color: '#10b981' },
            { icon: '🚶', text: `${walk2Min}m`, color: '#64748b' }
        ],
        legs: [
            {
                mode: 'walk',
                distanceMeters: walk1Dist,
                durationMin: walk1Min,
                fromName: origin.label || 'Origen',
                toName: `Estación ${stO.name}`,
                coords: [[origin.lat, origin.lon], [stO.lat, stO.lon]]
            },
            {
                mode: 'bike',
                color: '#10b981',
                fromName: stO.name,
                toName: stD.name,
                durationMin: bikeMin,
                distanceMeters: bikeDist,
                usesBikeLane: true,
                _startConnectorMeters: bikePath.startConnectorMeters,
                _endConnectorMeters: bikePath.endConnectorMeters,
                _laneStartCoord: bikePath.laneStartCoord,
                _laneEndCoord: bikePath.laneEndCoord,
                coords: bikeRouteCoords,
                stops: bikeStops
            },
            {
                mode: 'walk',
                distanceMeters: walk2Dist,
                durationMin: walk2Min,
                fromName: `Estación ${stD.name}`,
                toName: destination.label || 'Destino',
                coords: [[stD.lat, stD.lon], [destination.lat, destination.lon]]
            }
        ],
        steps: [
            { icon: '🚶', text: `Caminar ${formatDistanceText(walk1Dist)} a Estación Ecobici ${stO.name}` },
            { icon: '🚲', text: `Pedalear ${formatDistanceText(bikeDist)} por ciclovías hasta Estación ${stD.name} (~${bikeMin} min)` },
            { icon: '🚶', text: `Anclar bici y caminar ${formatDistanceText(walk2Dist)} hasta destino` }
        ]
    };
}

Object.assign(globalThis, { bikeRouteNetworkCache, BIKE_ROUTE_SNAP_DISTANCE_M, getBikeRouteNetwork, findNearestBikeRoutePoint, findBikeLanePath, findBikeRoute, fetchBikeStreetPath, enrichBikeRouteWithStreetOrLane });
export { bikeRouteNetworkCache, BIKE_ROUTE_SNAP_DISTANCE_M, getBikeRouteNetwork, findNearestBikeRoutePoint, findBikeLanePath, findBikeRoute, fetchBikeStreetPath, enrichBikeRouteWithStreetOrLane };
