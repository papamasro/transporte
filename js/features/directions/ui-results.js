// Renderizado de opciones, selector de ramales y detalle paso a paso de Cómo llegar.
// ─── Renderizado de Resultados en el Panel ───────────────────────────────────

function renderDirectionsInitialPrompt() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    syncDirectionsEmptySheetState();
    const missingOrigin = !directionsState.origin;
    const dotCls = missingOrigin ? 'origin-dot' : 'dest-dot';
    const copy = missingOrigin
        ? `${mapTapVerb()} para marcar tu salida o escribila arriba.`
        : `${mapTapVerb()} para marcar tu destino o escribilo arriba.`;
    container.innerHTML = `
        <div class="directions-empty directions-empty-compact" data-peek-end>
            <span class="directions-dot ${dotCls}" aria-hidden="true"></span>
            <span>${copy}</span>
        </div>
    `;
    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }
}

function renderDirectionsLoading() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    container.innerHTML = `
        <div class="directions-loading">
            <i aria-hidden="true" data-lucide="loader-2" class="w-6 h-6 animate-spin text-indigo-500"></i>
            <span>Buscando opciones…</span>
        </div>
    `;
    if (typeof createLucideIconsIn === 'function') {
        createLucideIconsIn(container);
    }
}

function formatWalkSummaryBlocks(route) {
    const meters = getRouteTotalWalkMeters(route);
    if (!Number.isFinite(meters) || meters <= 0) return 'Sin caminata';
    const blocks = Math.max(1, Math.round(meters / WALK_BLOCK_METERS));
    return `${blocks} ${blocks === 1 ? 'cuadra' : 'cuadras'} a pie`;
}

function buildBusCartelSummaryLine(route, safeHtml) {
    const busLegs = (route?.legs || []).filter(leg => leg?.mode === 'bus' && ((Array.isArray(leg._allBranches) && leg._allBranches.length > 0) || (Array.isArray(leg.validBranches) && leg.validBranches.length > 0) || leg.destinationSummary || leg.destination));
    if (busLegs.length === 0) return null;
    const leg = busLegs[0];
    const lineLabel = String(leg.displayLineName || leg.lineName || 'Colectivo').replace(/^Línea\s*/i, '');
    const allBranches = Array.isArray(leg._allBranches) && leg._allBranches.length > 0
        ? leg._allBranches
        : (Array.isArray(leg.validBranches) ? leg.validBranches : []);
    const count = allBranches.length > 0 ? allBranches.length : 1;
    const destText = leg.destinationSummary || leg.destination || '';
    const fastTypes = Array.isArray(leg.serviceTypes) && leg.serviceTypes.length > 0
        ? leg.serviceTypes
        : (leg.serviceType ? [leg.serviceType] : []);
    const fastTag = fastTypes.length > 0
        ? `<span class="dir-service-badge is-fast"><span aria-hidden="true">${/diferencial/i.test(fastTypes[0]) ? '⭐' : '⚡'}</span> ${safeHtml(fastTypes[0])}</span>`
        : '';
    const selectedTag = leg.selectedBranch
        ? `<span class="dir-branch-selected-tag">Solo ${safeHtml(leg.selectedBranch)}</span>`
        : '';
    const prefix = leg.selectedBranch ? '' : (count > 1 ? `${count} ramales · ` : '');
    return {
        lineLabel,
        count,
        destText,
        fastTag,
        compactHtml: (destText || selectedTag)
            ? `<div class="dir-compact-cartel-line">${selectedTag}<span class="dir-compact-cartel-text">${prefix}${safeHtml(destText)}</span>${fastTag}</div>`
            : ''
    };
}

function getBranchDisplayMinutes(branch, serviceId) {
    if (!branch) return null;
    if (branch.rideMinByService && typeof branch.rideMinByService === 'object') {
        const svcVal = Number(branch.rideMinByService[serviceId] ?? branch.rideMinByService.HI ?? Object.values(branch.rideMinByService)[0]);
        if (Number.isFinite(svcVal) && svcVal > 0) return Math.round(svcVal);
    }
    const raw = Number(branch.busMinutes);
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
}

function buildBusBranchSelectorHtml(route, routeIndex, safeHtml, nowMs = Date.now()) {
    const busLeg = (route?.legs || []).find(leg => leg?.mode === 'bus');
    if (!busLeg) return '';
    const allBranches = Array.isArray(busLeg._allBranches) && busLeg._allBranches.length > 0
        ? busLeg._allBranches
        : (Array.isArray(busLeg.validBranches) ? busLeg.validBranches : []);
    if (allBranches.length === 0) return '';

    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const serviceId = typeof getBuenosAiresClock === 'function' ? getBuenosAiresClock(nowMs).serviceId : 'HI';
    const rawLine = String(busLeg.displayLineName || busLeg.lineName || 'Colectivo').replace(/^Línea\s*/i, '');
    const baseLine = rawLine.replace(/[^0-9]/g, '') || rawLine;
    const selected = String(busLeg.selectedBranch || '').trim();

    const shortDest = raw => String(raw || '').replace(/^(?:Est\.|Estación)\s+/i, '').trim();

    // Si la línea tiene un único ramal, no mostrar un selector aparte (ya está en el chip principal).
    if (allBranches.length <= 1) {
        return '';
    }

    const expandedSections = directionsState.expandedCardSections instanceof Set
        ? directionsState.expandedCardSections
        : (directionsState.expandedCardSections = new Set());
    const branchesKey = `${routeIndex}:branches`;
    const branchesOpen = expandedSections.has(branchesKey);

    const allChip = `
        <button type="button" class="dir-branch-pill is-all${!selected ? ' is-selected' : ''}" data-action="directions-select-branch" data-route-idx="${routeIndex}" data-action-arg="all" data-action-stop="true" aria-pressed="${!selected}">
            <span>Todos (${allBranches.length})</span>
        </button>
    `;

    const uniqueDests = new Set(allBranches.map(b => shortDest(b.destination).toLowerCase()).filter(Boolean));
    const showDestInPill = uniqueDests.size > 1;

    const renderBranchChip = (b) => {
        const isPicked = Boolean(selected && selected.toUpperCase() === String(b.line || '').toUpperCase());
        const bMin = getBranchDisplayMinutes(b, serviceId);
        const icon = b.serviceType ? (/diferencial/i.test(b.serviceType) ? '⭐ ' : '⚡ ') : '';
        const modeShort = b.serviceType
            ? (/semirr/i.test(b.serviceType) ? 'Semirráp.' : b.serviceType)
            : '';
        const destClean = showDestInPill ? shortDest(b.destination) : '';
        const middleLabel = [destClean, modeShort].filter(Boolean).join(' ') || shortDest(b.destination) || 'Común';
        const minTag = bMin ? ` · ${bMin}'` : '';
        return `
            <button type="button" class="dir-branch-pill${isPicked ? ' is-selected' : ''}${b.serviceType ? ' is-fast-branch' : ''}" data-action="directions-select-branch" data-route-idx="${routeIndex}" data-action-arg="${safeHtml(b.line || '')}" data-action-stop="true" aria-pressed="${isPicked}" title="${safeHtml(`${b.line || ''} ${b.destination || ''} ${b.serviceType || 'Común'}`.trim())}">
                <span class="dir-branch-pill-code">${icon}${safeHtml(b.line || '')}</span>
                <span class="dir-branch-pill-label">${safeHtml(middleLabel)}${safeHtml(minTag)}</span>
            </button>
        `;
    };

    const fastBranches = allBranches.filter(b => Boolean(b.serviceType));
    const commonBranches = allBranches.filter(b => !b.serviceType);
    const hasBothGroups = fastBranches.length > 0 && commonBranches.length > 0;

    const groupsHtml = hasBothGroups
        ? `
            <div class="dir-branch-pills-row">${allChip}</div>
            <div class="dir-branch-group">
                <div class="dir-branch-group-label">⚡ Rápido / Expreso (${fastBranches.length})</div>
                <div class="dir-branch-pills-row">${fastBranches.map(renderBranchChip).join('')}</div>
            </div>
            <div class="dir-branch-group">
                <div class="dir-branch-group-label">Común (${commonBranches.length})</div>
                <div class="dir-branch-pills-row">${commonBranches.map(renderBranchChip).join('')}</div>
            </div>
        `
        : `<div class="dir-branch-pills-row">${allChip}${allBranches.map(renderBranchChip).join('')}</div>`;

    const selectedBranchObj = selected
        ? allBranches.find(b => String(b?.line || '').toUpperCase() === selected.toUpperCase())
        : null;
    let footerMeta = '';
    if (selectedBranchObj) {
        const parts = [
            selectedBranchObj.destination,
            selectedBranchObj.serviceType || 'Común',
            selectedBranchObj.via,
            Number.isFinite(Number(selectedBranchObj.stopsCount)) && Number(selectedBranchObj.stopsCount) > 0 ? `${selectedBranchObj.stopsCount} paradas` : '',
            selectedBranchObj.sameStop === false && selectedBranchObj.boardStop ? `subís en ${fmtStop(selectedBranchObj.boardStop)}` : ''
        ].filter(Boolean);
        footerMeta = parts.join(' · ');
    }

    const summaryPillText = selected
        ? `Solo ${selected}`
        : `Todos`;

    return `
        <div class="dir-collapsible-block dir-branch-collapsible${branchesOpen ? ' is-open' : ''}">
            <button type="button" class="dir-detail-toggle" data-toggle-section="branches" data-route-idx="${routeIndex}" data-action-stop="true" aria-expanded="${branchesOpen}">
                <span class="dir-detail-toggle-main">
                    <span class="dir-detail-toggle-title">🔀 Ramales del ${safeHtml(baseLine)} (${allBranches.length})</span>
                    <span class="dir-branch-active-pill">${safeHtml(summaryPillText)}</span>
                </span>
                <span class="dir-detail-toggle-cta">${branchesOpen ? 'Ocultar ▴' : 'Elegir ▾'}</span>
            </button>
            <div class="dir-detail-panel dir-branch-panel" data-section-panel="branches" ${branchesOpen ? '' : 'hidden'}>
                <div class="dir-branch-picker" role="group" aria-label="Ramales del ${safeHtml(baseLine)} (${allBranches.length})">
                    ${groupsHtml}
                    ${footerMeta ? `<div class="dir-branch-selected-meta">${safeHtml(footerMeta)}</div>` : ''}
                </div>
            </div>
        </div>
    `;
}

function selectDirectionsBusBranch(routeIndex, branchLine) {
    const routes = directionsState.routes;
    if (!Array.isArray(routes) || !routes[routeIndex]) return false;
    const route = routes[routeIndex];
    const busLegIdx = (route.legs || []).findIndex(l => l && l.mode === 'bus');
    if (busLegIdx < 0) return false;
    const busLeg = route.legs[busLegIdx];

    if (!route._branchAllSnapshot) {
        const origBranches = Array.isArray(busLeg.validBranches) ? busLeg.validBranches.slice() : [];
        busLeg._allBranches = origBranches;
        route._branchAllSnapshot = {
            title: route.title,
            durationMin: route.durationMin,
            distanceMeters: route.distanceMeters,
            summaryPills: (route.summaryPills || []).map(p => ({ ...p })),
            steps: (route.steps || []).map(s => ({ ...s })),
            legs: (route.legs || []).map(l => ({
                ...l,
                ...(Array.isArray(l.validBranches) ? { validBranches: l.validBranches.slice() } : {}),
                ...(Array.isArray(l.serviceTypes) ? { serviceTypes: l.serviceTypes.slice() } : {}),
            })),
        };
    }

    const snap = route._branchAllSnapshot;
    const allBranches = Array.isArray(busLeg._allBranches) ? busLeg._allBranches : (snap.legs[busLegIdx]?.validBranches || []);
    const targetRaw = String(branchLine || 'all').trim();
    const currentlySelected = String(busLeg.selectedBranch || '').trim();
    const shouldResetAll = !targetRaw
        || targetRaw.toLowerCase() === 'all'
        || (currentlySelected && currentlySelected.toUpperCase() === targetRaw.toUpperCase());

    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const fmtDist = m => (typeof formatDistanceText === 'function' ? formatDistanceText(m) : `${Math.round(m)} m`);

    if (shouldResetAll) {
        route.title = snap.title;
        route.durationMin = snap.durationMin;
        route.distanceMeters = snap.distanceMeters;
        route.summaryPills = snap.summaryPills.map(p => ({ ...p }));
        route.steps = snap.steps.map(s => ({ ...s }));
        route.legs = snap.legs.map(l => ({
            ...l,
            ...(Array.isArray(l.validBranches) ? { validBranches: l.validBranches.slice() } : {}),
            ...(Array.isArray(l.serviceTypes) ? { serviceTypes: l.serviceTypes.slice() } : {}),
        }));
        route.legs[busLegIdx]._allBranches = allBranches;
        delete route.legs[busLegIdx].selectedBranch;
    } else {
        const chosen = allBranches.find(b => String(b?.line || '').toUpperCase() === targetRaw.toUpperCase())
            || (/^\d+[A-ZÑ][A-ZÑ0-9]*$/i.test(targetRaw) ? {
                line: targetRaw.toUpperCase(),
                branch: targetRaw.replace(/^\d+/, '').toUpperCase(),
                destination: snap.legs[busLegIdx]?.destination || '',
                serviceType: '',
                via: 'en vivo (GPS)'
            } : null);
        if (!chosen) return false;

        const baseLeg = snap.legs[busLegIdx];
        const nextLegs = snap.legs.map(l => ({ ...l }));
        const nextBus = nextLegs[busLegIdx];
        const branchLabel = `Línea ${chosen.line}`;
        const boardName = chosen.boardStop ? fmtStop(chosen.boardStop) : baseLeg.fromName;
        const alightName = chosen.alightStop ? fmtStop(chosen.alightStop) : baseLeg.toName;

        nextBus.selectedBranch = chosen.line;
        nextBus._allBranches = allBranches;
        nextBus.validBranches = [chosen];
        nextBus.lineName = branchLabel;
        nextBus.displayLineName = branchLabel;
        nextBus.headsign = chosen.headsign || baseLeg.headsign || '';
        nextBus.destination = chosen.destination || chosen.line;
        nextBus.destinationSummary = chosen.destination || chosen.line;
        nextBus.serviceType = chosen.serviceType || '';
        nextBus.serviceTypes = chosen.serviceType ? [chosen.serviceType] : [];
        nextBus.hasCommonService = !chosen.serviceType;
        nextBus.via = chosen.via || '';
        nextBus.fromName = boardName;
        nextBus.toName = alightName;
        if (Number.isFinite(Number(chosen.directionId))) nextBus.directionId = Number(chosen.directionId);
        if (Number.isFinite(Number(chosen.busMinutes)) && Number(chosen.busMinutes) > 0) {
            nextBus.durationMin = Math.round(Number(chosen.busMinutes));
        }
        nextBus.rideMinByService = chosen.rideMinByService || null;
        if (Number.isFinite(Number(chosen.distanceMeters)) && Number(chosen.distanceMeters) > 0) {
            nextBus.distanceMeters = Math.round(Number(chosen.distanceMeters));
        }
        if (Number.isFinite(Number(chosen.stopsCount)) && Number(chosen.stopsCount) > 0) {
            nextBus.stopsCount = Number(chosen.stopsCount);
        }
        if (chosen.timeSource) nextBus.timeSource = chosen.timeSource;
        nextBus.schedule = chosen.schedule || null;
        if (Array.isArray(chosen.coords) && chosen.coords.length >= 2) {
            nextBus.coords = chosen.coords;
        }
        if (Array.isArray(chosen.approachCoords) && chosen.approachCoords.length >= 2) {
            nextBus.approachCoords = chosen.approachCoords;
        }
        if (Array.isArray(chosen.stops) && chosen.stops.length >= 2) {
            nextBus.stops = chosen.stops.map(s => ({ ...s, name: fmtStop(s.name) }));
        }

        // Si el ramal elegido sube o baja en otra parada, actualizar las caminatas de acceso/egreso.
        const origPt = directionsState.origin;
        const destPt = directionsState.destination;
        const walkBefore = busLegIdx > 0 && nextLegs[busLegIdx - 1]?.mode === 'walk' ? nextLegs[busLegIdx - 1] : null;
        const walkAfter = busLegIdx + 1 < nextLegs.length && nextLegs[busLegIdx + 1]?.mode === 'walk' ? nextLegs[busLegIdx + 1] : null;
        if (walkBefore && Number.isFinite(Number(chosen.walkToStopMeters))) {
            walkBefore.distanceMeters = Math.round(Number(chosen.walkToStopMeters));
            walkBefore.durationMin = walkBefore.distanceMeters < 30 ? 0 : Math.max(1, Math.round(walkBefore.distanceMeters / 80));
            walkBefore.toName = boardName;
            if (origPt && Number.isFinite(Number(chosen.boardLat)) && Number.isFinite(Number(chosen.boardLon))) {
                walkBefore.coords = [[origPt.lat, origPt.lon], [Number(chosen.boardLat), Number(chosen.boardLon)]];
            }
        }
        if (walkAfter && Number.isFinite(Number(chosen.walkFromStopMeters))) {
            walkAfter.distanceMeters = Math.round(Number(chosen.walkFromStopMeters));
            walkAfter.durationMin = walkAfter.distanceMeters < 30 ? 0 : Math.max(1, Math.round(walkAfter.distanceMeters / 80));
            walkAfter.fromName = alightName;
            if (destPt && Number.isFinite(Number(chosen.alightLat)) && Number.isFinite(Number(chosen.alightLon))) {
                walkAfter.coords = [[Number(chosen.alightLat), Number(chosen.alightLon)], [destPt.lat, destPt.lon]];
            }
        }

        const totalDist = nextLegs.reduce((sum, l) => sum + (Number(l.distanceMeters) || 0), 0);
        const destPart = chosen.destination ? ` hacia ${chosen.destination}` : '';
        const extras = [chosen.serviceType, chosen.via].filter(Boolean).join(' · ');
        const stopsNote = Number.isFinite(Number(nextBus.stopsCount)) ? `${nextBus.stopsCount} paradas; ` : '';
        const nextSteps = [];
        const nextPills = [];
        if (walkBefore && walkBefore.distanceMeters >= 30) {
            nextSteps.push({ icon: '🚶', text: `Caminar ${fmtDist(walkBefore.distanceMeters)} (~${walkBefore.durationMin} min) hasta ${boardName}` });
            nextPills.push({ icon: '🚶', text: `${walkBefore.durationMin}m`, color: '#64748b' });
        }
        nextSteps.push({
            icon: '🚌',
            text: `Tomar ${branchLabel}${destPart}${extras ? ` (${extras})` : ''} en ${boardName} y bajar en ${alightName} (${stopsNote}viaje ~${nextBus.durationMin} min)`
        });
        nextPills.push({ icon: '🚌', text: branchLabel, color: nextBus.color || '#f59e0b' });
        if (walkAfter && walkAfter.distanceMeters >= 30) {
            nextSteps.push({ icon: '🚶', text: `Caminar ${fmtDist(walkAfter.distanceMeters)} (~${walkAfter.durationMin} min) hasta destino` });
            nextPills.push({ icon: '🚶', text: `${walkAfter.durationMin}m`, color: '#64748b' });
        }

        route.legs = nextLegs;
        route.title = chosen.destination ? `${branchLabel} · ${chosen.destination}` : branchLabel;
        route.distanceMeters = totalDist;
        route.summaryPills = nextPills;
        route.steps = nextSteps;
    }

    const nowMs = Date.now();
    const timing = computeRouteDepartureTiming(route, nowMs);
    if (typeof syncRouteDurationWithTiming === 'function') {
        syncRouteDurationWithTiming(route, timing, nowMs);
    }
    route._timing = timing;

    directionsState.selectedRouteIndex = routeIndex;
    directionsState.step = 'route';
    directionsState.cameraMode = 'boarding';
    directionsState.userMovedCamera = false;

    renderDirectionsResults();
    syncDirectionsSaveTripButton();
    if (typeof drawDirectionsRoute === 'function') {
        drawDirectionsRoute(route, { fitBounds: true });
    }
    if (typeof renderMarkers === 'function') {
        renderMarkers();
    }
    if (typeof enrichAccessWalkingLegsForRoutes === 'function') {
        enrichAccessWalkingLegsForRoutes([route], { selectedIndex: 0 });
    }
    return true;
}

function buildBusCartelCompactHtml(route, safeHtml) {
    return buildBusCartelSummaryLine(route, safeHtml)?.compactHtml || '';
}

function buildBusCartelDetailHtml(route, safeHtml) {
    const fmtStop = name => (typeof formatBusStopName === 'function' ? formatBusStopName(name) : name);
    const groupBranchesByDest = (list) => {
        const byDest = new Map();
        for (const b of list) {
            const dest = String(b.destination || b.headsign || b.line || '').trim();
            if (!dest) continue;
            const key = dest.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^(?:est\.|estacion)\s+/i, '').trim();
            if (!byDest.has(key)) {
                byDest.set(key, { destination: dest, commonVias: new Set(), hasCommon: false, fastModes: new Map() });
            } else if (/^est\./i.test(byDest.get(key).destination) && !/^est\./i.test(dest)) {
                byDest.get(key).destination = dest;
            }
            const entry = byDest.get(key);
            const via = String(b.via || '').trim();
            if (b.serviceType) {
                if (!entry.fastModes.has(b.serviceType)) entry.fastModes.set(b.serviceType, new Set());
                if (via) entry.fastModes.get(b.serviceType).add(via);
            } else {
                entry.hasCommon = true;
                if (via) entry.commonVias.add(via);
            }
        }
        return [...byDest.values()];
    };
    const renderGroupRows = (groups) => groups.map(g => {
        const tags = [];
        if (g.hasCommon) {
            const vias = [...g.commonVias].slice(0, 2).join(', ');
            tags.push(`<span class="dir-service-badge is-common">Común${vias ? ` (${safeHtml(vias)})` : ''}</span>`);
        }
        for (const [stype, viaSet] of g.fastModes) {
            const icon = /diferencial/i.test(stype) ? '⭐' : '⚡';
            const vias = [...viaSet].slice(0, 1).join(', ');
            tags.push(`<span class="dir-service-badge is-fast"><span aria-hidden="true">${icon}</span> ${safeHtml(stype)}${vias ? ` (${safeHtml(vias)})` : ''}</span>`);
        }
        return `
            <div class="dir-branch-row">
                <span class="dir-branch-dest">${safeHtml(g.destination)}</span>
                <div class="dir-branch-tags">${tags.join('')}</div>
            </div>
        `;
    }).join('');

    return (route.legs || [])
        .filter(leg => leg?.mode === 'bus' && ((Array.isArray(leg.validBranches) && leg.validBranches.length > 0) || leg.destination))
        .map(leg => {
            const list = Array.isArray(leg.validBranches) && leg.validBranches.length > 0
                ? leg.validBranches
                : [{ destination: leg.destination, serviceType: leg.serviceType, via: leg.via, sameStop: true, boardStop: leg.fromName }];
            const sameStop = list.filter(b => b.sameStop !== false);
            const otherStop = list.filter(b => b.sameStop === false);
            const primaryGroups = groupBranchesByDest(sameStop.length > 0 ? sameStop : list);
            const otherByStop = new Map();
            for (const b of otherStop) {
                const key = fmtStop(b.boardStop || 'otra parada cercana');
                if (!otherByStop.has(key)) otherByStop.set(key, []);
                otherByStop.get(key).push(b);
            }
            const extraGroupsHtml = [...otherByStop.entries()].map(([stopName, subList]) => `
                <div class="dir-branches-subrow">
                    <span class="dir-branches-sublabel">También desde ${safeHtml(stopName)}:</span>
                    ${renderGroupRows(groupBranchesByDest(subList))}
                </div>
            `).join('');
            const lineLabel = leg.displayLineName || leg.lineName || 'Colectivo';
            return `
                <div class="dir-valid-branches">
                    <div class="dir-branches-header">Cartel del ${safeHtml(lineLabel.replace(/^Línea\s*/i, ''))} que te sirve</div>
                    <div class="dir-branch-list">${renderGroupRows(primaryGroups)}</div>
                    ${extraGroupsHtml}
                </div>
            `;
        }).join('');
}

function buildCardBoardStopHtml(route, safeHtml) {
    if (!route || route.type === 'walk') return '';
    const firstTransit = (route.legs || []).find(leg => leg && leg.mode !== 'walk');
    if (!firstTransit) return '';
    const rawStop = firstTransit.boardStopName
        || firstTransit.stops?.find(s => s.role === 'board')?.name
        || firstTransit.fromName
        || '';
    if (!rawStop) return '';
    const cleanStop = (firstTransit.mode === 'bus' && typeof formatBusStopName === 'function')
        ? formatBusStopName(rawStop)
        : String(rawStop).replace(/^\d+\s*[-–:]\s*/, '').trim();
    if (!cleanStop || /^Origen$/i.test(cleanStop)) return '';
    const actionVerb = firstTransit.mode === 'bike' ? 'Retirás en' : 'Subís en';
    return `<div class="dir-card-board-line"><span aria-hidden="true">📍</span><span>${actionVerb} <strong>${safeHtml(cleanStop)}</strong></span></div>`;
}

function renderDirectionsResults() {
    const container = document.getElementById('directions-results');
    if (!container) return;
    syncDirectionsEmptySheetState();

    const allRoutes = directionsState.routes || [];
    if (allRoutes.length === 0) {
        const { origin, destination } = directionsState;
        if (!origin || !destination) {
            renderDirectionsInitialPrompt();
            return;
        }
        const distM = (typeof haversineMeters === 'function')
            ? haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon)
            : 0;
        const longHint = distM > 6000
            ? 'No encontramos una ruta directa en transporte público para este trayecto. Probá subir el límite de cuadras en Opciones o elegir un punto intermedio.'
            : `No encontramos rutas dentro de ${directionsState.walkBlocks} cuadras a pie. Probá subir el límite en Opciones.`;
        container.innerHTML = `<p class="directions-empty">${longHint}</p>`;
        return;
    }

    const filteredEntries = getFilteredDirectionsEntries();
    if (filteredEntries.length === 0) {
        container.innerHTML = `<p class="directions-empty">No hay recorridos para este filtro. Probá tocar <strong>Todos</strong> arriba.</p>`;
        return;
    }

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const nowMs = Date.now();
    const visibleLimit = Math.max(6, Number(directionsState.visibleCount) || 6);
    const visibleEntries = filteredEntries.slice(0, visibleLimit);
    const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);
    const comparedSet = directionsState.comparedRouteIndices instanceof Set ? directionsState.comparedRouteIndices : new Set();

    const activeCount = Number.isInteger(directionsState.selectedRouteIndex) ? 1 : 0;
    const extraComparedCount = [...comparedSet].filter(i => i !== directionsState.selectedRouteIndex && !!allRoutes[i]).length;
    const onMapCount = activeCount + extraComparedCount;
    const subtitleText = extraComparedCount > 0
        ? `${onMapCount} comparados en el mapa`
        : (activeCount > 0 ? 'Tocá otra opción para cambiar' : 'Tocá una opción para ver dónde subís');
    const headerHtml = `
        <div class="dir-options-header" data-peek-end>
            <h3 class="dir-options-title">${filteredEntries.length} ${filteredEntries.length === 1 ? 'recorrido' : 'recorridos'}</h3>
            <span class="dir-options-subtitle">${subtitleText}</span>
        </div>
    `;

    const cardsHtml = visibleEntries.map(({ route, index }) => {
        const isActive = index === directionsState.selectedRouteIndex;
        const isCompared = comparedSet.has(index);
        const isOnMap = isActive || isCompared;
        const accentColor = route.legs?.find(l => l && l.mode !== 'walk')?.color || '#4f46e5';
        const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
        const timing = computeRouteDepartureTiming(route, nowMs);
        if (typeof syncRouteDurationWithTiming === 'function') {
            syncRouteDurationWithTiming(route, timing, nowMs);
        }
        route._timing = timing;
        const timingHtml = buildRouteTimingHtml(timing, { routeIndex: index, compact: !isActive });
        const walkSummary = formatWalkSummaryBlocks(route);

        const busLegsForPills = (route.legs || []).filter(l => l && l.mode === 'bus');
        let busPillCursor = 0;
        // En viajes en transporte público o bici, ocultar píldoras de caminata del resumen (se explican en Paso a paso).
        const visiblePills = route.type === 'walk'
            ? (route.summaryPills || [])
            : (route.summaryPills || []).filter(p => p && p.icon !== '🚶');
        const pillsHtml = visiblePills.map((pill, pIdx) => {
            let pillText = String(pill.text || '');
            if (pill.icon === '🚌') {
                const matchingLeg = busLegsForPills[busPillCursor++];
                const compactName = pillText.replace(/^Línea\s+/i, '').trim() || pillText;
                const allBr = Array.isArray(matchingLeg?._allBranches) && matchingLeg._allBranches.length > 0
                    ? matchingLeg._allBranches
                    : (Array.isArray(matchingLeg?.validBranches) ? matchingLeg.validBranches : []);
                if (busLegsForPills.length === 1 && allBr.length <= 1) {
                    const dest = String(matchingLeg?.destination || allBr[0]?.destination || '').trim();
                    pillText = dest ? `${compactName} · ${dest}` : compactName;
                } else {
                    const rideMin = Number(matchingLeg?.durationMin);
                    if (Number.isFinite(rideMin) && rideMin > 0 && !/\d+\s*(?:m|min)\b/i.test(pillText)) {
                        pillText = `${compactName} · ${rideMin}m`;
                    }
                }
            }
            const pillColor = safeHtml(pill.color || '#4f46e5');
            return `
                ${pIdx > 0 ? '<span class="leg-arrow" aria-hidden="true">➔</span>' : ''}
                <span class="leg-pill${pill.icon === '🚶' ? ' is-walk-pill' : ''}" style="--pill-color: ${pillColor};">
                    <span aria-hidden="true">${safeHtml(pill.icon)}</span>
                    <span>${safeHtml(pillText)}</span>
                </span>
            `;
        }).join('');
        const boardStopHtml = buildCardBoardStopHtml(route, safeHtml);
        const cartelMeta = buildBusCartelSummaryLine(route, safeHtml);
        const cartelCompactHtml = !isActive && cartelMeta ? cartelMeta.compactHtml : '';

        let expandedHtml = '';
        if (isActive) {
            const branchPickerHtml = buildBusBranchSelectorHtml(route, index, safeHtml, nowMs);
            const steps = route.steps || [];
            const stepsHtml = steps.map((step, sIdx) => `
                <li class="dir-timeline-step is-clickable" role="button" tabindex="0" data-action="directions-focus-step" data-route-idx="${index}" data-action-arg="${sIdx}" data-action-stop="true" title="Ver este tramo en el mapa">
                    <span class="dir-timeline-icon" aria-hidden="true">${safeHtml(step.icon)}</span>
                    <span class="dir-timeline-text">${safeHtml(step.text)}</span>
                    <span class="dir-timeline-focus-hint" aria-hidden="true">Ver ↗</span>
                </li>
            `).join('');
            const expandedSections = directionsState.expandedCardSections instanceof Set
                ? directionsState.expandedCardSections
                : (directionsState.expandedCardSections = new Set());
            const stepsKey = `${index}:steps`;
            const stepsOpen = expandedSections.has(stepsKey);

            const stepsToggleHtml = steps.length > 0 ? `
                <div class="dir-collapsible-block${stepsOpen ? ' is-open' : ''}">
                    <button type="button" class="dir-detail-toggle" data-toggle-section="steps" data-route-idx="${index}" data-action-stop="true" aria-expanded="${stepsOpen}">
                        <span class="dir-detail-toggle-main">
                            <span class="dir-detail-toggle-title">📍 Paso a paso (${steps.length})</span>
                        </span>
                        <span class="dir-detail-toggle-cta">${stepsOpen ? 'Ocultar ▴' : 'Ver ▾'}</span>
                    </button>
                    <div class="dir-detail-panel" data-section-panel="steps" ${stepsOpen ? '' : 'hidden'}>
                        <ol class="dir-timeline" aria-label="Paso a paso del recorrido">
                            ${stepsHtml}
                        </ol>
                    </div>
                </div>
            ` : '';

            const hasTripEndpoints = !!(directionsState.origin && directionsState.destination);
            const activeBranchMeta = getActiveSelectedBusBranchMeta();
            const favTarget = hasTripEndpoints && typeof getTripFavoriteTarget === 'function'
                ? getTripFavoriteTarget(directionsState.origin, directionsState.destination, directionsState.walkBlocks, activeBranchMeta)
                : null;
            const isSavedTrip = !!(favTarget && typeof isFavorite === 'function' && isFavorite(favTarget));
            const saveLabelText = isSavedTrip
                ? (activeBranchMeta?.line ? `Guardado ${activeBranchMeta.line}` : 'Guardado')
                : (activeBranchMeta?.line ? `Guardar ${activeBranchMeta.line}` : 'Guardar');
            const actionsBarHtml = hasTripEndpoints ? `
                <div class="dir-card-actions-bar">
                    <button type="button" id="directions-save-trip-btn" data-action="directions-toggle-fav-trip" data-action-stop="true" class="dir-card-action-btn is-save${isSavedTrip ? ' is-saved' : ''}" aria-pressed="${isSavedTrip}" title="${isSavedTrip ? 'Quitar de favoritos' : 'Guardar en favoritos'}">
                        <span class="dir-save-trip-star" aria-hidden="true">${isSavedTrip ? '★' : '☆'}</span>
                        <span id="directions-save-trip-label">${safeHtml(saveLabelText)}</span>
                    </button>
                    <button type="button" id="directions-share-trip-btn" data-action="directions-share-trip" data-action-stop="true" class="dir-card-action-btn" title="Copiar link de este viaje">
                        <span aria-hidden="true">🔗</span>
                        <span>Link</span>
                    </button>
                    <button type="button" id="directions-share-wa-btn" data-action="directions-share-whatsapp" data-action-stop="true" class="dir-card-action-btn is-whatsapp" title="Enviar este viaje por WhatsApp">
                        <span aria-hidden="true">💬</span>
                        <span>WhatsApp</span>
                    </button>
                </div>
            ` : '';

            expandedHtml = `
                <div class="dir-accordion-body">
                    <div class="card-timing-slot" data-timing-slot="${index}" data-timing-expanded="true">
                        ${timingHtml}
                    </div>
                    ${branchPickerHtml}
                    ${stepsToggleHtml}
                    ${actionsBarHtml}
                </div>
            `;
        }

        const compareLabel = isActive ? 'En mapa' : (isCompared ? '✓ Comparando' : 'Comparar');
        return `
            <article class="directions-card dir-accordion-card${isActive ? ' is-active is-expanded' : ' is-compact'}${isCompared ? ' is-compared' : ''}" data-route-index="${index}" style="--route-accent:${safeHtml(accentColor)}">
                <div class="dir-accordion-head" role="button" tabindex="0" aria-expanded="${isActive}" aria-label="Opción ${index + 1}, ${safeHtml(fmtDur(route.durationMin))}. ${isActive ? 'Seleccionada' : 'Ver recorrido'}">
                    <div class="dir-accordion-main">
                        <div class="card-header-row">
                            <div class="card-duration-wrap">
                                <span class="card-duration">${safeHtml(fmtDur(route.durationMin))}</span>
                            </div>
                            <div class="card-header-right">
                                ${tagBadge}
                            </div>
                        </div>
                        ${boardStopHtml}
                        <div class="card-legs-flow">
                            ${pillsHtml}
                        </div>
                        ${cartelCompactHtml}
                        ${!isActive ? `<div class="card-timing-slot" data-timing-slot="${index}" data-timing-expanded="false">${timingHtml}</div>` : ''}
                    </div>
                    <button type="button" class="dir-compare-toggle${isOnMap ? ' is-checked' : ''}${isActive ? ' is-primary-active' : ''}" data-compare-index="${index}" data-action-stop="true" aria-pressed="${isOnMap}" aria-label="${isOnMap ? 'Quitar recorrido del mapa' : 'Comparar recorrido en el mapa'}" title="${isActive ? 'Ocultar del mapa' : (isCompared ? 'Dejar de comparar en el mapa' : 'Superponer en el mapa para comparar')}">
                        <span class="dir-compare-pill" aria-hidden="true">${compareLabel}</span>
                    </button>
                </div>
                ${expandedHtml}
            </article>
        `;
    }).join('');

    const moreBtnHtml = remainingCount > 0
        ? `<button type="button" id="directions-show-more" class="dir-show-more-btn">Ver más resultados (+${remainingCount})</button>`
        : '';

    container.innerHTML = headerHtml + cardsHtml + moreBtnHtml;

    if (typeof remeasureSheet === 'function' && isMobileSheetViewport()) {
        remeasureSheet();
    }

    if (typeof container.querySelectorAll === 'function') {
        container.querySelectorAll('.dir-accordion-head').forEach(head => {
            const card = head.closest?.('.directions-card');
            const idx = Number(card?.dataset?.routeIndex);
            head.addEventListener('click', (e) => {
                if (e?.target?.closest?.('[data-action-stop="true"]')) return;
                if (Number.isInteger(idx)) selectDirectionsRoute(idx);
            });
            head.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (Number.isInteger(idx)) selectDirectionsRoute(idx);
                }
            });
        });

        container.querySelectorAll('[data-compare-index]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const idx = Number(btn.dataset.compareIndex);
                if (Number.isInteger(idx)) toggleDirectionsCompareRoute(idx);
            });
        });

        container.querySelectorAll('[data-toggle-section]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const section = btn.dataset.toggleSection;
                const idx = Number(btn.dataset.routeIdx);
                const block = btn.closest('.dir-collapsible-block');
                const panel = block?.querySelector(`[data-section-panel="${section}"]`);
                if (!block || !panel) return;
                if (!(directionsState.expandedCardSections instanceof Set)) {
                    directionsState.expandedCardSections = new Set();
                }
                const key = `${idx}:${section}`;
                const willOpen = panel.hidden;
                panel.hidden = !willOpen;
                block.classList.toggle('is-open', willOpen);
                btn.setAttribute('aria-expanded', String(willOpen));
                const cta = btn.querySelector('.dir-detail-toggle-cta');
                if (cta) cta.textContent = willOpen ? 'Ocultar ▴' : 'Ver ▾';
                if (willOpen) directionsState.expandedCardSections.add(key);
                else directionsState.expandedCardSections.delete(key);
            });
        });

        container.querySelectorAll('.dir-timeline-step.is-clickable').forEach(stepEl => {
            stepEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    const rIdx = Number(stepEl.dataset.routeIdx);
                    const sIdx = Number(stepEl.dataset.actionArg);
                    if (typeof focusDirectionsStepOnMap === 'function') {
                        focusDirectionsStepOnMap(rIdx, sIdx);
                    }
                }
            });
        });
    }

    if (typeof container.querySelector === 'function') {
        container.querySelector('#directions-show-more')?.addEventListener?.('click', () => {
            showMoreDirectionsRoutes();
        });
    }
}

function renderSelectedRouteDetail(route, index) {
    const container = document.getElementById('directions-results');
    if (!container || !route) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : str => String(str || '');
    const fmtDur = typeof formatDurationText === 'function' ? formatDurationText : m => `${m} min`;
    const tagBadge = route.tag ? `<span class="card-tag ${route.tagClass || ''}">${safeHtml(route.tag)}</span>` : '';
    const nowMs = Date.now();
    const timing = computeRouteDepartureTiming(route, nowMs);
    if (typeof syncRouteDurationWithTiming === 'function') {
        syncRouteDurationWithTiming(route, timing, nowMs);
    }
    route._timing = timing;
    const timingHtml = buildRouteTimingHtml(timing, { routeIndex: index });
    const walkSummary = formatWalkSummaryBlocks(route);

    const pillsHtml = (route.summaryPills || []).map((pill, pIdx) => `
        ${pIdx > 0 ? '<span class="leg-arrow" aria-hidden="true">➔</span>' : ''}
        <span class="leg-pill" style="background-color: ${safeHtml(pill.color)}15; color: ${safeHtml(pill.color)}; border: 1px solid ${safeHtml(pill.color)}40;">
            <span aria-hidden="true">${safeHtml(pill.icon)}</span>
            <span>${safeHtml(pill.text)}</span>
        </span>
    `).join('');

    const validBranchesHtml = buildBusCartelDetailHtml(route, safeHtml);

    const stepsHtml = (route.steps || []).map(step => `
        <li class="dir-timeline-step">
            <span class="dir-timeline-icon" aria-hidden="true">${safeHtml(step.icon)}</span>
            <span class="dir-timeline-text">${safeHtml(step.text)}</span>
        </li>
    `).join('');

    container.innerHTML = `
        <div class="dir-route-detail">
            <div class="dir-route-toolbar">
                <button type="button" id="directions-back-options" data-action="directions-back-options" class="dir-route-back-btn">
                    <span aria-hidden="true">←</span>
                    <span>${directionsState.routes.length > 1 ? `Ver las ${directionsState.routes.length} opciones` : 'Volver a opciones'}</span>
                </button>
                <button type="button" data-action="directions-focus-full" class="dir-route-map-btn">
                    <span>Ver viaje completo</span>
                </button>
            </div>

            <div class="dir-route-hero">
                <div class="dir-option-badge-row">
                    <span class="dir-option-index">Opción ${index + 1} elegida</span>
                    ${tagBadge}
                </div>
                <div class="card-header-row">
                    <div class="card-duration-wrap">
                        <span class="card-duration">⏱️ ${safeHtml(fmtDur(route.durationMin))}</span>
                        <span class="card-distance">(${formatDistanceText(route.distanceMeters)})</span>
                    </div>
                    <span class="dir-walk-pill">🚶 ${safeHtml(walkSummary)}</span>
                </div>
                <div class="card-legs-flow">
                    ${pillsHtml}
                </div>
                ${validBranchesHtml}
                <div class="card-timing-slot" data-timing-slot="${index}">
                    ${timingHtml}
                </div>
            </div>

            <ol class="dir-timeline" aria-label="Paso a paso del recorrido">
                ${stepsHtml}
            </ol>

            <button type="button" data-action="directions-reset" class="dir-new-trip-btn">
                <span>Planificar otro viaje</span>
            </button>
        </div>
    `;
}

Object.assign(globalThis, { renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, buildBusCartelSummaryLine, getBranchDisplayMinutes, buildBusBranchSelectorHtml, selectDirectionsBusBranch, buildBusCartelCompactHtml, buildBusCartelDetailHtml, buildCardBoardStopHtml, renderDirectionsResults, renderSelectedRouteDetail });
export { renderDirectionsInitialPrompt, renderDirectionsLoading, formatWalkSummaryBlocks, buildBusCartelSummaryLine, getBranchDisplayMinutes, buildBusBranchSelectorHtml, selectDirectionsBusBranch, buildBusCartelCompactHtml, buildBusCartelDetailHtml, buildCardBoardStopHtml, renderDirectionsResults, renderSelectedRouteDetail };
