// Arribos en vivo (GPS colectivos, subte, tren) y cálculo de cuándo salir para llegar justo.
import { haversineMeters, projectPointOntoPolyline, computeBearingDeg, angleDiffDeg } from '../../shared/geo.js';
import { formatDistanceText, parseBusLineParts } from '../../shared/format.js';
import { escapeHtml, normalizeText, getBaseStopId } from '../../shared/utils.js';
import { directionsState } from './state.js';

// ─── Arribos en vivo y cálculo de "cuándo salir para llegar justo" ───────────

const BUS_COMMERCIAL_SPEED_MS = 220 / 60; // ~13.2 km/h promedio AMBA (consistente con el planificador)
const BUS_APPROACH_MAX_OFFSET_M = 250;
const BUS_APPROACH_MAX_DISTANCE_M = 6000;
const BUS_NEAR_FOCUS_DISTANCE_M = 4500;
const BUS_NEAR_FOCUS_MAX_ETA_MIN = 20;
const BUS_HURRY_TOLERANCE_MIN = 1;
const BUS_PASSED_TOLERANCE_M = 60;
const BUS_MAX_BEARING_DIFF_DEG = 90;
const BUS_TRACKED_VEHICLES_LIMIT = 2;
const DIRECTIONS_TIMING_TICK_MS = 15000;

function readDirectionsNumericConfig(key, fallback, min = 0) {
    const raw = globalThis.APP_CONFIG?.DIRECTIONS?.[key];
    const num = Number(raw);
    return Number.isFinite(num) && num >= min ? num : fallback;
}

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

// Detecta si GCBA renumeró las letras de ramal de una línea en el feed en vivo respecto al GTFS
// (ej.: D1 tiene 60W/60V y el feed en vivo reporta 60A..60H con 0 coincidencia). En ese caso se
// filtra estrictamente por corredor + sentido para no ocultar todos los colectivos reales en vivo.
function detectLiveBusBranchSchemaMismatch(vehicles, baseLine, expectedBranches) {
    if (!Array.isArray(vehicles) || !baseLine || !(expectedBranches instanceof Set) || expectedBranches.size === 0) {
        return false;
    }
    const liveBranches = new Set();
    for (const v of vehicles) {
        const vDisp = typeof getBusDisplayLine === 'function'
            ? getBusDisplayLine(v)
            : String(v?.route_short_name || '');
        const parts = parseBusLineParts(vDisp);
        if (parts.base === baseLine && parts.branch) {
            liveBranches.add(parts.branch);
        }
    }
    if (liveBranches.size < 3) return false;
    for (const code of expectedBranches) {
        if (liveBranches.has(code)) return false;
    }
    return true;
}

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
    const selectedBranchRaw = String(leg.selectedBranch || '').trim();
    const selectedBranchParsed = selectedBranchRaw ? parseBusLineParts(selectedBranchRaw) : null;
    const selectedBranchCode = selectedBranchParsed?.branch || (selectedBranchRaw && !/^\d+$/.test(selectedBranchRaw) ? selectedBranchRaw.toUpperCase() : '');
    const isSingleBranchPinned = Boolean(selectedBranchCode);
    const hasExplicitValidBranches = isSingleBranchPinned || (Array.isArray(leg.validBranches) && leg.validBranches.length > 0);
    const allowedBranches = new Set();
    if (isSingleBranchPinned) {
        allowedBranches.add(selectedBranchCode);
    } else {
        if (hasExplicitValidBranches) {
            for (const item of leg.validBranches) {
                const raw = typeof item === 'string' ? item : (item?.line || item?.branch || '');
                const parsed = parseBusLineParts(raw);
                const code = parsed.branch || (typeof item === 'object' ? String(item?.branch || '').trim().toUpperCase() : '');
                if (code) allowedBranches.add(code);
            }
        }
        if (legParts.branch) allowedBranches.add(legParts.branch);
    }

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

    const schemaCheckBranches = new Set(allowedBranches);
    const allKnownBranchList = Array.isArray(leg._allBranches) ? leg._allBranches : (Array.isArray(leg.validBranches) ? leg.validBranches : []);
    for (const item of allKnownBranchList) {
        const raw = typeof item === 'string' ? item : (item?.line || item?.branch || '');
        const parsed = parseBusLineParts(raw);
        const code = parsed.branch || (typeof item === 'object' ? String(item?.branch || '').trim().toUpperCase() : '');
        if (code) schemaCheckBranches.add(code);
    }
    const branchSchemaMismatch = detectLiveBusBranchSchemaMismatch(vehicles, legParts.base, schemaCheckBranches);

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
        const exactBranch = allowedBranches.size === 0 || !vParts.branch || allowedBranches.has(vParts.branch);
        if (isSingleBranchPinned) {
            if (!vParts.branch || !allowedBranches.has(vParts.branch)) continue;
        } else if (!branchSchemaMismatch && hasExplicitValidBranches && allowedBranches.size > 0 && vParts.branch && !exactBranch) {
            continue;
        }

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
            liveLine: vDisplay,
            branchSchemaMismatch,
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

const BUS_SCHEDULE_MAX_IMMINENT_MIN = 90;
const DAY_SECONDS = 86400;
const WEEKDAY_TO_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_SHORT_ES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const STANDARD_SCHEDULE_SERVICES = new Set(['HI', 'SI', 'DI', 'FI']);

function serviceIdForWeekdayIndex(weekdayIndex) {
    const day = ((weekdayIndex % 7) + 7) % 7;
    if (day === 0) return 'DI';
    if (day === 6) return 'SI';
    return 'HI';
}

function getBuenosAiresClock(nowMs = Date.now()) {
    const safeMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Argentina/Buenos_Aires',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(new Date(safeMs));
        const map = {};
        for (const p of parts) map[p.type] = p.value;
        const dayIndex = WEEKDAY_TO_INDEX[map.weekday];
        const hour = Number(map.hour) % 24;
        const minute = Number(map.minute);
        const second = Number(map.second);
        if (Number.isInteger(dayIndex) && Number.isFinite(hour) && Number.isFinite(minute) && Number.isFinite(second)) {
            return {
                dayIndex,
                serviceId: serviceIdForWeekdayIndex(dayIndex),
                prevServiceId: serviceIdForWeekdayIndex(dayIndex - 1),
                nextServiceId: serviceIdForWeekdayIndex(dayIndex + 1),
                secondsOfDay: hour * 3600 + minute * 60 + second
            };
        }
    } catch {
        // fallback a UTC-3 fijo (Argentina no usa horario de verano)
    }
    const arDate = new Date(safeMs - 3 * 3600 * 1000);
    const dayIndex = arDate.getUTCDay();
    return {
        dayIndex,
        serviceId: serviceIdForWeekdayIndex(dayIndex),
        prevServiceId: serviceIdForWeekdayIndex(dayIndex - 1),
        nextServiceId: serviceIdForWeekdayIndex(dayIndex + 1),
        secondsOfDay: arDate.getUTCHours() * 3600 + arDate.getUTCMinutes() * 60 + arDate.getUTCSeconds()
    };
}

function resolveScheduleServiceEntry(schedule, serviceId) {
    const windowsMap = schedule?.windows;
    if (!windowsMap || typeof windowsMap !== 'object') return null;
    const keys = Object.keys(windowsMap);
    if (keys.length === 0) return null;
    const tryKeys = serviceId === 'FI' ? ['FI', 'DI'] : [serviceId];
    for (const key of tryKeys) {
        const list = windowsMap[key];
        if (Array.isArray(list) && list.length > 0) {
            const rawOffset = schedule.offsets?.[key] ?? schedule.offsets?.[serviceId] ?? schedule.offsetSec ?? 0;
            const offsetSec = Number.isFinite(Number(rawOffset)) ? Math.max(0, Math.round(Number(rawOffset))) : 0;
            return { serviceId: key, windows: list, offsetSec };
        }
    }
    // Solo hacer fallback genérico si el schedule usa claves no estándar (no HI/SI/DI/FI).
    const hasStandardKey = keys.some(k => STANDARD_SCHEDULE_SERVICES.has(k));
    if (!hasStandardKey) {
        const fallbackKey = keys.find(k => Array.isArray(windowsMap[k]) && windowsMap[k].length > 0);
        if (fallbackKey) {
            const rawOffset = schedule.offsets?.[fallbackKey] ?? schedule.offsetSec ?? 0;
            const offsetSec = Number.isFinite(Number(rawOffset)) ? Math.max(0, Math.round(Number(rawOffset))) : 0;
            return { serviceId: fallbackKey, windows: windowsMap[fallbackKey], offsetSec };
        }
    }
    return null;
}

function getBusLegScheduledArrivals(leg, nowMs = Date.now()) {
    const schedule = leg?.schedule;
    if (!schedule || !schedule.windows || typeof schedule.windows !== 'object') return [];

    const nowTs = Math.floor(nowMs / 1000);
    const clock = getBuenosAiresClock(nowMs);
    const nowSec = clock.secondsOfDay;
    const minPassSec = nowSec - 30;
    const hasServiceToday = Boolean(resolveScheduleServiceEntry(schedule, clock.serviceId));

    const rawCandidates = [];
    for (let dayOffset = -1; dayOffset <= 3; dayOffset += 1) {
        const svc = serviceIdForWeekdayIndex(clock.dayIndex + dayOffset);
        const shift = dayOffset * DAY_SECONDS;
        const entry = resolveScheduleServiceEntry(schedule, svc);
        if (!entry) continue;
        const { windows, offsetSec } = entry;
        for (const win of windows) {
            if (!Array.isArray(win) || win.length < 3) continue;
            const startSec = Number(win[0]);
            const endSec = Number(win[1]);
            const headwaySec = Number(win[2]);
            if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !Number.isFinite(headwaySec)
                || headwaySec < 60 || endSec < startSec) {
                continue;
            }
            const lastDepSec = endSec > startSec ? endSec - 1 : startSec;
            const maxPassInWindow = lastDepSec + offsetSec + shift;
            if (maxPassInWindow < minPassSec) continue;

            const kStart = Math.max(0, Math.floor((minPassSec - shift - offsetSec - startSec) / headwaySec));
            for (let step = 0; step < 4; step += 1) {
                const depSec = startSec + (kStart + step) * headwaySec;
                if (depSec > lastDepSec) break;
                const passSec = depSec + offsetSec + shift;
                if (passSec < minPassSec) continue;
                rawCandidates.push({ passSec, headwaySec });
            }
        }
    }

    if (rawCandidates.length === 0) return [];
    rawCandidates.sort((a, b) => a.passSec - b.passSec);

    const arrivals = [];
    let lastPassSec = -Infinity;
    for (const item of rawCandidates) {
        if (item.passSec - lastPassSec < 60) continue;
        lastPassSec = item.passSec;
        const etaSec = Math.max(0, Math.round(item.passSec - nowSec));
        const arrivalTs = nowTs + etaSec;
        const daysAhead = Math.max(0, Math.floor(item.passSec / DAY_SECONDS));
        const targetDayIdx = ((clock.dayIndex + daysAhead) % 7 + 7) % 7;
        const dayLabel = daysAhead === 0
            ? ''
            : (daysAhead === 1 ? 'mañana' : WEEKDAY_SHORT_ES[targetDayIdx]);
        arrivals.push({
            etaSec,
            etaMin: Math.max(0, Math.round(etaSec / 60)),
            arrivalTs,
            clockText: formatClockTimeAR(arrivalTs),
            daysAhead,
            dayLabel,
            hasServiceToday,
            headwayMin: Math.max(1, Math.round(item.headwaySec / 60)),
            destination: leg.headsign || '',
            isAtPlatform: etaSec <= 20,
            source: 'scheduled'
        });
        if (arrivals.length >= 3) break;
    }
    return arrivals;
}

function getLegUpcomingArrivals(leg, nowTs, nowMs = nowTs * 1000) {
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
        const liveArrivals = getBusLegArrivals(leg, nowTs);
        if (liveArrivals.length > 0) return { arrivals: liveArrivals, source: 'gps' };
        const scheduledArrivals = getBusLegScheduledArrivals(leg, nowMs);
        if (scheduledArrivals.length > 0) return { arrivals: scheduledArrivals, source: 'scheduled' };
        return { arrivals: [], source: 'none' };
    }
    return { arrivals: [], source: 'none' };
}

Object.assign(globalThis, { BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_HURRY_TOLERANCE_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS, BUS_SCHEDULE_MAX_IMMINENT_MIN, readDirectionsNumericConfig, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getSubteLegArrivals, getTrainLegArrivals, detectLiveBusBranchSchemaMismatch, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals });
export { BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_HURRY_TOLERANCE_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS, BUS_SCHEDULE_MAX_IMMINENT_MIN, readDirectionsNumericConfig, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getSubteLegArrivals, getTrainLegArrivals, detectLiveBusBranchSchemaMismatch, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals };
