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
    const prefix = (source === 'gps' || source === 'scheduled') ? '~' : '';
    if (!Number.isFinite(minutes)) return '-';
    if (minutes <= 0) return source === 'gps' ? 'Llegando' : 'Ahora';
    if (minutes >= 60) {
        const hours = Math.floor(minutes / 60);
        const rem = minutes % 60;
        return rem > 0 ? `${prefix}${hours} h ${rem} min` : `${prefix}${hours} h`;
    }
    return `${prefix}${minutes} min`;
}

function formatArrivalWithDistance(arrival, source) {
    if (!arrival) return '-';
    if (source === 'scheduled') {
        const clock = arrival.clockText || formatClockTimeAR(arrival.arrivalTs);
        if (clock) {
            if (arrival.etaMin > BUS_SCHEDULE_MAX_IMMINENT_MIN) return clock;
            if (arrival.etaMin <= 0) return `${clock} (ahora)`;
            return `${clock} (~${arrival.etaMin} min)`;
        }
        return formatArrivalEtaShort(arrival.etaMin, source);
    }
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
    const { arrivals, source } = getLegUpcomingArrivals(firstTransit, nowTs, nowMs);
    // Si el usuario fijó un ramal específico (ej. 60W) pero GCBA renumeró las letras en el feed en vivo,
    // detectar qué códigos reales de esa línea están circulando ahora por el corredor para ofrecérselos sin mezclar.
    const liveCorridorBranches = [];
    if (firstTransit.mode === 'bus' && firstTransit.selectedBranch && source !== 'gps') {
        const legParts = parseBusLineParts(firstTransit.lineName);
        const selParts = parseBusLineParts(firstTransit.selectedBranch);
        const expected = new Set([selParts.branch || legParts.branch].filter(Boolean));
        const vehicles = Array.isArray(globalThis.cache?.bus) ? globalThis.cache.bus : [];
        if (legParts.base && detectLiveBusBranchSchemaMismatch(vehicles, legParts.base, expected)) {
            const probeLeg = { ...firstTransit, selectedBranch: '', validBranches: [], _allBranches: [] };
            const probeArrivals = getBusLegArrivals(probeLeg, nowTs);
            const seenLive = new Set();
            for (const a of probeArrivals) {
                const code = String(a.liveLine || '').trim();
                if (code && !seenLive.has(code)) {
                    seenLive.add(code);
                    liveCorridorBranches.push(code);
                }
            }
        }
    }
    const mismatchFields = liveCorridorBranches.length > 0
        ? { liveCorridorBranches, pinnedBranchMissingInLive: String(firstTransit.selectedBranch || '') }
        : {};
    const isScheduled = source === 'scheduled';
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
            ...mismatchFields,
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
    const firstClock = isScheduled ? (first.clockText || formatClockTimeAR(first.arrivalTs)) : '';
    const headwayMin = isScheduled && Number.isFinite(first.headwayMin) ? first.headwayMin : null;
    const firstDetailText = formatArrivalWithDistance(first, source);
    const secondDetailText = arrivals[1] ? formatArrivalWithDistance(arrivals[1], source) : '';
    const catchableIndex = arrivals.findIndex(a => a.etaMin >= walkToStopMin);
    // Solo señalar/resaltar colectivos a los que realmente podés llegar (o muy justo, según margen configurado).
    // Si tenés que caminar 5+ cuadras y un colectivo está a 1 cuadra, no sirve señalarlo.
    const hurryToleranceMin = readDirectionsNumericConfig('busHurryToleranceMin', BUS_HURRY_TOLERANCE_MIN, 0);
    const trackedVehiclesLimit = Math.max(1, Math.round(readDirectionsNumericConfig('busTrackedVehiclesLimit', BUS_TRACKED_VEHICLES_LIMIT, 1)));
    const minTrackableEta = walkToStopMin === 0 ? 0 : Math.max(1, walkToStopMin - hurryToleranceMin);
    const boardStopObj = firstTransit.stops?.find(s => s.role === 'board');
    const boardLat = Number(boardStopObj?.lat ?? firstTransit.coords?.[0]?.[0]);
    const boardLon = Number(boardStopObj?.lon ?? firstTransit.coords?.[0]?.[1]);
    const trackedVehicles = arrivals
        .filter(a => Number.isFinite(a?.lat) && Number.isFinite(a?.lon) && Number(a.etaMin) >= minTrackableEta)
        .slice(0, trackedVehiclesLimit)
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
    const scheduledFields = isScheduled
        ? { isScheduled: true, scheduledClockText: firstClock, headwayMin, ...mismatchFields }
        : { isScheduled: false, scheduledClockText: '', headwayMin: null, ...mismatchFields };

    // Caso especial (programado fuera de horario habitual: próximo a > 90 min)
    if (isScheduled && nextArrivalMin > BUS_SCHEDULE_MAX_IMMINENT_MIN) {
        const whenText = firstClock
            ? (first.dayLabel ? `${first.dayLabel} ${firstClock}` : firstClock)
            : '';
        const noServiceToday = first.hasServiceToday === false;
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'scheduled-later',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            ...scheduledFields,
            scheduledClockText: whenText || firstClock,
            arrivals,
            trackedVehicle: null,
            trackedVehicles: [],
            nextArrivalMin,
            catchableArrivalMin: nextArrivalMin,
            followingArrivalMin: arrivals[1] ? arrivals[1].etaMin : null,
            leaveInMin: null,
            leaveAtTs: null,
            leaveAtText: '',
            missedNext: false,
            headline: whenText ? `Próximo programado ${whenText}` : `Próximo programado en ${nextText}`,
            subline: noServiceToday
                ? 'Sin servicio programado hoy · horario programado'
                : 'Horario programado · fuera de horario habitual',
            nextLabel: secondDetailText
                ? `${firstDetailText} · sig. ${secondDetailText}`
                : firstDetailText,
            walkLabel
        };
    }

    // Caso 0: ya estás en la parada (< 30 m)
    if (walkToStopMin === 0) {
        const followingArrivalMin = arrivals[1] ? arrivals[1].etaMin : null;
        const headline = isScheduled
            ? (nextArrivalMin <= 0
                ? (firstClock ? `Programado ahora (${firstClock})` : 'Programado ahora')
                : (firstClock ? `Programado ${firstClock} (${nextText})` : `Programado en ${nextText}`))
            : (nextArrivalMin <= 0 ? 'Está llegando ahora' : `Llega en ${nextText}`);
        const subline = isScheduled
            ? 'Ya estás en la parada · horario programado'
            : 'Ya estás en la parada';
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'at-stop',
            walkToStopMin: 0,
            walkToStopMeters,
            boardStopName,
            source,
            ...scheduledFields,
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
            headline,
            subline,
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
        const subline = isScheduled
            ? (leaveInMin === 0
                ? (firstClock ? `Programado ${firstClock} · sin tiempo real` : 'Horario programado · sin tiempo real')
                : (firstClock ? `a las ${leaveAtText} · prog. ${firstClock} (sin tiempo real)` : `a las ${leaveAtText} · horario programado`))
            : (leaveInMin === 0
                ? 'Llegás justo a la parada'
                : `a las ${leaveAtText} para llegar justo`);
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
            ...scheduledFields,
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

    // Caso 2: viene uno muy pronto y ya figura uno siguiente alcanzable
    if (catchableIndex > 0) {
        const target = arrivals[catchableIndex];
        const catchableArrivalMin = target.etaMin;
        const catchableText = formatArrivalEtaShort(catchableArrivalMin, source);
        const catchableClock = isScheduled ? (target.clockText || formatClockTimeAR(target.arrivalTs)) : '';
        const catchableDetailText = formatArrivalWithDistance(target, source);
        const leaveInMin = Math.max(0, catchableArrivalMin - walkToStopMin);
        const leaveAtTs = nowTs + leaveInMin * 60;
        const leaveAtText = formatClockTimeAR(leaveAtTs);
        const status = leaveInMin === 0 ? 'leave-now-next' : 'leave-later-next';

        const headline = leaveInMin === 0
            ? (isScheduled && catchableClock
                ? `Salí ahora (prog. ${catchableClock})`
                : `Salí ahora (para el de ${catchableText})`)
            : `Salí en ${leaveInMin} min`;
        const subline = isScheduled
            ? (leaveInMin === 0
                ? `Programado ${catchableClock || catchableText} · sin tiempo real`
                : `a las ${leaveAtText} · prog. ${catchableClock || catchableText} (sin tiempo real)`)
            : (leaveInMin === 0
                ? `Hay uno muy cerca (${nextText})`
                : `a las ${leaveAtText} · hay uno muy cerca (${nextText})`);
        const nextLabel = `${firstDetailText} · sig. ${catchableDetailText}`;

        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status,
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            ...scheduledFields,
            scheduledClockText: isScheduled ? (catchableClock || firstClock) : '',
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
    if (hurryToleranceMin > 0 && deficitMin <= hurryToleranceMin && nextArrivalMin >= 1) {
        return {
            kind: 'transit',
            mode: firstTransit.mode,
            status: 'hurry',
            walkToStopMin,
            walkToStopMeters,
            boardStopName,
            source,
            ...scheduledFields,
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
            subline: isScheduled
                ? `Programado ${firstClock || nextText} (${nextText}) · caminás ${walkToStopMin} min`
                : `Llega en ${nextText} y caminás ${walkToStopMin} min`,
            nextLabel: secondDetailText
                ? `${firstDetailText} · sig. ${secondDetailText}`
                : firstDetailText,
            walkLabel
        };
    }

    const isBusWithDist = firstTransit.mode === 'bus' && Number.isFinite(first.remainingMeters);
    const busHeadline = 'Sin unidades alcanzables en vivo';
    const scheduledHeadline = firstClock
        ? `Programado ${firstClock} (${nextText})`
        : `Próximo programado en ${nextText}`;
    return {
        kind: 'transit',
        mode: firstTransit.mode,
        status: 'missed',
        walkToStopMin,
        walkToStopMeters,
        boardStopName,
        source,
        ...scheduledFields,
        arrivals,
        trackedVehicle: null,
        trackedVehicles: [],
        nextArrivalMin,
        catchableArrivalMin: null,
        followingArrivalMin: arrivals[1] ? arrivals[1].etaMin : null,
        leaveInMin: 0,
        leaveAtTs: nowTs,
        leaveAtText: formatClockTimeAR(nowTs),
        missedNext: true,
        headline: isScheduled ? scheduledHeadline : (isBusWithDist ? busHeadline : `Próximo en ${nextText}`),
        subline: isScheduled
            ? `Caminás ${walkToStopMin} min · horario programado (sin tiempo real)`
            : (isBusWithDist
                ? `El más cercano pasa en ${nextText} (${formatDistanceText(first.remainingMeters)}) · caminás ${walkToStopMin} min`
                : `Caminás ${walkToStopMin} min hasta la estación`),
        nextLabel: secondDetailText
            ? `${firstDetailText} · sig. ${secondDetailText}`
            : firstDetailText,
        walkLabel
    };
}

function getTimingToneClass(status, source = '') {
    if (source === 'scheduled' || status === 'scheduled-later') return 'is-scheduled';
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
    const maxFocusDist = readDirectionsNumericConfig('busNearFocusDistanceM', BUS_NEAR_FOCUS_DISTANCE_M, 200);
    const maxFocusEta = readDirectionsNumericConfig('busNearFocusMaxEtaMin', BUS_NEAR_FOCUS_MAX_ETA_MIN, 1);
    if (Number.isFinite(dist)) return dist <= maxFocusDist;
    return Number.isFinite(eta) && eta <= maxFocusEta;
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

    const isScheduled = timing.source === 'scheduled';
    const toneClass = getTimingToneClass(timing.status, timing.source);
    const liveDot = timing.source === 'live'
        ? '<span class="timing-live-dot" title="Horario en vivo" aria-hidden="true"></span>'
        : (timing.source === 'gps' ? '<span class="timing-live-dot is-gps" title="Estimado por GPS en vivo" aria-hidden="true"></span>' : '');
    const trackedCount = Array.isArray(timing.trackedVehicles) ? timing.trackedVehicles.length : (timing.trackedVehicle ? 1 : 0);
    const nextPrefix = isScheduled
        ? 'Programado: '
        : (timing.source === 'gps'
            ? (trackedCount >= 2 && !compact ? 'Próximos (GPS): ' : 'Próximo: ')
            : 'Próximo: ');
    const actionIcon = isScheduled ? '🕒'
        : (timing.status === 'no-data' ? '🚶'
            : (timing.status === 'missed' ? (timing.mode === 'bus' ? '🚌' : '⏱️')
                : (timing.status === 'hurry' ? '🏃' : '🚪')));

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
        if (isScheduled) {
            const schedBadge = '<span class="timing-scheduled-badge" title="Horario programado, sin GPS en tiempo real">Programado</span>';
            const firstClock = timing.scheduledClockText || timing.arrivals?.[0]?.clockText || '';
            const displayEtaMin = Number.isFinite(timing.catchableArrivalMin) ? timing.catchableArrivalMin : timing.nextArrivalMin;
            const shortNext = formatArrivalEtaShort(displayEtaMin, timing.source);
            const schedTimeText = timing.status === 'scheduled-later'
                ? (firstClock || shortNext)
                : (firstClock ? `${firstClock} (${shortNext})` : shortNext);
            const rawHeadline = String(timing.headline || '');
            // Evitar repetir "Programado" cuando el badge "Programado" ya está al lado
            const cleanHeadline = rawHeadline
                .replace(/^Próximo programado\s+/i, 'Próximo ')
                .replace(/^Programado ahora\b/i, 'Sale ahora')
                .replace(/^Programado\s+/i, 'A las ')
                .trim() || rawHeadline;
            const headlineAlreadyHasClock = !!(firstClock && rawHeadline.includes(firstClock));
            const showExtraNext = timing.status !== 'scheduled-later' && !!schedTimeText && !headlineAlreadyHasClock;
            return `
                <div class="card-timing-box is-compact ${toneClass}">
                    <div class="card-timing-compact-row">
                        ${schedBadge}
                        <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(cleanHeadline)}</span>
                        ${showExtraNext ? `<span class="card-timing-sep" aria-hidden="true">·</span><span class="card-timing-item">Próx. <strong>${safeHtml(schedTimeText)}</strong></span>` : ''}
                    </div>
                </div>
            `;
        }
        const shortNext = formatArrivalEtaShort(timing.nextArrivalMin, timing.source);
        const compactNext = timing.source === 'none'
            ? ''
            : `<span class="card-timing-item">${liveDot}${safeHtml(nextPrefix)}<strong>${safeHtml(shortNext)}</strong></span>`;
        return `
            <div class="card-timing-box is-compact ${toneClass}">
                <div class="card-timing-compact-row">
                    <span class="card-timing-action"><span aria-hidden="true">${actionIcon}</span> ${safeHtml(timing.headline)}</span>
                    ${compactNext ? `<span class="card-timing-sep" aria-hidden="true">·</span>${compactNext}` : ''}
                </div>
            </div>
        `;
    }

    const schedBadgeHtml = isScheduled
        ? '<span class="timing-scheduled-badge" title="Sin tiempo real (GPS)">Programado · sin GPS</span>'
        : '';
    const arrivalsList = Array.isArray(timing.arrivals) ? timing.arrivals : [];
    const targetEtaVal = Number.isFinite(timing.catchableArrivalMin) ? timing.catchableArrivalMin : timing.nextArrivalMin;
    const firstEtaText = Number.isFinite(targetEtaVal) ? formatArrivalEtaShort(targetEtaVal, timing.source) : '';
    const catchableArrivals = arrivalsList.filter(a => Number.isFinite(a?.etaMin) && a.etaMin >= Math.max(0, (Number(timing.walkToStopMin) || 0) - BUS_HURRY_TOLERANCE_MIN));
    const secondEtaText = catchableArrivals[1]
        ? formatArrivalEtaShort(catchableArrivals[1].etaMin, timing.source)
        : (timing.status !== 'missed' && arrivalsList[1] ? formatArrivalEtaShort(arrivalsList[1].etaMin, timing.source) : '');
    const headlineStr = String(timing.headline || '');
    const headlineHasFirstEta = firstEtaText && headlineStr.includes(firstEtaText);
    const shortWalkText = timing.walkToStopMin === 0
        ? 'ya estás ahí'
        : `${timing.walkToStopMin} min`;
    let nextInlineHtml = '';
    if (!isScheduled && timing.source !== 'none' && timing.status !== 'missed') {
        if (!headlineHasFirstEta && firstEtaText) {
            nextInlineHtml = `<span class="card-timing-next-inline">Próximo: <strong>${safeHtml(firstEtaText)}</strong>${secondEtaText ? ` · sig. ${safeHtml(secondEtaText)}` : ''}</span>`;
        } else if (secondEtaText) {
            nextInlineHtml = `<span class="card-timing-next-inline">sig. <strong>${safeHtml(secondEtaText)}</strong></span>`;
        }
    } else if (isScheduled && timing.scheduledClockText && timing.status !== 'scheduled-later' && !headlineStr.includes(timing.scheduledClockText)) {
        nextInlineHtml = `<span class="card-timing-next-inline"><strong>${safeHtml(timing.scheduledClockText)}</strong></span>`;
    }
    const detailParts = [];
    if (timing.walkToStopMin === 0) {
        detailParts.push('<span class="card-timing-item">🚶 <strong>Ya estás en la parada</strong></span>');
    }
    if (isScheduled && Number.isFinite(timing.headwayMin) && timing.status !== 'scheduled-later') {
        detailParts.push(`<span class="card-timing-item">Cada ~${timing.headwayMin} min</span>`);
    }
    if (timing.arriveAtText) {
        detailParts.push(`<span class="card-timing-item">Llegás <strong>~${safeHtml(timing.arriveAtText)}</strong></span>`);
    }
    const detailsRowHtml = detailParts.length > 0
        ? `<div class="card-timing-details">${detailParts.join('<span class="card-timing-sep" aria-hidden="true">·</span>')}</div>`
        : '';

    const liveMismatchNoticeHtml = timing.pinnedBranchMissingInLive && Array.isArray(timing.liveCorridorBranches) && timing.liveCorridorBranches.length > 0 && routeIndex !== null
        ? `<div class="timing-mismatch-notice">
               <span>Sin GPS de <strong>${safeHtml(timing.pinnedBranchMissingInLive)}</strong> · en corredor:</span>
               <div class="timing-mismatch-chips">${timing.liveCorridorBranches.map(code => `<button type="button" class="timing-mismatch-chip" data-action="directions-select-branch" data-route-idx="${routeIndex}" data-action-arg="${safeHtml(code)}" data-action-stop="true">Solo ${safeHtml(code)}</button>`).join('')}</div>
           </div>`
        : '';

    const rawExpandedHeadline = String(timing.headline || '');
    const displayExpandedHeadline = isScheduled
        ? (rawExpandedHeadline
            .replace(/^Próximo programado\s+/i, 'Próximo ')
            .replace(/^Programado ahora\b/i, 'Sale ahora')
            .replace(/^Programado\s+/i, 'A las ')
            .trim() || rawExpandedHeadline)
        : rawExpandedHeadline;

    return `
        <div class="card-timing-box is-clean ${toneClass}">
            ${liveMismatchNoticeHtml}
            <div class="card-timing-row-top">
                <span class="card-timing-action">${liveDot}<span aria-hidden="true">${actionIcon}</span> ${safeHtml(displayExpandedHeadline)}</span>
                ${schedBadgeHtml}
                ${nextInlineHtml}
            </div>
            ${detailsRowHtml}
        </div>
    `;
}

// Sincroniza route.durationMin con el tiempo real de viaje según día (HI/SI/DI del GTFS)
// y la espera efectiva en la parada según el próximo arribo (GPS o programado), evitando sumar
// 5 min fijos cuando caminás 10 min y el colectivo llega justo en 10 min.
function syncRouteDurationWithTiming(route, timing, nowMs = Date.now()) {
    if (!route || !Array.isArray(route.legs) || route.legs.length === 0) return route?.durationMin;
    if (route.type === 'walk' || route.type === 'bike') return route.durationMin;

    const clock = getBuenosAiresClock(nowMs);
    let legsSum = 0;
    let transitCount = 0;
    let missingTransitDuration = false;
    for (const leg of route.legs) {
        if (!leg) continue;
        if (leg.mode === 'bus' && leg.rideMinByService && typeof leg.rideMinByService === 'object') {
            const svcDur = Number(leg.rideMinByService[clock.serviceId]
                ?? leg.rideMinByService.HI
                ?? Object.values(leg.rideMinByService)[0]);
            if (Number.isFinite(svcDur) && svcDur >= 1) {
                leg.durationMin = Math.round(svcDur);
            }
        }
        const dur = Number(leg.durationMin);
        if (Number.isFinite(dur) && dur > 0) {
            legsSum += Math.round(dur);
        } else if (leg.mode !== 'walk') {
            missingTransitDuration = true;
        }
        if (leg.mode !== 'walk') transitCount += 1;
    }
    if (legsSum <= 0 || transitCount === 0 || missingTransitDuration) return route.durationMin;

    const extraTransferWaitMin = Math.max(0, transitCount - 1) * 5;
    let boardingWaitMin = 5;
    let hasKnownCatchable = false;
    const status = timing?.status || '';
    const walkToStopMin = Number.isFinite(Number(timing?.walkToStopMin)) ? Math.max(0, Math.round(Number(timing.walkToStopMin))) : 0;

    if (status === 'at-stop' && Number.isFinite(Number(timing?.nextArrivalMin))) {
        boardingWaitMin = Math.min(20, Math.max(0, Math.round(Number(timing.nextArrivalMin))));
        hasKnownCatchable = true;
    } else if (status === 'leave-now' || status === 'leave-now-next' || status === 'hurry') {
        const targetEta = Number.isFinite(Number(timing?.catchableArrivalMin))
            ? Number(timing.catchableArrivalMin)
            : Number(timing?.nextArrivalMin);
        boardingWaitMin = Number.isFinite(targetEta) ? Math.min(20, Math.max(0, Math.round(targetEta - walkToStopMin))) : 0;
        hasKnownCatchable = true;
    } else if (status === 'leave-soon' || status === 'leave-later' || status === 'leave-later-next' || status === 'scheduled-later') {
        // Al recomendar "Salí en X min" o un horario de mañana, el tiempo de viaje no suma espera en casa ni espera fantasma.
        boardingWaitMin = 0;
        hasKnownCatchable = status !== 'scheduled-later';
    } else if (Number.isFinite(Number(timing?.headwayMin)) && Number(timing.headwayMin) >= 2) {
        boardingWaitMin = Math.min(10, Math.max(3, Math.round(Number(timing.headwayMin) / 2)));
    }

    const totalDuration = Math.max(1, legsSum + boardingWaitMin + extraTransferWaitMin);
    route.durationMin = totalDuration;
    route._computedWaitMin = boardingWaitMin;

    if (timing) {
        timing.waitAtStopMin = boardingWaitMin;
        timing.tripDurationMin = totalDuration;
        if (hasKnownCatchable) {
            const leaveOffsetMin = Number.isFinite(Number(timing.leaveInMin)) ? Math.max(0, Math.round(Number(timing.leaveInMin))) : 0;
            const arriveTs = Math.floor((Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()) / 1000)
                + (leaveOffsetMin + totalDuration) * 60;
            timing.arriveAtText = formatClockTimeAR(arriveTs);
        } else {
            timing.arriveAtText = '';
        }
    }
    return totalDuration;
}

function refreshDirectionsTimings() {
    const routes = directionsState.routes;
    if (!Array.isArray(routes) || routes.length === 0) return;
    const container = document.getElementById('directions-results');
    if (!container || typeof container.querySelectorAll !== 'function') return;

    const nowMs = Date.now();
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const slots = container.querySelectorAll('[data-timing-slot]');
    slots.forEach(slot => {
        const idx = Number(slot.dataset?.timingSlot ?? slot.getAttribute?.('data-timing-slot'));
        const route = routes[idx];
        if (!route) return;
        const expandedAttr = slot.dataset?.timingExpanded ?? slot.getAttribute?.('data-timing-expanded');
        const compact = expandedAttr !== undefined && expandedAttr !== null
            ? expandedAttr !== 'true'
            : directionsState.step === 'options';
        const timing = computeRouteDepartureTiming(route, nowMs);
        syncRouteDurationWithTiming(route, timing, nowMs);
        route._timing = timing;
        slot.innerHTML = buildRouteTimingHtml(timing, { routeIndex: idx, compact });
        const card = slot.closest?.('.directions-card');
        const durEl = card?.querySelector?.('.card-duration');
        if (durEl && Number.isFinite(route.durationMin)) {
            durEl.textContent = fmtDur(route.durationMin);
        }
    });

    if (directionsState.step === 'route' && Number.isInteger(directionsState.selectedRouteIndex)) {
        const selectedRoute = routes[directionsState.selectedRouteIndex];
        if (selectedRoute && typeof renderDirectionsLiveOverlay === 'function') {
            renderDirectionsLiveOverlay(selectedRoute);
        }
    }
    if (typeof globalThis.syncDirectionsCameraBar === 'function') {
        globalThis.syncDirectionsCameraBar();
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

Object.assign(globalThis, { normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, detectLiveBusBranchSchemaMismatch, getSubteLegArrivals, getTrainLegArrivals, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals, formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, syncRouteDurationWithTiming, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes, BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, BUS_SCHEDULE_MAX_IMMINENT_MIN, DIRECTIONS_TIMING_TICK_MS });
export { normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, detectLiveBusBranchSchemaMismatch, getSubteLegArrivals, getTrainLegArrivals, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals, formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, syncRouteDurationWithTiming, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes, BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, BUS_SCHEDULE_MAX_IMMINENT_MIN, DIRECTIONS_TIMING_TICK_MS };
