// Ranking, deduplicación, etiquetado y normalización de tramos de colectivos para Cómo llegar.
import { haversineMeters } from '../../shared/geo.js';
import { formatDistanceText } from '../../shared/format.js';
import { getColor } from '../../shared/utils.js';
import { getMaxWalkPathMeters, getRouteTotalWalkMeters } from './state.js';

function getRouteBusLinesKey(route) {
    const busLegs = (route?.legs || []).filter(l => l.mode === 'bus');
    if (busLegs.length === 0) return route?.title || route?.id || 'bus';
    return busLegs.map(l => {
        const name = l.lineName || '';
        const digits = name.replace(/[^0-9]/g, '');
        return digits || name.toLowerCase().replace(/línea\s*/, '').trim();
    }).join('+');
}

// Fusiona dos opciones de la misma línea base (p. ej. 194 Común y 194 Expreso) en una sola tarjeta
// conservando todos los ramales ordenados del más rápido al más lento para elegirlos dentro de la tarjeta.
function mergeSameLineBusRoutes(a, b) {
    if (!a) return b;
    if (!b) return a;
    const primary = compareDirectionsRoutes(a, b) <= 0 ? a : b;
    const secondary = primary === a ? b : a;
    const pLegs = Array.isArray(primary.legs) ? primary.legs : [];
    const sLegs = Array.isArray(secondary.legs) ? secondary.legs : [];
    const pBusIdx = pLegs.findIndex(l => l && l.mode === 'bus');
    const sBus = sLegs.find(l => l && l.mode === 'bus');
    if (pBusIdx < 0 || !sBus) return primary;

    const pBus = pLegs[pBusIdx];
    const collectBranches = (leg, routeObj) => {
        if (Array.isArray(leg.validBranches) && leg.validBranches.length > 0) return leg.validBranches;
        const cleanLine = String(leg.lineName || '').replace(/^Línea\s+/i, '').trim();
        if (!cleanLine) return [];
        return [{
            line: cleanLine,
            destination: leg.destination || '',
            ...(leg.serviceType ? { serviceType: leg.serviceType } : {}),
            ...(leg.via ? { via: leg.via } : {}),
            ...(leg.headsign ? { headsign: leg.headsign } : {}),
            boardStop: leg.fromName || '',
            alightStop: leg.toName || '',
            busMinutes: leg.durationMin,
            durationMin: routeObj?.durationMin,
            distanceMeters: leg.distanceMeters,
            stopsCount: leg.stopsCount,
            ...(leg.timeSource ? { timeSource: leg.timeSource } : {}),
            ...(leg.rideMinByService ? { rideMinByService: leg.rideMinByService } : {}),
            ...(leg.schedule ? { schedule: leg.schedule } : {}),
            ...(Number.isFinite(Number(leg.directionId)) ? { directionId: Number(leg.directionId) } : {}),
            coords: leg.coords,
            approachCoords: leg.approachCoords,
            stops: leg.stops,
            sameStop: true
        }];
    };

    const byKey = new Map();
    const allRaw = [...collectBranches(pBus, primary), ...collectBranches(sBus, secondary)];
    for (const br of allRaw) {
        if (!br) continue;
        const code = String(br.line || br.branch || '').trim().toUpperCase();
        const k = code || `${String(br.destination || '').toLowerCase()}|${String(br.serviceType || '').toLowerCase()}|${String(br.via || '').toLowerCase()}`;
        const prev = byKey.get(k);
        const brDur = Number(br.durationMin ?? br.busMinutes ?? 999);
        const prevDur = prev ? Number(prev.durationMin ?? prev.busMinutes ?? 999) : Infinity;
        if (!prev || brDur < prevDur) {
            byKey.set(k, br);
        }
    }

    const mergedBranches = Array.from(byKey.values()).sort((x, y) => {
        const dx = Number(x.durationMin ?? x.busMinutes ?? 999);
        const dy = Number(y.durationMin ?? y.busMinutes ?? 999);
        if (dx !== dy) return dx - dy;
        const fx = x.serviceType ? 0 : 1;
        const fy = y.serviceType ? 0 : 1;
        if (fx !== fy) return fx - fy;
        return String(x.line || '').localeCompare(String(y.line || ''), 'es');
    });

    const serviceTypesSet = new Set(
        mergedBranches.map(br => String(br.serviceType || '').trim()).filter(Boolean)
    );
    const hasCommonService = mergedBranches.some(br => !br.serviceType);
    const mergedBusLeg = {
        ...pBus,
        validBranches: mergedBranches,
        serviceTypes: Array.from(serviceTypesSet),
        hasCommonService
    };
    const nextLegs = pLegs.map((l, idx) => (idx === pBusIdx ? mergedBusLeg : l));
    return {
        ...primary,
        legs: nextLegs
    };
}

function getBusFinalWalkMaxMeters() {
    return getMaxWalkPathMeters();
}

function getBusLegColor(leg) {
    const lineName = (leg?.lineName || '').replace(/^Línea\s*/i, '').trim();
    const colorFn = typeof getColor === 'function' ? getColor : globalThis.getColor;
    return typeof colorFn === 'function'
        ? colorFn('bus', lineName || leg?.lineName)
        : (leg?.color || '#4f46e5');
}

function colorBusLegs(route) {
    let summaryBusIndex = 0;
    const busLegColors = [];
    const legs = (route.legs || []).map(leg => {
        if (leg.mode !== 'bus') return leg;
        const color = getBusLegColor(leg);
        busLegColors.push(color);
        return { ...leg, color };
    });
    const summaryPills = (route.summaryPills || []).map(pill => {
        if (pill.icon !== '🚌') return pill;
        const color = busLegColors[summaryBusIndex];
        summaryBusIndex += 1;
        return color ? { ...pill, color } : pill;
    });
    return { ...route, legs, summaryPills };
}

function getBusLegEndpoint(leg) {
    const stops = Array.isArray(leg?.stops) ? leg.stops : [];
    const alightStop = [...stops].reverse().find(stop => stop.role === 'alight');
    if (Number.isFinite(Number(alightStop?.lat)) && Number.isFinite(Number(alightStop?.lon))) {
        return [Number(alightStop.lat), Number(alightStop.lon)];
    }
    const lastCoordinate = Array.isArray(leg?.coords) ? leg.coords[leg.coords.length - 1] : null;
    if (Array.isArray(lastCoordinate) && Number.isFinite(Number(lastCoordinate[0])) &&
        Number.isFinite(Number(lastCoordinate[1]))) {
        return [Number(lastCoordinate[0]), Number(lastCoordinate[1])];
    }
    return null;
}

function getBusEgressWalkDistance(leg, destination) {
    const endpoint = getBusLegEndpoint(leg);
    if (!endpoint) return Infinity;
    return Math.round(haversineMeters(destination.lat, destination.lon, endpoint[0], endpoint[1]) * 1.25);
}

function getNearbySingleBusRoute(route, destination) {
    const busLegs = (route.legs || []).filter(leg => leg.mode === 'bus');
    if (busLegs.length === 0) return null;

    const firstBusIndex = route.legs.findIndex(leg => leg.mode === 'bus');
    const firstBusLeg = route.legs[firstBusIndex];
    const egressDistance = getBusEgressWalkDistance(firstBusLeg, destination);
    const prefixLegs = route.legs.slice(0, firstBusIndex).filter(leg => leg.mode === 'walk');
    const prefixWalkDistance = prefixLegs.reduce((sum, leg) => sum + (Number(leg.distanceMeters) || 0), 0);
    if (prefixWalkDistance + egressDistance > getBusFinalWalkMaxMeters()) return null;
    if (busLegs.length === 1) return route;

    const endpoint = getBusLegEndpoint(firstBusLeg);
    if (!endpoint) return null;
    const endName = firstBusLeg.toName ||
        [...(firstBusLeg.stops || [])].reverse().find(stop => stop.role === 'alight')?.name ||
        'Parada de bajada';
    const walkDuration = egressDistance > 0 ? Math.max(1, Math.round(egressDistance / 80)) : 0;
    const finalWalk = egressDistance >= 30 ? {
        mode: 'walk',
        distanceMeters: egressDistance,
        durationMin: walkDuration,
        fromName: endName,
        toName: destination.label || 'Destino',
        coords: [endpoint, [destination.lat, destination.lon]]
    } : null;
    const legs = [
        ...prefixLegs,
        { ...firstBusLeg, toName: endName },
        ...(finalWalk ? [finalWalk] : [])
    ];
    const lineName = firstBusLeg.lineName || 'Colectivo';
    const busColor = firstBusLeg.color || getBusLegColor(firstBusLeg);
    const busStepIndex = (route.steps || []).findIndex(step => step.icon === '🚌');
    const steps = busStepIndex >= 0
        ? route.steps.slice(0, busStepIndex + 1).filter(step => step.icon !== '🔁')
        : [{ icon: '🚌', text: `Tomar ${lineName} hasta ${endName}` }];
    if (finalWalk) {
        steps.push({
            icon: '🚶',
            text: `Bajar en ${endName} y caminar ${formatDistanceText(egressDistance)} hasta destino (~${walkDuration} min)`
        });
    }

    const summaryPills = prefixLegs.map(leg => ({
        icon: '🚶',
        text: `${leg.durationMin || 1}m`,
        color: '#64748b'
    }));
    summaryPills.push({ icon: '🚌', text: lineName, color: busColor });
    if (finalWalk) summaryPills.push({ icon: '🚶', text: `${walkDuration}m`, color: '#64748b' });

    return {
        ...route,
        id: `${route.id || 'bus'}-walk-final`,
        title: lineName,
        durationMin: prefixLegs.reduce((total, leg) => total + (Number(leg.durationMin) || 0), 0)
            + (Number(firstBusLeg.durationMin) || 0) + 5 + walkDuration,
        distanceMeters: legs.reduce((total, leg) => total + (Number(leg.distanceMeters) || 0), 0),
        summaryPills,
        legs,
        steps
    };
}

// Penaliza caminar (~1.2 min/cuadra) y transbordos en minutos equivalentes (Subte +8m, Tren/intermodal +12m, Colectivo +18m)
// para preferir rutas directas a tiempos parecidos sin ocultar combinaciones mucho más rápidas.
function getRouteTransferPenaltyMin(route) {
    if (!route) return 0;
    if (route.type === 'walk') {
        return (Number(route.durationMin) || 0) > 20 ? 25 : 0;
    }
    const transfers = getRouteTransferCount(route);
    if (transfers <= 0) return 0;
    const transitModes = new Set((route.legs || []).filter(leg => leg.mode !== 'walk').map(leg => leg.mode));
    if (transitModes.size === 1 && transitModes.has('subte')) return transfers * 8;
    if (transitModes.has('bus')) return transfers * 18;
    return transfers * 12;
}

const BIKE_LONG_TRIP_THRESHOLD_M = 2200;

function getRouteBikeDistanceMeters(route) {
    if (!route || route.type !== 'bike') return 0;
    const bikeLeg = (route.legs || []).find(leg => leg && leg.mode === 'bike');
    return Math.max(0, Number(bikeLeg?.distanceMeters ?? route.distanceMeters) || 0);
}

function getRouteRankingScore(route) {
    const durationMin = Number(route?.durationMin) || 0;
    if (route?.type === 'walk') return durationMin + getRouteTransferPenaltyMin(route);
    const walkMeters = getRouteTotalWalkMeters(route);
    if (route?.type === 'bike') {
        const bikeMeters = getRouteBikeDistanceMeters(route);
        const bikeEffortPenalty = 4 + (bikeMeters > 2000 ? ((bikeMeters - 2000) / 1000) * 5.5 : 0);
        return durationMin + (walkMeters / 100) * 1.2 + bikeEffortPenalty;
    }
    return durationMin + (walkMeters / 100) * 1.2 + getRouteTransferPenaltyMin(route);
}

function getRouteTransferCount(route) {
    if (route.type === 'walk') {
        return route.durationMin > 20 ? 1 : 0;
    }
    const transitLegCount = (route.legs || []).filter(leg => leg.mode !== 'walk').length;
    return Math.max(0, transitLegCount - 1);
}

function compareDirectionsRoutes(a, b) {
    return getRouteRankingScore(a) - getRouteRankingScore(b)
        || getRouteTransferCount(a) - getRouteTransferCount(b)
        || getRouteTotalWalkMeters(a) - getRouteTotalWalkMeters(b)
        || (Number(a?.durationMin) || 0) - (Number(b?.durationMin) || 0);
}

function isMotorizedPublicTransitRoute(route) {
    if (!route) return false;
    if (route.type === 'bus' || route.type === 'subte' || route.type === 'train') return true;
    return (route.legs || []).some(leg => leg && (leg.mode === 'bus' || leg.mode === 'subte' || leg.mode === 'train'));
}

function selectTopDirectionsRoutes(routes, limit = 3) {
    const sorted = [...(Array.isArray(routes) ? routes : [])].sort(compareDirectionsRoutes);
    // Ocultar combinaciones lentísimas de relleno (ej. 5h 19m cuando la mejor opción tarda 3h 4m).
    const transitDurs = sorted
        .filter(isMotorizedPublicTransitRoute)
        .map(r => Number(r?.durationMin))
        .filter(d => Number.isFinite(d) && d > 0);
    const fastestTransit = transitDurs.length > 0 ? Math.min(...transitDurs) : null;
    const maxTransferDur = fastestTransit !== null
        ? Math.max(fastestTransit + 60, Math.round(fastestTransit * 1.6))
        : Infinity;
    const pruned = sorted.filter((r, idx) => {
        if (idx < 2) return true;
        if (!isMotorizedPublicTransitRoute(r)) return true;
        if (getRouteTransferCount(r) === 0) return true;
        const d = Number(r?.durationMin);
        return !Number.isFinite(d) || d <= maxTransferDur;
    });
    const topRoutes = pruned.slice(0, limit);

    // En viajes medios/largos (> 2.2 km), garantizar que la recomendación #1 en "Todos" sea transporte público
    // (colectivo / subte / tren) en vez de pedalear varios km en Ecobici, manteniendo Ecobici visible debajo.
    if (topRoutes.length > 1 && topRoutes[0]?.type === 'bike' && getRouteBikeDistanceMeters(topRoutes[0]) > BIKE_LONG_TRIP_THRESHOLD_M) {
        const bestTransitIdx = topRoutes.findIndex(isMotorizedPublicTransitRoute);
        if (bestTransitIdx > 0) {
            const bikeDur = Number(topRoutes[0].durationMin) || 0;
            const transitDur = Number(topRoutes[bestTransitIdx].durationMin) || 0;
            if (transitDur <= bikeDur + 30) {
                const [bestTransit] = topRoutes.splice(bestTransitIdx, 1);
                topRoutes.unshift(bestTransit);
            }
        }
    }

    if (topRoutes.length > 0) {
        const fastestRoute = topRoutes.reduce((fastest, route) =>
            route.durationMin < fastest.durationMin ? route : fastest);
        fastestRoute.tag = 'Más rápido';
        fastestRoute.tagClass = 'card-tag-fastest';
    }
    for (let i = 1; i < topRoutes.length; i++) {
        if (topRoutes[i].type !== 'walk' && !topRoutes[i].tag && getRouteTransferCount(topRoutes[i]) === 0) {
            topRoutes[i].tag = 'Directo';
            topRoutes[i].tagClass = 'card-tag-direct';
            break;
        }
    }
    return topRoutes;
}

Object.assign(globalThis, { getRouteBusLinesKey, mergeSameLineBusRoutes, getBusFinalWalkMaxMeters, getBusLegColor, colorBusLegs, getBusLegEndpoint, getBusEgressWalkDistance, getNearbySingleBusRoute, getRouteBikeDistanceMeters, isMotorizedPublicTransitRoute, getRouteRankingScore, getRouteTransferCount, compareDirectionsRoutes, selectTopDirectionsRoutes, BIKE_LONG_TRIP_THRESHOLD_M });
export { getRouteBusLinesKey, mergeSameLineBusRoutes, getBusFinalWalkMaxMeters, getBusLegColor, colorBusLegs, getBusLegEndpoint, getBusEgressWalkDistance, getNearbySingleBusRoute, getRouteBikeDistanceMeters, isMotorizedPublicTransitRoute, getRouteRankingScore, getRouteTransferCount, compareDirectionsRoutes, selectTopDirectionsRoutes, BIKE_LONG_TRIP_THRESHOLD_M };
