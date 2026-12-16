// Arribos en vivo (GPS colectivos, subte, tren) y cálculo de cuándo salir para llegar justo.
import { haversineMeters, projectPointOntoPolyline, computeBearingDeg, angleDiffDeg } from '../../shared/geo.js';
import { formatDistanceText, parseBusLineParts } from '../../shared/format.js';
import { escapeHtml, normalizeText, getBaseStopId } from '../../shared/utils.js';
import { directionsState } from './state.js';

// ─── Arribos en vivo y cálculo de "cuándo salir para llegar justo" ───────────

const BUS_COMMERCIAL_SPEED_MS = 220 / 60; // ~13.2 km/h promedio AMBA (consistente con el planificador)
const BUS_APPROACH_MAX_OFFSET_M = 250;
const BUS_APPROACH_MAX_DISTANCE_M = 6000;
const BUS_NEAR_FOCUS_DISTANCE_M = 2500;
const BUS_NEAR_FOCUS_MAX_ETA_MIN = 10;
const BUS_PASSED_TOLERANCE_M = 60;
const BUS_MAX_BEARING_DIFF_DEG = 90;
const BUS_TRACKED_VEHICLES_LIMIT = 2;
const DIRECTIONS_TIMING_TICK_MS = 15000;

function getBusVehicleBearing(vehicle) {
    const raw = Number(vehicle?.bearing ?? vehicle?.vehicle?.position?.bearing ?? vehicle?._derivedBearing);
    return Number.isFinite(raw) ? ((raw % 360) + 360) % 360 : null;
}

function classifyExplicitBusDirectionTag(headsign) {
    const norm = typeof normalizeText === 'function' ? normalizeText(headsign) : String(headsign || '').toLowerCase();
    if (!norm) return null;
    const hasIda = /\bida\b/.test(norm);
    const hasVuelta = /\b(?:vuelta|regreso)\b/.test(norm);
    if (hasIda && !hasVuelta) return 'ida';
    if (hasVuelta && !hasIda) return 'vuelta';
    return null;
}

function isBusHeadsignOpposite(vehicleHeadsign, legHeadsign) {
    const vTag = classifyExplicitBusDirectionTag(vehicleHeadsign);
    const lTag = classifyExplicitBusDirectionTag(legHeadsign);
    return !!(vTag && lTag && vTag !== lTag);
}

function normalizeDirectionStationKey(name) {
    if (typeof globalThis.canonicalStationKey === 'function') return globalThis.canonicalStationKey(name);
    return normalizeText(name);
}

function stationDestinationMatchesList(destName, candidateNames) {
    if (!destName || !Array.isArray(candidateNames) || candidateNames.length === 0) return false;
    const destKey = normalizeDirectionStationKey(destName);
    if (!destKey || destKey === '-') return false;
    return candidateNames.some(candidate => {
        const candKey = normalizeDirectionStationKey(candidate);
        if (!candKey) return false;
        return destKey === candKey || destKey.includes(candKey) || candKey.includes(destKey);
    });
}

function filterArrivalsByDirection(rows, getDestination, downstreamStopNames, upstreamStopNames, headsign) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const forwardTargets = [
        ...(Array.isArray(downstreamStopNames) ? downstreamStopNames : []),
        ...(headsign && headsign !== 'Cabecera' ? [headsign] : [])
    ];
    const backwardTargets = Array.isArray(upstreamStopNames) ? upstreamStopNames : [];
    if (forwardTargets.length === 0 && backwardTargets.length === 0) return rows;

    const forward = [];
    const unclassified = [];
    let backwardCount = 0;

    for (const row of rows) {
        const dest = getDestination(row);
        if (stationDestinationMatchesList(dest, forwardTargets)) {
            forward.push(row);
        } else if (stationDestinationMatchesList(dest, backwardTargets)) {
            backwardCount += 1;
        } else {
            unclassified.push(row);
        }
    }

    if (forward.length > 0) return forward;
    if (backwardCount > 0 && unclassified.length === 0) return [];
    return unclassified;
}

function getSubteLegArrivals(leg, nowTs) {
    const byBaseStop = globalThis.cache?.subteForecastByBaseStop || {};
    const byName = globalThis.cache?.subteForecastByName || {};
    const stopId = leg.boardStopId || leg.stops?.find(s => s.role === 'board')?.id || '';
    const rawStopName = leg.boardStopName || leg.stops?.find(s => s.role === 'board')?.name
        || (leg.fromName || '').replace(/^Estación\s+/i, '').trim();

    const baseId = stopId
        ? (typeof getBaseStopId === 'function' ? getBaseStopId(stopId) : String(stopId).replace(/[NSEO]$/i, ''))
        : '';
    const normName = typeof normalizeText === 'function' ? normalizeText(rawStopName) : rawStopName.toLowerCase();
    const rawList = (baseId && byBaseStop[baseId]?.length ? byBaseStop[baseId] : null)
        || (normName && byName[normName]?.length ? byName[normName] : null)
        || [];

    if (rawList.length === 0) return [];

    const lineId = leg.lineId || '';
    const lineShort = (leg.lineName || '').replace(/^Línea\s*/i, '').trim().toUpperCase();

    const lineFiltered = rawList.filter(item => {
        if (!item || !Number.isFinite(Number(item.arrivalTime))) return false;
        const arrivalTime = Number(item.arrivalTime);
        if (arrivalTime < nowTs - 30 || arrivalTime > nowTs + 7200) return false;
        if (lineId && item.routeId) return item.routeId === lineId;
        if (lineShort && item.routeShort) return String(item.routeShort).toUpperCase() === lineShort;
        if (lineShort && item.routeId) return String(item.routeId).toUpperCase().endsWith(lineShort);
        return true;
    });

    const dirFiltered = filterArrivalsByDirection(
        lineFiltered,
        item => item.destination,
        leg.downstreamStopNames,
        leg.upstreamStopNames,
        leg.headsign
    );

    const sorted = [...dirFiltered].sort((a, b) => a.arrivalTime - b.arrivalTime);
    const deduped = [];
    const seenTrips = new Set();
    for (const item of sorted) {
        const tripKey = item.tripId && item.tripId !== '-' ? item.tripId : `t:${item.arrivalTime}`;
        if (seenTrips.has(tripKey)) continue;
        seenTrips.add(tripKey);
        const etaSec = Math.max(0, Math.round(item.arrivalTime - nowTs));
        deduped.push({
            etaSec,
            etaMin: Math.max(0, Math.round(etaSec / 60)),
            arrivalTs: item.arrivalTime,
            destination: item.destination || leg.headsign || '',
            isAtPlatform: !!item.isAtPlatform || etaSec <= 20,
            source: 'live'
        });
        if (deduped.length >= 4) break;
    }
    return deduped;
}

function getTrainLegArrivals(leg, nowTs) {
    const arrivalsByStation = globalThis.cache?.trainArrivalsByStation || {};
    const stopId = leg.boardStopId || leg.stops?.find(s => s.role === 'board')?.id || '';
    const rawStopName = leg.boardStopName || leg.stops?.find(s => s.role === 'board')?.name
        || (leg.fromName || '').replace(/^Estación\s+/i, '').trim();

    let entry = (stopId && arrivalsByStation[stopId]) || (rawStopName && arrivalsByStation[rawStopName]) || null;
    if (!entry && rawStopName) {
        const targetKey = normalizeDirectionStationKey(rawStopName);
        for (const [k, v] of Object.entries(arrivalsByStation)) {
            const keyNorm = normalizeDirectionStationKey(k);
            if (keyNorm && targetKey && (keyNorm === targetKey || keyNorm.includes(targetKey) || targetKey.includes(keyNorm))) {
                entry = v;
                break;
            }
        }
    }
    const data = entry?.data;
    const rawArrivals = Array.isArray(data?.arrivals) ? data.arrivals : [];
    if (rawArrivals.length === 0) return [];

    const dataTs = Number(data?.timestamp);
    const validRows = [];
    for (const a of rawArrivals) {
        const estTs = Number(a.estimatedArrivalTs);
        const rawEta = Number(a.etaSeconds);
        let etaSec = Number.NaN;
        if (Number.isFinite(estTs) && estTs > 0) {
            etaSec = estTs - nowTs;
        } else if (Number.isFinite(rawEta)) {
            const ageOffset = (Number.isFinite(dataTs) && dataTs > 0 && Math.abs(nowTs - dataTs) <= 600)
                ? Math.max(0, nowTs - dataTs)
                : 0;
            etaSec = rawEta - ageOffset;
        }
        if (!Number.isFinite(etaSec) || etaSec < -30 || etaSec > 7200) continue;
        validRows.push({
            ...a,
            _etaSec: Math.max(0, Math.round(etaSec))
        });
    }

    const dirFiltered = filterArrivalsByDirection(
        validRows,
        item => item.destino,
        leg.downstreamStopNames,
        leg.upstreamStopNames,
        leg.headsign
    );

    return dirFiltered
        .sort((a, b) => a._etaSec - b._etaSec)
        .slice(0, 4)
        .map(item => ({
            etaSec: item._etaSec,
            etaMin: Math.max(0, Math.round(item._etaSec / 60)),
            arrivalTs: nowTs + item._etaSec,
            destination: item.destino || leg.headsign || '',
            plataforma: item.plataforma || '',
            isAtPlatform: item._etaSec <= 20,
            source: 'live'
        }));
}

// Geometría y parsing de líneas viven en js/shared/geo.js y js/shared/format.js.

function getBusLegArrivals(leg, nowTs) {
    const vehicles = Array.isArray(globalThis.cache?.bus) ? globalThis.cache.bus : [];
    if (vehicles.length === 0) return [];

    const boardStop = (leg.stops || []).find(s => s.role === 'board');
    const firstCoord = Array.isArray(leg.coords) && leg.coords.length > 0 ? leg.coords[0] : null;
    const boardLat = Number(boardStop?.lat ?? firstCoord?.[0]);
    const boardLon = Number(boardStop?.lon ?? firstCoord?.[1]);
    if (!Number.isFinite(boardLat) || !Number.isFinite(boardLon)) return [];

    const legParts = parseBusLineParts(leg.lineName);
    if (!legParts.base) return [];

    const hasLegDirection = leg.directionId !== null && leg.directionId !== undefined && Number.isFinite(Number(leg.directionId));
    const legDirection = hasLegDirection ? Number(leg.directionId) : null;

    // Preparar polilínea combinada (approachCoords + tramo de viaje) si está disponible
    const approachCoords = Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2
        ? leg.approachCoords
        : null;
    const downstreamCoords = Array.isArray(leg.coords) && leg.coords.length >= 2 ? leg.coords : null;

    let combinedPolyline = null;
    let boardDistFromStart = 0;
    if (approachCoords) {
        combinedPolyline = approachCoords.slice();
        for (let i = 1; i < combinedPolyline.length; i += 1) {
            boardDistFromStart += haversineMeters(
                Number(combinedPolyline[i - 1][0]), Number(combinedPolyline[i - 1][1]),
                Number(combinedPolyline[i][0]), Number(combinedPolyline[i][1])
            );
        }
        if (downstreamCoords) {
            // Agregar hasta 1.5 km aguas abajo para detectar y descartar colectivos que ya pasaron la parada
            let downAcc = 0;
            let prevPt = combinedPolyline[combinedPolyline.length - 1];
            for (let i = 0; i < downstreamCoords.length; i += 1) {
                const pt = downstreamCoords[i];
                const step = haversineMeters(Number(prevPt[0]), Number(prevPt[1]), Number(pt[0]), Number(pt[1]));
                if (step < 1) continue;
                combinedPolyline.push(pt);
                downAcc += step;
                prevPt = pt;
                if (downAcc >= 1500) break;
            }
        }
    }

    // Rumbo inicial de respaldo si no tenemos approachCoords
    let fallbackForwardBearing = null;
    if (!combinedPolyline && downstreamCoords) {
        let targetPt = downstreamCoords[downstreamCoords.length - 1];
        for (let i = 1; i < downstreamCoords.length; i += 1) {
            const d = haversineMeters(boardLat, boardLon, Number(downstreamCoords[i][0]), Number(downstreamCoords[i][1]));
            if (d >= 80) {
                targetPt = downstreamCoords[i];
                break;
            }
        }
        fallbackForwardBearing = computeBearingDeg(boardLat, boardLon, Number(targetPt[0]), Number(targetPt[1]));
    }

    // Determinar timestamp máximo del feed para ignorar reportes viejos solo si el feed es actual,
    // y si esta línea reporta dirección en el feed en vivo (para no mezclar unidades sin sentido).
    let maxFeedTs = 0;
    let hasAnyVehicleDirectionForBase = false;
    for (const v of vehicles) {
        const ts = Number(v?.timestamp);
        if (Number.isFinite(ts) && ts > maxFeedTs) maxFeedTs = ts;
        if (!hasAnyVehicleDirectionForBase && v?.direction !== null && v?.direction !== undefined && v?.direction !== '' && Number.isFinite(Number(v.direction))) {
            const vDisp = typeof getBusDisplayLine === 'function'
                ? getBusDisplayLine(v)
                : String(v?.route_short_name || '');
            if (parseBusLineParts(vDisp).base === legParts.base) {
                hasAnyVehicleDirectionForBase = true;
            }
        }
    }
    const feedIsCurrent = maxFeedTs > 0 && Math.abs(nowTs - maxFeedTs) <= 600;

    const candidates = [];
    const seenVehicles = new Set();

    for (const vehicle of vehicles) {
        const vLat = Number(vehicle?.latitude ?? vehicle?.vehicle?.position?.latitude);
        const vLon = Number(vehicle?.longitude ?? vehicle?.vehicle?.position?.longitude);
        if (!Number.isFinite(vLat) || !Number.isFinite(vLon)) continue;

        const vDisplay = typeof getBusDisplayLine === 'function'
            ? getBusDisplayLine(vehicle)
            : String(vehicle?.route_short_name || '');
        const vParts = parseBusLineParts(vDisplay);
        if (!vParts.base || vParts.base !== legParts.base) continue;
        const exactBranch = !legParts.branch || !vParts.branch || legParts.branch === vParts.branch;

        const vBearing = getBusVehicleBearing(vehicle);
        const vDir = vehicle?.direction;
        const hasVehicleDir = vDir !== null && vDir !== undefined && vDir !== '' && Number.isFinite(Number(vDir));
        if (hasLegDirection) {
            if (hasVehicleDir) {
                if (Number(vDir) !== legDirection) continue;
            } else if (hasAnyVehicleDirectionForBase && vBearing === null) {
                // La línea sí informa sentido pero esta unidad no trae direction ni rumbo: evitar sentido contrario.
                continue;
            }
        }

        if (isBusHeadsignOpposite(vehicle?.trip_headsign, leg?.headsign)) {
            continue;
        }

        const vTs = Number(vehicle?.timestamp);
        if (feedIsCurrent && Number.isFinite(vTs) && vTs > 0 && (nowTs - vTs) > 600) {
            continue;
        }

        let remainingMeters = null;

        if (combinedPolyline) {
            // Filtro rápido de caja para evitar proyectar colectivos a > 7 km
            if (haversineMeters(vLat, vLon, boardLat, boardLon) > BUS_APPROACH_MAX_DISTANCE_M + 1000) continue;
            const proj = projectPointOntoPolyline(combinedPolyline, vLat, vLon);
            if (!proj || proj.offsetMeters > BUS_APPROACH_MAX_OFFSET_M) continue;
            const delta = boardDistFromStart - proj.distAlongMeters;
            if (delta < -BUS_PASSED_TOLERANCE_M || delta > BUS_APPROACH_MAX_DISTANCE_M) continue;
            if (vBearing !== null && proj.segmentBearing !== null && angleDiffDeg(vBearing, proj.segmentBearing) > BUS_MAX_BEARING_DIFF_DEG) {
                continue;
            }
            remainingMeters = Math.max(0, delta);
        } else {
            const directDist = haversineMeters(vLat, vLon, boardLat, boardLon);
            if (directDist > 5000) continue;
            if (fallbackForwardBearing !== null) {
                if (directDist > 120) {
                    const bearingToStop = computeBearingDeg(vLat, vLon, boardLat, boardLon);
                    if (bearingToStop === null || angleDiffDeg(bearingToStop, fallbackForwardBearing) > 75) {
                        continue;
                    }
                }
                if (vBearing !== null && angleDiffDeg(vBearing, fallbackForwardBearing) > BUS_MAX_BEARING_DIFF_DEG) {
                    continue;
                }
            }
            remainingMeters = Math.round(directDist * 1.25);
        }

        const vKey = String(vehicle?.id || vehicle?.vehicle?.id || `${vLat.toFixed(5)},${vLon.toFixed(5)}`);
        if (seenVehicles.has(vKey)) continue;
        seenVehicles.add(vKey);

        let etaSec;
        if (remainingMeters <= 80) {
            etaSec = 30;
        } else {
            const vSpeed = Number(vehicle?.speed);
            const effectiveSpeed = (Number.isFinite(vSpeed) && vSpeed > 2)
                ? Math.min(6.0, Math.max(2.8, 0.7 * BUS_COMMERCIAL_SPEED_MS + 0.3 * vSpeed))
                : BUS_COMMERCIAL_SPEED_MS;
            let rawEta = remainingMeters / effectiveSpeed;
            if (feedIsCurrent && Number.isFinite(vTs) && vTs > 0) {
                const ageSec = Math.max(0, nowTs - vTs);
                if (ageSec <= 180) rawEta = Math.max(0, rawEta - ageSec);
            }
            etaSec = Math.max(0, Math.round(rawEta));
        }

        candidates.push({
            etaSec,
            etaMin: Math.max(0, Math.round(etaSec / 60)),
            arrivalTs: nowTs + etaSec,
            remainingMeters: Math.round(remainingMeters),
            lat: vLat,
            lon: vLon,
            vehicleKey: vKey,
            destination: vehicle?.trip_headsign || leg.headsign || '',
            isAtPlatform: remainingMeters <= 80,
            source: 'gps',
            _exactBranch: exactBranch
        });
    }

    const exactMatches = candidates.filter(c => c._exactBranch);
    const pool = exactMatches.length > 0 ? exactMatches : candidates;
    return pool
        .sort((a, b) => a.etaSec - b.etaSec)
        .slice(0, 3)
        .map(({ _exactBranch, ...item }) => item);
}

function getLegUpcomingArrivals(leg, nowTs) {
    if (!leg) return { arrivals: [], source: 'none' };
    if (leg.mode === 'subte') {
        const arrivals = getSubteLegArrivals(leg, nowTs);
        return { arrivals, source: arrivals.length > 0 ? 'live' : 'none' };
    }
    if (leg.mode === 'train') {
        const arrivals = getTrainLegArrivals(leg, nowTs);
        return { arrivals, source: arrivals.length > 0 ? 'live' : 'none' };
    }
    if (leg.mode === 'bus') {
        const arrivals = getBusLegArrivals(leg, nowTs);
        return { arrivals, source: arrivals.length > 0 ? 'gps' : 'none' };
    }
    return { arrivals: [], source: 'none' };
}

function formatClockTimeAR(epochSeconds) {
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return '';
    if (typeof formatTimestamp === 'function') return formatTimestamp(epochSeconds);
    return new Date(epochSeconds * 1000).toLocaleTimeString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit'
    });
}

function getAccessWalkMetrics(route, firstNonWalkIndex) {
    const legs = Array.isArray(route?.legs) ? route.legs : [];
    const walkLegs = firstNonWalkIndex > 0
        ? legs.slice(0, firstNonWalkIndex).filter(l => l && l.mode === 'walk')
        : [];
    if (walkLegs.length === 0) {
        return { walkToStopMeters: 0, walkToStopMin: 0 };
    }
    let walkToStopMeters = 0;
    let walkToStopMin = 0;
    for (const w of walkLegs) {
        const dist = Math.max(0, Number(w.distanceMeters) || 0);
        walkToStopMeters += dist;
        const dur = Number(w.durationMin);
        if (Number.isFinite(dur) && dur > 0) {
            walkToStopMin += Math.round(dur);
        } else if (dist >= 30) {
            walkToStopMin += Math.max(1, Math.round(dist / 80));
        }
    }
    if (walkToStopMeters > 0 && walkToStopMeters < 30 && walkToStopMin <= 0) {
        return { walkToStopMeters, walkToStopMin: 0 };
    }
    return {
        walkToStopMeters: Math.round(walkToStopMeters),
        walkToStopMin: Math.max(0, walkToStopMin)
    };
}

function formatArrivalEtaShort(minutes, source) {
    const prefix = source === 'gps' ? '~' : '';
    if (!Number.isFinite(minutes)) return '-';
    if (minutes <= 0) return source === 'gps' ? 'Llegando' : 'Ahora';
    return `${prefix}${minutes} min`;
}

function formatArrivalWithDistance(arrival, source) {
    if (!arrival) return '-';
    const etaText = formatArrivalEtaShort(arrival.etaMin, source);
    if (source === 'gps' && Number.isFinite(arrival.remainingMeters)) {
        return `${etaText} (${formatDistanceText(arrival.remainingMeters)})`;
    }
    return etaText;
}

// Calcula en cuánto viene el próximo transporte, cuánto tardás en llegar a la parada
// y cuándo tenés que salir de donde estás para llegar justo.
function computeRouteDepartureTiming(route, nowMs = Date.now()) {
    if (!route || route.type === 'walk') return null;
    const legs = Array.isArray(route.legs) ? route.legs : [];
    const firstTransitIndex = legs.findIndex(leg => leg && leg.mode !== 'walk');
    if (firstTransitIndex < 0) return null;

    const firstTransit = legs[firstTransitIndex];
    const { walkToStopMeters, walkToStopMin } = getAccessWalkMetrics(route, firstTransitIndex);
    const rawBoardName = firstTransit.boardStopName
        || firstTransit.stops?.find(s => s.role === 'board')?.name
        || firstTransit.fromName
        || 'la parada';
    const boardStopName = firstTransit.mode === 'bus' && typeof formatBusStopName === 'function'
        ? formatBusStopName(rawBoardName)
        : rawBoardName;

    if (firstTransit.mode === 'bike') {
        const originStopId = firstTransit.stops?.[0]?.id;
        const bikeStation = originStopId !== undefined && originStopId !== null
            ? (globalThis.cache?.bike || []).find(s => String(s.station_id) === String(originStopId))
            : null;
        const bikesAvailable = bikeStation ? Number(bikeStation.num_bikes_available) : null;
        return {
            kind: 'bike',
            mode: 'bike',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            bikesAvailable: Number.isFinite(bikesAvailable) ? bikesAvailable : null,
            walkLabel: walkToStopMin === 0
                ? 'Ya estás en la estación'
                : `${walkToStopMin} min a la estación (${formatDistanceText(walkToStopMeters)})`
        };
    }

    const nowTs = Math.floor(nowMs / 1000);
    const { arrivals, source } = getLegUpcomingArrivals(firstTransit, nowTs);
    const walkLabel = walkToStopMin === 0
        ? 'Ya estás en la parada'
        : `${walkToStopMin} min${walkToStopMeters > 0 ? ` (${formatDistanceText(walkToStopMeters)})` : ''}`;

    if (arrivals.length === 0) {
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'no-data',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source: 'none',
            arrivals: [],
            trackedVehicle: null,
            trackedVehicles: [],
            nextArrivalMin: null,
            catchableArrivalMin: null,
            followingArrivalMin: null,
            leaveInMin: null,
            leaveAtTs: null,
            leaveAtText: '',
            missedNext: false,
            headline: walkToStopMin === 0
                ? 'Ya estás en la parada'
                : `${walkToStopMin} min a pie hasta la parada`,
            subline: firstTransit.mode === 'bus'
                ? 'Sin unidades acercándose en vivo'
                : 'Sin horarios en vivo en este momento',
            nextLabel: firstTransit.mode === 'bus' ? 'Sin datos GPS' : 'Sin horarios en vivo',
            walkLabel
        };
    }

    const first = arrivals[0];
    const nextArrivalMin = first.etaMin;
    const nextText = formatArrivalEtaShort(nextArrivalMin, source);
    const firstDetailText = formatArrivalWithDistance(first, source);
    const secondDetailText = arrivals[1] ? formatArrivalWithDistance(arrivals[1], source) : '';
    const catchableIndex = arrivals.findIndex(a => a.etaMin >= walkToStopMin);
    const boardStopObj = firstTransit.stops?.find(s => s.role === 'board');
    const boardLat = Number(boardStopObj?.lat ?? firstTransit.coords?.[0]?.[0]);
    const boardLon = Number(boardStopObj?.lon ?? firstTransit.coords?.[0]?.[1]);
    const trackedVehicles = arrivals
        .filter(a => Number.isFinite(a?.lat) && Number.isFinite(a?.lon))
        .slice(0, BUS_TRACKED_VEHICLES_LIMIT)
        .map((v, idx) => ({
            rank: idx + 1,
            lat: v.lat,
            lon: v.lon,
            remainingMeters: v.remainingMeters,
            etaMin: v.etaMin,
            etaSec: v.etaSec,
            vehicleKey: v.vehicleKey || null,
            boardLat: Number.isFinite(boardLat) ? boardLat : null,
            boardLon: Number.isFinite(boardLon) ? boardLon : null
        }));
    const trackedVehicle = trackedVehicles[0] || null;

    // Caso 0: ya estás en la parada (< 30 m)
    if (walkToStopMin === 0) {
        const followingArrivalMin = arrivals[1] ? arrivals[1].etaMin : null;
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'at-stop',
            walkToStopMin: 0,
            walkToStopMeters,
            boardStopName,
            source,
            arrivals,
            trackedVehicle,
            trackedVehicles,
            nextArrivalMin,
            catchableArrivalMin: nextArrivalMin,
            followingArrivalMin,
            leaveInMin: 0,
            leaveAtTs: nowTs,
            leaveAtText: formatClockTimeAR(nowTs),
            missedNext: false,
            headline: nextArrivalMin <= 0
                ? 'Está llegando ahora'
                : `Llega en ${nextText}`,
            subline: 'Ya estás en la parada',
            nextLabel: secondDetailText
                ? `${firstDetailText} · sig. ${secondDetailText}`
                : firstDetailText,
            walkLabel
        };
    }

    // Caso 1: llegás al primer transporte
    if (catchableIndex === 0) {
        const leaveInMin = Math.max(0, nextArrivalMin - walkToStopMin);
        const leaveAtTs = nowTs + leaveInMin * 60;
        const leaveAtText = formatClockTimeAR(leaveAtTs);
        const followingArrivalMin = arrivals[1] ? arrivals[1].etaMin : null;
        const status = leaveInMin === 0
            ? 'leave-now'
            : (leaveInMin <= 2 ? 'leave-soon' : 'leave-later');

        const headline = leaveInMin === 0
            ? 'Salí ahora'
            : `Salí en ${leaveInMin} min`;
        const subline = leaveInMin === 0
            ? 'Llegás justo a la parada'
            : `a las ${leaveAtText} para llegar justo`;
        const nextLabel = secondDetailText
            ? `${firstDetailText} · sig. ${secondDetailText}`
            : firstDetailText;

        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status,
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            arrivals,
            trackedVehicle,
            trackedVehicles,
            nextArrivalMin,
            catchableArrivalMin: nextArrivalMin,
            followingArrivalMin,
            leaveInMin,
            leaveAtTs,
            leaveAtText,
            missedNext: false,
            headline,
            subline,
            nextLabel,
            walkLabel
        };
    }

    // Caso 2: viene uno muy pronto y ya figura uno siguiente alcanzable en vivo
    if (catchableIndex > 0) {
        const target = arrivals[catchableIndex];
        const catchableArrivalMin = target.etaMin;
        const catchableText = formatArrivalEtaShort(catchableArrivalMin, source);
        const catchableDetailText = formatArrivalWithDistance(target, source);
        const leaveInMin = Math.max(0, catchableArrivalMin - walkToStopMin);
        const leaveAtTs = nowTs + leaveInMin * 60;
        const leaveAtText = formatClockTimeAR(leaveAtTs);
        const status = leaveInMin === 0 ? 'leave-now-next' : 'leave-later-next';

        const headline = leaveInMin === 0
            ? `Salí ahora (para el de ${catchableText})`
            : `Salí en ${leaveInMin} min`;
        const subline = leaveInMin === 0
            ? `Hay uno muy cerca (${nextText})`
            : `a las ${leaveAtText} · hay uno muy cerca (${nextText})`;
        const nextLabel = `${firstDetailText} · sig. ${catchableDetailText}`;

        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status,
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            arrivals,
            trackedVehicle,
            trackedVehicles,
            nextArrivalMin,
            catchableArrivalMin,
            followingArrivalMin: catchableArrivalMin,
            leaveInMin,
            leaveAtTs,
            leaveAtText,
            missedNext: true,
            headline,
            subline,
            nextLabel,
            walkLabel
        };
    }

    // Caso 3: solo hay arribos antes de lo que tardás caminando
    const deficitMin = walkToStopMin - nextArrivalMin;
    if (deficitMin <= 1 && nextArrivalMin >= 1) {
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'hurry',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            arrivals,
            trackedVehicle,
            trackedVehicles,
            nextArrivalMin,
            catchableArrivalMin: nextArrivalMin,
            followingArrivalMin: arrivals[1] ? arrivals[1].etaMin : null,
            leaveInMin: 0,
            leaveAtTs: nowTs,
            leaveAtText: formatClockTimeAR(nowTs),
            missedNext: false,
            headline: 'Salí ya · apurando llegás',
            subline: `Llega en ${nextText} y caminás ${walkToStopMin} min`,
            nextLabel: secondDetailText
                ? `${firstDetailText} · sig. ${secondDetailText}`
                : firstDetailText,
            walkLabel
        };
    }

    const isBusWithDist = firstTransit.mode === 'bus' && Number.isFinite(first.remainingMeters);
    const busHeadline = nextArrivalMin <= 0
        ? 'Colectivo llegando a la parada'
        : `Colectivo a ${nextText} de tu parada`;
    return {
        kind: 'transit',
        mode: firstTransit.mode,
        status: 'missed',
        walkToStopMin,
        walkToStopMeters,
        boardStopName,
        source,
        arrivals,
        trackedVehicle,
        trackedVehicles,
        nextArrivalMin,
        catchableArrivalMin: null,
        followingArrivalMin: arrivals[1] ? arrivals[1].etaMin : null,
        leaveInMin: 0,
        leaveAtTs: nowTs,
        leaveAtText: formatClockTimeAR(nowTs),
        missedNext: true,
        headline: isBusWithDist ? busHeadline : `Próximo en ${nextText}`,
        subline: isBusWithDist
            ? `Viene a ${formatDistanceText(first.remainingMeters)} · caminás ${walkToStopMin} min`
            : `Caminás ${walkToStopMin} min hasta la estación`,
        nextLabel: secondDetailText
            ? `${firstDetailText} · sig. ${secondDetailText}`
            : firstDetailText,
        walkLabel
    };
}

function getTimingToneClass(status) {
    if (status === 'leave-now' || status === 'leave-now-next' || status === 'at-stop' || status === 'leave-soon') {
        return 'is-now';
    }
    if (status === 'leave-later' || status === 'leave-later-next') return 'is-planned';
    if (status === 'hurry') return 'is-hurry';
    if (status === 'missed') return 'is-missed';
    return 'is-unknown';
}

function isTrackedBusNearForFocus(timing) {
    const tv = timing?.trackedVehicle;
    if (!tv || !Number.isFinite(tv.lat) || !Number.isFinite(tv.lon)) return false;
    const dist = Number(tv.remainingMeters);
    const eta = Number(tv.etaMin);
    return (Number.isFinite(dist) && dist <= BUS_NEAR_FOCUS_DISTANCE_M)
        || (Number.isFinite(eta) && eta <= BUS_NEAR_FOCUS_MAX_ETA_MIN);
}

function buildRouteTimingHtml(timing, options = {}) {
    if (!timing) return '';
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const routeIndex = Number.isInteger(options.routeIndex) ? options.routeIndex : null;
    const compact = !!options.compact;

    if (timing.kind === 'bike') {
        const bikesText = Number.isFinite(timing.bikesAvailable)
            ? `${timing.bikesAvailable} ${timing.bikesAvailable === 1 ? 'bici disponible' : 'bicis disponibles'}`
            : '';
        return `
            <div class="card-timing-box is-bike${compact ? ' is-compact' : ''}">
                <div class="card-timing-details">
                    <span class="card-timing-item">🚶 <strong>${safeHtml(timing.walkLabel)}</strong></span>
                    ${bikesText ? `<span class="card-timing-sep" aria-hidden="true">·</span><span class="card-timing-item">🚲 <strong>${safeHtml(bikesText)}</strong></span>` : ''}
                </div>
            </div>
        `;
    }

    const toneClass = getTimingToneClass(timing.status);
    const liveDot = timing.source === 'live'
        ? '<span class="timing-live-dot" title="Horario en vivo" aria-hidden="true"></span>'
        : (timing.source === 'gps' ? '<span class="timing-live-dot is-gps" title="Estimado por GPS en vivo" aria-hidden="true"></span>' : '');
    const trackedCount = Array.isArray(timing.trackedVehicles) ? timing.trackedVehicles.length : (timing.trackedVehicle ? 1 : 0);
    const nextPrefix = timing.source === 'gps'
        ? (trackedCount >= 2 && !compact ? 'Próximos (GPS): ' : 'Próximo: ')
        : 'Próximo: ';
    const actionIcon = timing.status === 'no-data' ? '🚶'
        : (timing.status === 'missed' ? (timing.mode === 'bus' ? '🚌' : '⏱️')
            : (timing.status === 'hurry' ? '🏃' : '🚪'));

    if (compact) {
        if (timing.status === 'no-data') {
            const noDataText = timing.walkToStopMin === 0
                ? 'Ya estás en la parada'
                : `${timing.walkToStopMin} min a pie hasta la parada${timing.walkToStopMeters > 0 ? ` (${formatDistanceText(timing.walkToStopMeters)})` : ''}`;
            return `
                <div class="card-timing-box is-compact ${toneClass}">
                    <div class="card-timing-compact-row">
                        <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(noDataText)}</span>
                    </div>
                </div>
            `;
        }
        const shortNext = formatArrivalEtaShort(timing.nextArrivalMin, timing.source);
        const compactNext = timing.source === 'none'
            ? ''
            : `<span class="card-timing-item">${liveDot}${safeHtml(nextPrefix)}<strong>${safeHtml(shortNext)}</strong></span>`;
        const compactWalk = timing.walkToStopMin > 0
            ? `<span class="card-timing-item">A la parada: <strong>${timing.walkToStopMin} min</strong></span>`
            : '';
        return `
            <div class="card-timing-box is-compact ${toneClass}">
                <div class="card-timing-compact-row">
                    <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(timing.headline)}</span>
                    ${compactNext ? `<span class="card-timing-sep" aria-hidden="true">·</span>${compactNext}` : ''}
                    ${compactWalk ? `<span class="card-timing-sep" aria-hidden="true">·</span>${compactWalk}` : ''}
                </div>
            </div>
        `;
    }

    const hasTrackedBus = timing.mode === 'bus'
        && timing.trackedVehicle
        && Number.isFinite(timing.trackedVehicle.lat)
        && Number.isFinite(timing.trackedVehicle.lon);
    const focusBtnLabel = trackedCount >= 2
        ? 'Ver los 2 colectivos y tu parada'
        : 'Ver el colectivo y tu parada';
    const focusBtnHtml = hasTrackedBus
        ? `<button type="button" class="card-timing-focus-btn" data-action="directions-focus-bus" data-action-arg="${routeIndex !== null ? routeIndex : ''}" data-action-stop="true">
               <span aria-hidden="true">📍</span>
               <span>${focusBtnLabel}</span>
           </button>`
        : '';

    return `
        <div class="card-timing-box ${toneClass}">
            <div class="card-timing-main">
                <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(timing.headline)}</span>
                ${timing.subline ? `<span class="card-timing-subline">${safeHtml(timing.subline)}</span>` : ''}
            </div>
            <div class="card-timing-details">
                <span class="card-timing-item">
                    ${liveDot}${safeHtml(nextPrefix)}<strong>${safeHtml(timing.nextLabel)}</strong>
                </span>
                <span class="card-timing-sep" aria-hidden="true">·</span>
                <span class="card-timing-item">
                    A la parada: <strong>${safeHtml(timing.walkLabel)}</strong>
                </span>
            </div>
            ${focusBtnHtml}
        </div>
    `;
}

function refreshDirectionsTimings() {
    const routes = directionsState.routes;
    if (!Array.isArray(routes) || routes.length === 0) return;
    const container = document.getElementById('directions-results');
    if (!container || typeof container.querySelectorAll !== 'function') return;

    const nowMs = Date.now();
    const isOptionsStep = directionsState.step === 'options';
    const slots = container.querySelectorAll('[data-timing-slot]');
    slots.forEach(slot => {
        const idx = Number(slot.dataset?.timingSlot ?? slot.getAttribute?.('data-timing-slot'));
        const route = routes[idx];
        if (!route) return;
        const timing = computeRouteDepartureTiming(route, nowMs);
        route._timing = timing;
        slot.innerHTML = buildRouteTimingHtml(timing, { routeIndex: idx, compact: isOptionsStep });
    });

    if (directionsState.step === 'route' && Number.isInteger(directionsState.selectedRouteIndex)) {
        const selectedRoute = routes[directionsState.selectedRouteIndex];
        if (selectedRoute && typeof renderDirectionsLiveOverlay === 'function') {
            renderDirectionsLiveOverlay(selectedRoute);
        }
    }
}

function stopDirectionsTimingLoop() {
    if (directionsState.timingRefreshTimer) {
        clearInterval(directionsState.timingRefreshTimer);
        directionsState.timingRefreshTimer = null;
    }
}

function startDirectionsTimingLoop() {
    stopDirectionsTimingLoop();
    if (typeof setInterval !== 'function') return;
    const timer = setInterval(() => {
        if (!directionsState.isOpen || !Array.isArray(directionsState.routes) || directionsState.routes.length === 0) {
            stopDirectionsTimingLoop();
            return;
        }
        refreshDirectionsTimings();
    }, DIRECTIONS_TIMING_TICK_MS);
    timer?.unref?.();
    directionsState.timingRefreshTimer = timer;
}

function syncWalkStepText(step, newDist, newDur) {
    if (!step || typeof step.text !== 'string') return;
    const distLabel = formatDistanceText(newDist);
    let text = step.text;
    if (/\b\d+(?:[.,]\d+)?\s*(?:km|m)\b/i.test(text)) {
        text = text.replace(/\b\d+(?:[.,]\d+)?\s*(?:km|m)\b/i, distLabel);
    }
    if (/\(~?\d+\s*min\)/i.test(text)) {
        text = text.replace(/\(~?\d+\s*min\)/i, `(~${newDur} min)`);
    }
    step.text = text;
}

function syncRouteAfterWalkEnrichment(route, walkLegIndex, routedDistanceMeters) {
    if (!route || !Number.isFinite(routedDistanceMeters) || routedDistanceMeters <= 0) return;
    const leg = route.legs?.[walkLegIndex];
    if (!leg || leg.mode !== 'walk') return;

    const oldDist = Number(leg.distanceMeters) || 0;
    const oldDur = Number(leg.durationMin) || 0;
    const newDist = Math.round(routedDistanceMeters);
    const newDur = Math.max(1, Math.round(newDist / 80));

    leg.distanceMeters = newDist;
    leg.durationMin = newDur;

    if (Number.isFinite(route.distanceMeters) && oldDist > 0) {
        route.distanceMeters = Math.max(newDist, route.distanceMeters - oldDist + newDist);
    }
    if (Number.isFinite(route.durationMin) && oldDur > 0) {
        route.durationMin = Math.max(1, route.durationMin - oldDur + newDur);
    }

    const walkLegOrdinal = route.legs
        .slice(0, walkLegIndex + 1)
        .filter(l => l && l.mode === 'walk').length - 1;

    // Actualizar la píldora de caminata correspondiente si existe
    if (Array.isArray(route.summaryPills)) {
        let seenWalkPills = 0;
        for (const pill of route.summaryPills) {
            if (pill.icon === '🚶') {
                if (seenWalkPills === walkLegOrdinal) {
                    pill.text = route.type === 'walk' ? `${newDur} min` : `${newDur}m`;
                    break;
                }
                seenWalkPills += 1;
            }
        }
    }

    // Mantener el paso a paso sincronizado con el recorrido peatonal real
    if (Array.isArray(route.steps)) {
        let seenWalkSteps = 0;
        for (const step of route.steps) {
            if (step?.icon === '🚶') {
                if (seenWalkSteps === walkLegOrdinal) {
                    syncWalkStepText(step, newDist, newDur);
                    break;
                }
                seenWalkSteps += 1;
            }
        }
    }
}

function enrichAccessWalkingLegsForRoutes(extraRoutes, routingId) {
    if (!Array.isArray(extraRoutes) || extraRoutes.length === 0) return;
    Promise.all(extraRoutes.map(async route => {
        if (!route || !Array.isArray(route.legs)) return false;
        const firstTransitIndex = route.legs.findIndex(leg => leg && leg.mode !== 'walk');
        if (firstTransitIndex <= 0) return false;
        const accessLeg = route.legs[0];
        if (!accessLeg || accessLeg.mode !== 'walk' || accessLeg._walkRouted) return false;
        if (!Array.isArray(accessLeg.coords) || accessLeg.coords.length < 2) return false;

        const start = accessLeg.coords[0];
        const end = accessLeg.coords[accessLeg.coords.length - 1];
        const routed = await fetchWalkingStreetPath(
            Number(start[0]), Number(start[1]),
            Number(end[0]), Number(end[1])
        );
        if (routed && Array.isArray(routed.coords) && routed.coords.length >= 2) {
            accessLeg.coords = routed.coords;
            accessLeg._walkRouted = true;
            if (routed.distanceMeters) {
                syncRouteAfterWalkEnrichment(route, 0, routed.distanceMeters);
            }
            return true;
        }
        return false;
    })).then(results => {
        if (!results.some(Boolean)) return;
        if (directionsState.routingRequestId !== routingId) return;
        if (!directionsState.isOpen) return;
        if (directionsState.step === 'options' && typeof renderDirectionsResults === 'function') {
            renderDirectionsResults();
        } else {
            refreshDirectionsTimings();
        }
    }).catch(() => {});
}

Object.assign(globalThis, { normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, getSubteLegArrivals, getTrainLegArrivals, getBusLegArrivals, getLegUpcomingArrivals, formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes, BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS });
export { normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, getSubteLegArrivals, getTrainLegArrivals, getBusLegArrivals, getLegUpcomingArrivals, formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes, BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS };
