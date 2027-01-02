// Interpolación fluida, deduplicación entre ramales, iconos y ticker en vivo para formaciones de trenes.
import { computeBearingDeg, haversineMeters, angleDiffDeg } from '../../shared/geo.js';
import { prefersReducedMotion } from '../../shared/device.js';
import { formatTimestamp } from '../../shared/format.js';
import { normalizeText, escapeHtml, safeCssColor } from '../../shared/utils.js';

const LIVE_TRAIN_MAX_ETA_SEC = 360;
const LIVE_TRAIN_DEFAULT_SEGMENT_SEC = 240;
const LIVE_TRAIN_TICK_MS = 5000;
const LIVE_TRAIN_MAX_ANIM_JUMP_M = 2000;
const LIVE_TRAIN_BACKWARDS_MAX_M = 800;
let liveTrainTickTimer = null;
const liveTrainAnimActive = new Set();
let liveTrainRafId = 0;
let liveTrainZoomPaused = false;
let liveTrainZoomGuardBound = false;

function formatShortTrainDestination(destino) {
    const raw = (destino || '').toString().trim();
    if (!raw || normalizeText(raw) === 'sin destino') return '';
    const compact = raw
        .replace(/^estaci[oó]n\s+/i, '')
        .replace(/^plaza\s+constituci[oó]n$/i, 'Constitución')
        .replace(/^jos[eé]\s+le[oó]n\s+su[aá]rez$/i, 'J. L. Suárez')
        .replace(/^doctor\s+/i, 'Dr. ')
        .replace(/^general\s+/i, 'Gral. ')
        .replace(/^presidente\s+/i, 'Pte. ')
        .trim();
    return compact.length > 13 ? `${compact.slice(0, 12).trim()}…` : compact;
}

function computeGeoBearing(from, to) {
    if (typeof computeBearingDeg === 'function') return computeBearingDeg(from?.lat, from?.lon, to?.lat, to?.lon) ?? 0;
    if (typeof busAnimComputeBearing === 'function') return busAnimComputeBearing(from, to);
    return 0;
}

function findTrainStationIndexByName(stationItems, targetName) {
    const target = normalizeText(targetName || '');
    if (!target) return -1;
    let bestIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < stationItems.length; index += 1) {
        const name = normalizeText(stationItems[index]?.name || '');
        if (!name) continue;
        if (name === target) return index;
        if (name.includes(target) || target.includes(name)) {
            const score = Math.min(name.length, target.length) / Math.max(name.length, target.length);
            if (score > bestScore) {
                bestScore = score;
                bestIndex = index;
            }
        }
    }
    return bestScore >= 0.45 ? bestIndex : -1;
}

function inferTrainDirectionFromDestination(destino, stationItems, currentIndex) {
    const destIndex = findTrainStationIndexByName(stationItems, destino);
    if (destIndex >= 0 && destIndex !== currentIndex) {
        return Math.sign(destIndex - currentIndex);
    }
    // Si el destino no está en el tramo visible (ej. cabecera lejana), usar cabeceras porteñas como pista.
    const hubNames = ['retiro', 'constitucion', 'plaza constitucion', 'once', 'federico lacroze', 'saenz'];
    const destNorm = normalizeText(destino || '');
    const firstNorm = normalizeText(stationItems[0]?.name || '');
    const lastNorm = normalizeText(stationItems.at(-1)?.name || '');
    const firstIsHub = hubNames.some(hub => firstNorm.includes(hub));
    const lastIsHub = hubNames.some(hub => lastNorm.includes(hub));
    const destIsHub = hubNames.some(hub => destNorm.includes(hub));
    if (firstIsHub && !lastIsHub) return destIsHub ? -1 : 1;
    if (lastIsHub && !firstIsHub) return destIsHub ? 1 : -1;
    return 0;
}

function buildLiveTrainSvg(color) {
    const fill = safeCssColor(color, '#0284c7');
    return `
        <svg class="train-mini-svg" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <rect x="4" y="3" width="16" height="15" rx="4" fill="${fill}" stroke="rgba(255,255,255,0.9)" stroke-width="1.5"/>
            <rect x="6.5" y="6" width="11" height="5.5" rx="1.5" fill="#0f172a" fill-opacity="0.85"/>
            <circle cx="8.2" cy="14.6" r="1.3" fill="#fef08a"/>
            <circle cx="15.8" cy="14.6" r="1.3" fill="#fef08a"/>
            <path d="M8 18.5L6.2 21.2M16 18.5L17.8 21.2" stroke="rgba(255,255,255,0.85)" stroke-width="1.6" stroke-linecap="round"/>
        </svg>`;
}

function buildLiveTrainIcon(info) {
    const safeColor = safeCssColor(info.color, '#0284c7');
    const shortDest = info.shortDest ? `<span class="train-badge-dest">${escapeHtml(info.shortDest)}</span><span class="train-badge-sep">·</span>` : '';
    const arrowHtml = Number.isFinite(info.bearing)
        ? `<div class="train-dir-arrow" style="border-bottom-color:${safeColor};transform:translate(-50%,-50%) rotate(${Math.round(info.bearing)}deg) translateY(-17px)"></div>`
        : '';
    return L.divIcon({
        className: 'train-vehicle-marker',
        html: `
            <div class="train-vehicle-wrap">
                ${arrowHtml}
                <div class="train-moving-badge" style="border-color: ${safeColor};">
                    ${buildLiveTrainSvg(safeColor)}
                    <span class="train-badge-text">${shortDest}<span class="train-badge-eta">${escapeHtml(info.shortEta)}</span></span>
                </div>
            </div>
        `,
        iconSize: [120, 28],
        iconAnchor: [60, 14]
    });
}

function buildLiveTrainCompactTooltip(info) {
    const dest = info.destino && normalizeText(info.destino) !== 'sin destino'
        ? `Hacia ${escapeHtml(info.destino)}`
        : escapeHtml(info.lineLabel || 'Tren');
    return `
        <div class="tooltip-dark px-2.5 py-1.5 rounded-xl shadow-lg" style="border-left: 3px solid ${safeCssColor(info.color, '#0284c7')}; min-width: 150px;">
            <div class="text-[10px] font-black text-white leading-tight">${dest}</div>
            <div class="text-[8px] font-bold text-cyan-400 mt-0.5">Próx: ${escapeHtml(info.stationName)} · ${escapeHtml(info.etaText)}</div>
        </div>
    `;
}

function buildLiveTrainPopup(info) {
    const safeColor = safeCssColor(info.color, '#0284c7');
    const ramal = info.ramal && info.ramal !== '-' ? ` · Ramal ${escapeHtml(info.ramal)}` : '';
    const numero = info.numero ? `<div class="flex-1 bg-slate-800/60 p-1.5 rounded-lg border border-slate-600/40 text-center"><span class="block text-[7px] font-bold text-slate-500 uppercase">Formación</span><span class="text-[10px] font-black text-slate-200">#${escapeHtml(info.numero)}</span></div>` : '';
    const arrivalClock = info.estimatedArrivalTs ? ` (${formatTimestamp(info.estimatedArrivalTs)})` : '';
    return `
        <div class="tooltip-dark p-3 rounded-2xl shadow-xl min-w-[220px]">
            <div class="flex items-center gap-2 mb-2">
                <div class="w-7 h-7 rounded-lg flex items-center justify-center text-white" style="background: ${safeColor}">
                    ${buildLiveTrainSvg(safeColor)}
                </div>
                <div class="min-w-0">
                    <h4 class="text-[11px] font-black text-slate-100 leading-tight truncate">Tren ${escapeHtml(info.lineLabel)}</h4>
                    <span class="text-[8px] font-bold text-slate-400 block truncate">${escapeHtml(info.lineName || info.lineLabel)}${ramal}</span>
                </div>
            </div>
            <div class="space-y-1.5">
                <div class="bg-slate-800/60 p-2 rounded-lg border border-slate-600/40">
                    <span class="block text-[8px] font-bold text-slate-400 mb-0.5 uppercase tracking-tighter">Hacia</span>
                    <span class="text-[11px] font-black text-cyan-400 leading-tight block">${escapeHtml(info.destino || 'Sin destino')}</span>
                </div>
                <div class="bg-slate-800/60 p-2 rounded-lg border border-slate-600/40">
                    <span class="block text-[8px] font-bold text-slate-400 mb-0.5 uppercase tracking-tighter">Próxima estación</span>
                    <span class="text-[10px] font-black text-slate-200 block">${escapeHtml(info.stationName)}</span>
                    <span class="text-[9px] font-bold text-indigo-300">${escapeHtml(info.etaText)}${arrivalClock}</span>
                </div>
                <div class="flex gap-1.5">
                    <div class="flex-1 bg-slate-800/60 p-1.5 rounded-lg border border-slate-600/40 text-center">
                        <span class="block text-[7px] font-bold text-slate-500 uppercase">Andén</span>
                        <span class="text-[10px] font-black text-slate-200">${escapeHtml(info.plataforma || '-')}</span>
                    </div>
                    ${numero}
                </div>
                <div class="text-[8px] text-slate-400">Ubicación estimada según arribos SOFSE</div>
            </div>
        </div>
    `;
}

function computeTrainSegmentProgress(eta, segmentSec) {
    if (!Number.isFinite(eta) || eta <= 0) return 1;
    const seg = Math.max(60, Number(segmentSec) || LIVE_TRAIN_DEFAULT_SEGMENT_SEC);
    if (eta <= seg) {
        return Math.min(1, 0.12 + 0.88 * (1 - eta / seg));
    }
    const overflowSpan = Math.max(60, LIVE_TRAIN_MAX_ETA_SEC - seg);
    const overflowRatio = Math.min(1, (eta - seg) / overflowSpan);
    return Math.max(0.02, 0.12 - 0.10 * overflowRatio);
}

// Detecta si una demora reportada por SOFSE haría retroceder al tren por la vía:
// en ese caso se frena suavemente en su lugar en vez de animarlo marcha atrás.
function isTrainBackwardsGlitch(currentLat, currentLon, targetLat, targetLon, travelBearing) {
    if (!Number.isFinite(travelBearing)) return false;
    const dist = haversineMeters(currentLat, currentLon, targetLat, targetLon);
    if (!Number.isFinite(dist) || dist < 5 || dist > LIVE_TRAIN_BACKWARDS_MAX_M) return false;
    const moveBearing = computeGeoBearing({ lat: currentLat, lon: currentLon }, { lat: targetLat, lon: targetLon });
    return angleDiffDeg(moveBearing, travelBearing) > 120;
}

function dedupeLiveTrainsAcrossLines(trains) {
    if (!Array.isArray(trains) || trains.length <= 1) return trains || [];
    const byNumero = new Map();
    const out = [];
    for (const train of trains) {
        const num = train?.info?.numero !== null && train?.info?.numero !== undefined
            ? String(train.info.numero).trim()
            : '';
        if (!num) {
            out.push(train);
            continue;
        }
        const existing = byNumero.get(num);
        if (!existing) {
            byNumero.set(num, train);
            continue;
        }
        const curEta = Number.isFinite(train.eta) ? Math.abs(train.eta) : Infinity;
        const prevEta = Number.isFinite(existing.eta) ? Math.abs(existing.eta) : Infinity;
        if (curEta < prevEta) {
            byNumero.set(num, train);
        }
    }
    byNumero.forEach(train => out.push(train));
    return out;
}

function ensureLiveTrainAnimGuards() {
    if (liveTrainZoomGuardBound || typeof map === 'undefined' || !map?.on) return;
    liveTrainZoomGuardBound = true;
    map.on('zoomstart', () => {
        liveTrainZoomPaused = true;
        if (liveTrainRafId) {
            cancelAnimationFrame(liveTrainRafId);
            liveTrainRafId = 0;
        }
    });
    map.on('zoomend viewreset', () => {
        liveTrainZoomPaused = false;
        if (liveTrainAnimActive.size > 0) scheduleLiveTrainAnimFrame();
    });
}

function stepLiveTrainAnimations(now) {
    liveTrainRafId = 0;
    if (liveTrainZoomPaused || (typeof document !== 'undefined' && document.hidden)) return;
    const toRemove = [];
    liveTrainAnimActive.forEach(marker => {
        const anim = marker._trainAnim;
        if (!anim || !marker._map) {
            toRemove.push(marker);
            return;
        }
        const t = Math.min(1, Math.max(0, (now - anim.start) / anim.duration));
        const lat = anim.fromLat + (anim.toLat - anim.fromLat) * t;
        const lng = anim.fromLng + (anim.toLng - anim.fromLng) * t;
        withoutPopupAutoPan(marker, () => marker.setLatLng([lat, lng]));
        if (t >= 1) {
            marker._trainAnim = null;
            toRemove.push(marker);
        }
    });
    toRemove.forEach(marker => liveTrainAnimActive.delete(marker));
    if (liveTrainAnimActive.size > 0) scheduleLiveTrainAnimFrame();
}

function scheduleLiveTrainAnimFrame() {
    if (liveTrainRafId || liveTrainZoomPaused) return;
    if (typeof requestAnimationFrame !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    liveTrainRafId = requestAnimationFrame(stepLiveTrainAnimations);
}

function stopLiveTrainAnimations() {
    if (liveTrainRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(liveTrainRafId);
    }
    liveTrainRafId = 0;
    liveTrainAnimActive.forEach(marker => { marker._trainAnim = null; });
    liveTrainAnimActive.clear();
}

function upsertLiveTrainMarker(key, lat, lon, info) {
    const store = markerStores.trainVehicles;
    const bearingBucket = Number.isFinite(info.bearing) ? Math.round(info.bearing / 10) * 10 : '';
    const signature = `${info.color}|${info.shortDest}|${info.shortEta}|${bearingBucket}`;
    let marker = store.get(key);

    if (marker) {
        marker._liveTrain = info;
        const current = marker.getLatLng();
        if (current.lat !== lat || current.lng !== lon) {
            if (!isTrainBackwardsGlitch(current.lat, current.lng, lat, lon, info.bearing)) {
                const dist = haversineMeters(current.lat, current.lng, lat, lon);
                const canAnimate = !prefersReducedMotion()
                    && typeof requestAnimationFrame === 'function'
                    && dist >= 0.5
                    && dist <= LIVE_TRAIN_MAX_ANIM_JUMP_M;
                if (canAnimate) {
                    ensureLiveTrainAnimGuards();
                    marker._trainAnim = {
                        fromLat: current.lat,
                        fromLng: current.lng,
                        toLat: lat,
                        toLng: lon,
                        start: typeof performance !== 'undefined' ? performance.now() : Date.now(),
                        duration: LIVE_TRAIN_TICK_MS
                    };
                    liveTrainAnimActive.add(marker);
                    scheduleLiveTrainAnimFrame();
                } else {
                    marker._trainAnim = null;
                    liveTrainAnimActive.delete(marker);
                    withoutPopupAutoPan(marker, () => marker.setLatLng([lat, lon]));
                }
            } else {
                // Demora SOFSE: frenar suavemente en la posición actual sin retroceder.
                marker._trainAnim = null;
                liveTrainAnimActive.delete(marker);
            }
        }
        if (marker._transitSignature !== signature) {
            marker._transitSignature = signature;
            marker.setIcon(buildLiveTrainIcon(info));
        }
        refreshOpenMarkerOverlays(marker);
    } else {
        marker = L.marker([lat, lon], { icon: buildLiveTrainIcon(info), zIndexOffset: 250 });
        marker._liveTrain = info;
        marker._transitSignature = signature;
        marker.bindTooltip(layer => buildLiveTrainCompactTooltip(layer._liveTrain), {
            className: 'custom-tooltip',
            direction: 'top',
            offset: [0, -14],
            opacity: 1
        });
        marker.bindPopup(layer => buildLiveTrainPopup(layer._liveTrain), {
            className: 'custom-popup',
            closeButton: true,
            autoClose: true,
            closeOnClick: false,
            maxWidth: 280,
            offset: [0, -12]
        });
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            marker.closeTooltip();
            marker.openPopup();
        });
        store.set(key, marker);
    }

    if (!layers.trainVehicles.hasLayer(marker)) layers.trainVehicles.addLayer(marker);
}

// Agrupa los arribos de una línea en formaciones únicas ubicadas justo antes de su próxima estación.
function computeLiveTrainsForLine(lineId, line, stationItems, arrivalsByStation, nowTs) {
    const byNumero = new Map();
    const withoutNumero = [];

    for (let index = 0; index < stationItems.length; index += 1) {
        const station = stationItems[index];
        const stationKey = station.id || station.stationId || station.name;
        const arrivalData = arrivalsByStation[stationKey]?.data;
        const arrivals = Array.isArray(arrivalData?.arrivals) ? arrivalData.arrivals : [];

        arrivals.forEach(arr => {
            const estimatedTs = Number(arr.estimatedArrivalTs);
            const eta = Number.isFinite(estimatedTs) && estimatedTs > 0
                ? estimatedTs - nowTs
                : Number(arr.etaSeconds);
            if (!Number.isFinite(eta) || eta < -20 || eta > 1800) return;

            const obs = { stationIndex: index, station, arr, eta, estimatedTs: Number.isFinite(estimatedTs) ? estimatedTs : null };
            const numero = arr.numero !== null && arr.numero !== undefined ? String(arr.numero).trim() : '';
            if (numero) {
                if (!byNumero.has(numero)) byNumero.set(numero, []);
                byNumero.get(numero).push(obs);
            } else if (eta <= LIVE_TRAIN_MAX_ETA_SEC) {
                withoutNumero.push(obs);
            }
        });
    }

    const candidates = [];

    byNumero.forEach((observations, numero) => {
        observations.sort((left, right) => left.eta - right.eta);
        const nextObs = observations[0];
        if (!nextObs || nextObs.eta > LIVE_TRAIN_MAX_ETA_SEC) return;

        let dir = 0;
        let segmentSec = LIVE_TRAIN_DEFAULT_SEGMENT_SEC;
        const followingObs = observations.find(obs => obs.stationIndex !== nextObs.stationIndex && obs.eta > nextObs.eta);
        if (followingObs) {
            dir = Math.sign(followingObs.stationIndex - nextObs.stationIndex);
            const stopSpan = Math.abs(followingObs.stationIndex - nextObs.stationIndex);
            if (stopSpan > 0) {
                segmentSec = Math.min(480, Math.max(90, (followingObs.eta - nextObs.eta) / stopSpan));
            }
        }
        if (dir === 0) {
            dir = inferTrainDirectionFromDestination(nextObs.arr.destino, stationItems, nextObs.stationIndex);
        }

        candidates.push({
            key: `num:${numero}`,
            nextObs,
            dir,
            segmentSec
        });
    });

    // Fallback sin número de formación: deduplicar arribos al mismo destino en estaciones contiguas.
    withoutNumero.sort((left, right) => left.eta - right.eta);
    const claimedNoNum = [];
    withoutNumero.forEach(obs => {
        const destNorm = normalizeText(obs.arr.destino || '');
        const dir = inferTrainDirectionFromDestination(obs.arr.destino, stationItems, obs.stationIndex);
        const isDuplicate = claimedNoNum.some(other => {
            if (other.destNorm !== destNorm) return false;
            const indexDiff = Math.abs(other.stationIndex - obs.stationIndex);
            const etaDiff = Math.abs(other.eta - obs.eta);
            return indexDiff <= 2 && etaDiff <= 360;
        });
        if (isDuplicate) return;

        claimedNoNum.push({ destNorm, stationIndex: obs.stationIndex, eta: obs.eta });
        candidates.push({
            key: `${lineId}::dest:${destNorm || 'sin'}::${obs.stationIndex}`,
            nextObs: obs,
            dir,
            segmentSec: LIVE_TRAIN_DEFAULT_SEGMENT_SEC
        });
    });

    return candidates.map(({ key, nextObs, dir, segmentSec }) => {
        const { stationIndex, station, arr, eta, estimatedTs } = nextObs;
        let lat = station.lat;
        let lon = station.lon;
        let bearing = null;

        const prevIndex = dir !== 0 ? stationIndex - dir : -1;
        const nextAlongIndex = dir !== 0 ? stationIndex + dir : -1;
        const prevStation = (prevIndex >= 0 && prevIndex < stationItems.length) ? stationItems[prevIndex] : null;
        const nextAlongStation = (nextAlongIndex >= 0 && nextAlongIndex < stationItems.length) ? stationItems[nextAlongIndex] : null;

        if (prevStation && eta > 0) {
            const progress = computeTrainSegmentProgress(eta, segmentSec);
            lat = prevStation.lat + (station.lat - prevStation.lat) * progress;
            lon = prevStation.lon + (station.lon - prevStation.lon) * progress;
            bearing = computeGeoBearing(prevStation, station);
        } else if (prevStation) {
            bearing = computeGeoBearing(prevStation, station);
        } else if (nextAlongStation) {
            bearing = computeGeoBearing(station, nextAlongStation);
        }

        const minutes = Math.round(Math.max(0, eta) / 60);
        return {
            key,
            lat,
            lon,
            eta,
            info: {
                color: line.color,
                etaText: minutes <= 0 ? 'Ahora' : `En ${minutes} min`,
                shortEta: minutes <= 0 ? 'Ya' : `${minutes}m`,
                shortDest: formatShortTrainDestination(arr.destino),
                lineLabel: line.short || line.name || '',
                lineName: line.name || line.short || '',
                destino: arr.destino,
                ramal: arr.ramal,
                plataforma: arr.plataforma,
                numero: arr.numero,
                stationName: station.name,
                estimatedArrivalTs: estimatedTs,
                bearing
            }
        };
    });
}

function stopLiveTrainTicker() {
    if (liveTrainTickTimer) {
        clearInterval(liveTrainTickTimer);
        liveTrainTickTimer = null;
    }
    stopLiveTrainAnimations();
}

function ensureLiveTrainTicker(hasActiveTrains) {
    if (!hasActiveTrains) {
        stopLiveTrainTicker();
        return;
    }
    if (liveTrainTickTimer) return;
    liveTrainTickTimer = setInterval(() => {
        if (document.hidden || !map || !layers.trainVehicles || markerStores.trainVehicles.size === 0) {
            if (!activeTypes?.train && !globalThis.directionsState?.isOpen) stopLiveTrainTicker();
            return;
        }
        const trainStatic = globalThis.cache.trainStatic || {};
        if (!trainStatic.lines || !trainStatic.stations) return;
        const seenKeys = new Set();
        const allowedTrainLines = globalThis.directionsState?.isOpen && globalThis._directionsActiveTransit?.trainLines?.size > 0
            ? globalThis._directionsActiveTransit.trainLines
            : null;
        const count = renderTrainVehicles(trainStatic.lines, trainStatic.stations, map.getBounds().pad(0.15), seenKeys, allowedTrainLines);
        pruneKeyedLayers(layers.trainVehicles, markerStores.trainVehicles, seenKeys);
        if (count === 0) stopLiveTrainTicker();
    }, LIVE_TRAIN_TICK_MS);
}

function matchesAllowedTrainLines(lineId, line, allowedTrainLines) {
    if (!allowedTrainLines || allowedTrainLines.size === 0) return true;
    const lineName = line?.name || '';
    const lineShort = line?.short || '';
    return allowedTrainLines.has(lineId)
        || allowedTrainLines.has(lineName)
        || allowedTrainLines.has(lineShort)
        || [...allowedTrainLines].some(tl =>
            lineName.toLowerCase().includes(String(tl).toLowerCase())
            || String(lineId).toLowerCase().includes(String(tl).toLowerCase())
        );
}

function renderTrainVehicles(trainLines, trainStations, bounds, seenKeys, allowedTrainLines = null) {
    if (!layers.trainVehicles) return 0;
    let visibleCount = 0;

    // Render de formaciones de trenes estimadas a partir de arribos SOFSE (deduplicadas entre ramales compartidos)
    const arrivalsByStation = globalThis.cache.trainArrivalsByStation || {};
    const nowTs = Math.floor(Date.now() / 1000);
    const allTrains = [];

    Object.entries(trainLines).forEach(([lineId, line]) => {
        if (!matchesAllowedTrainLines(lineId, line, allowedTrainLines)) return;
        const stationItems = (line.stations || [])
            .map(stopId => {
                const station = trainStations[stopId];
                if (!station) return null;
                return { ...station, id: station.id || stopId };
            })
            .filter(Boolean);
        if (stationItems.length < 2) return;

        allTrains.push(...computeLiveTrainsForLine(lineId, line, stationItems, arrivalsByStation, nowTs));
    });

    const dedupedTrains = dedupeLiveTrainsAcrossLines(allTrains);
    dedupedTrains.forEach(train => {
        if (!bounds.contains([train.lat, train.lon])) return;
        seenKeys.add(train.key);
        upsertLiveTrainMarker(train.key, train.lat, train.lon, train.info);
        visibleCount += 1;
    });

    ensureLiveTrainTicker(visibleCount > 0);
    return visibleCount;
}

Object.assign(globalThis, { formatShortTrainDestination, computeGeoBearing, findTrainStationIndexByName, inferTrainDirectionFromDestination, computeTrainSegmentProgress, isTrainBackwardsGlitch, dedupeLiveTrainsAcrossLines, buildLiveTrainSvg, buildLiveTrainIcon, buildLiveTrainCompactTooltip, buildLiveTrainPopup, upsertLiveTrainMarker, computeLiveTrainsForLine, stopLiveTrainTicker, stopLiveTrainAnimations, ensureLiveTrainTicker, renderTrainVehicles, LIVE_TRAIN_MAX_ETA_SEC, LIVE_TRAIN_DEFAULT_SEGMENT_SEC, LIVE_TRAIN_TICK_MS });
export { formatShortTrainDestination, computeGeoBearing, findTrainStationIndexByName, inferTrainDirectionFromDestination, computeTrainSegmentProgress, isTrainBackwardsGlitch, dedupeLiveTrainsAcrossLines, buildLiveTrainSvg, buildLiveTrainIcon, buildLiveTrainCompactTooltip, buildLiveTrainPopup, upsertLiveTrainMarker, computeLiveTrainsForLine, stopLiveTrainTicker, stopLiveTrainAnimations, ensureLiveTrainTicker, renderTrainVehicles, LIVE_TRAIN_MAX_ETA_SEC, LIVE_TRAIN_DEFAULT_SEGMENT_SEC, LIVE_TRAIN_TICK_MS };
