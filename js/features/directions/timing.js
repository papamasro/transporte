// Cálculo de cuándo salir, sincronización de duraciones, loop de arribos y enriquecimiento de caminatas.
import { formatDistanceText } from '../../shared/format.js';
import { escapeHtml } from '../../shared/utils.js';
import { directionsState } from './state.js';
import { BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_HURRY_TOLERANCE_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS, BUS_SCHEDULE_MAX_IMMINENT_MIN, readDirectionsNumericConfig, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getSubteLegArrivals, getTrainLegArrivals, detectLiveBusBranchSchemaMismatch, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals } from './timing-arrivals.js';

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
            : 'Estación Ecobici';
        return `
            <div class="card-timing-box is-bike${compact ? ' is-compact' : ''}">
                <div class="card-timing-details">
                    <span class="card-timing-item">🚲 <strong>${safeHtml(bikesText)}</strong></span>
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
        ? '<span class="timing-scheduled-badge" title="Horario programado, sin GPS en tiempo real">Programado</span>'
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

Object.assign(globalThis, { formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, syncRouteDurationWithTiming, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes });
export { BUS_COMMERCIAL_SPEED_MS, BUS_APPROACH_MAX_OFFSET_M, BUS_APPROACH_MAX_DISTANCE_M, BUS_NEAR_FOCUS_DISTANCE_M, BUS_NEAR_FOCUS_MAX_ETA_MIN, BUS_HURRY_TOLERANCE_MIN, BUS_PASSED_TOLERANCE_M, BUS_MAX_BEARING_DIFF_DEG, BUS_TRACKED_VEHICLES_LIMIT, DIRECTIONS_TIMING_TICK_MS, BUS_SCHEDULE_MAX_IMMINENT_MIN, readDirectionsNumericConfig, getBusVehicleBearing, classifyExplicitBusDirectionTag, isBusHeadsignOpposite, normalizeDirectionStationKey, stationDestinationMatchesList, filterArrivalsByDirection, getSubteLegArrivals, getTrainLegArrivals, detectLiveBusBranchSchemaMismatch, getBusLegArrivals, getBuenosAiresClock, getBusLegScheduledArrivals, getLegUpcomingArrivals, formatClockTimeAR, getAccessWalkMetrics, formatArrivalEtaShort, formatArrivalWithDistance, computeRouteDepartureTiming, getTimingToneClass, isTrackedBusNearForFocus, buildRouteTimingHtml, syncRouteDurationWithTiming, refreshDirectionsTimings, stopDirectionsTimingLoop, startDirectionsTimingLoop, syncRouteAfterWalkEnrichment, enrichAccessWalkingLegsForRoutes };
