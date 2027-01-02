// Dibujo en Leaflet de rutas, pines arrastrables A/B, línea de aproximación y enfoque al colectivo.
function createDraggableDirectionsPin(lat, lon, role, label, { alwaysDraggable = false } = {}) {
    const isOrigin = role === 'origin';
    const letter = isOrigin ? 'A' : 'B';
    const cls = isOrigin ? 'is-origin' : 'is-dest';
    const pinCls = isOrigin ? 'directions-pin-origin' : 'directions-pin-dest';
    const canDrag = alwaysDraggable
        || directionsState.step === 'origin'
        || directionsState.step === 'destination'
        || directionsState.step === 'options'
        || directionsState.step === 'route';
    const marker = L.marker([lat, lon], {
        draggable: canDrag,
        zIndexOffset: isOrigin ? 540 : 510,
        icon: L.divIcon({
            className: pinCls,
            html: `<div class="dir-map-pin ${cls}"><span class="dir-map-pin-pulse"></span><span>${letter}</span></div>`,
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        })
    });
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    marker.bindTooltip(`<b>${isOrigin ? 'Salida' : 'Destino'}:</b> ${safeHtml(label || (isOrigin ? 'Punto A' : 'Punto B'))} <span style="opacity:0.75;font-weight:500">(arrastrá para mover)</span>`, {
        direction: 'top',
        offset: [0, -16]
    });

    if (canDrag && typeof marker.on === 'function') {
        marker.on('dragstart', () => {
            if (isOrigin) cancelOriginGpsLocate();
        });
        marker.on('dragend', () => {
            const pos = marker.getLatLng?.();
            if (!pos) return;
            applyMapPickedPoint(role, pos.lat, pos.lng, { fromDrag: true });
            if (directionsState.origin && directionsState.destination && typeof calculateDirectionsRoutes === 'function') {
                calculateDirectionsRoutes();
            }
        });
    }

    return marker;
}

function drawDirectionsPreviewMarkers({ fitBounds = false } = {}) {
    // En pasos 1, 2 y 3 no filtramos ni volcamos colectivos/subte/tren sobre el mapa.
    globalThis._directionsActiveTransit = null;
    if (typeof scheduleRenderMarkers === 'function') {
        scheduleRenderMarkers(50, { force: true });
    }

    const layer = getDirectionsLayer();
    if (!layer) return;
    layer.clearLayers();

    const points = [];
    const { origin, destination } = directionsState;

    if (origin && typeof L?.marker === 'function') {
        points.push([origin.lat, origin.lon]);
        if (Number.isFinite(origin.accuracy) && origin.accuracy > 180 && origin.accuracy <= 5000 && typeof L?.circle === 'function') {
            L.circle([origin.lat, origin.lon], {
                radius: origin.accuracy,
                interactive: false,
                color: '#6366f1',
                weight: 1.5,
                dashArray: '6, 6',
                opacity: 0.65,
                fillColor: '#6366f1',
                fillOpacity: 0.1
            }).addTo(layer);
        }
        createDraggableDirectionsPin(origin.lat, origin.lon, 'origin', origin.label).addTo(layer);
    }

    if (destination && typeof L?.marker === 'function') {
        points.push([destination.lat, destination.lon]);
        createDraggableDirectionsPin(destination.lat, destination.lon, 'destination', destination.label).addTo(layer);
    }

    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (fitBounds && mapInstance && points.length >= 2 && typeof L?.latLngBounds === 'function') {
        try {
            mapInstance.fitBounds(L.latLngBounds(points), getMapFitPadding());
        } catch {}
    }
}


function drawDirectionsApproxArea(lat, lon, accuracy) {
    const layer = getDirectionsLayer();
    if (!layer || !Number.isFinite(lat) || !Number.isFinite(lon) || typeof L?.circle !== 'function') return;
    const radius = Math.min(5000, Math.max(250, Number(accuracy) || 1000));
    layer.clearLayers();
    L.circle([lat, lon], {
        radius,
        interactive: false,
        color: '#f59e0b',
        weight: 1.5,
        dashArray: '6, 6',
        opacity: 0.75,
        fillColor: '#f59e0b',
        fillOpacity: 0.08
    }).addTo(layer);
}

function applyMapPickedPoint(field, lat, lon, { fromDrag = false } = {}) {
    if (typeof clearDirectionsAutoAdvance === 'function') clearDirectionsAutoAdvance();
    const defaultLabel = field === 'origin'
        ? `Salida marcada (${lat.toFixed(4)}, ${lon.toFixed(4)})`
        : `Destino marcado (${lat.toFixed(4)}, ${lon.toFixed(4)})`;

    if (field === 'origin') {
        cancelOriginGpsLocate();
        directionsState.originManualEdited = true;
        directionsState.origin = { lat, lon, label: defaultLabel, isUserLocation: false };
        setFieldStatus('origin', fromDrag ? 'Punto ajustado' : 'Punto elegido', 'success');
        // Guardar como ubicación conocida para conveniencia
        try {
            if (globalThis.cache) {
                globalThis.cache.userLocation = { lat, lon, timestamp: Date.now() };
            }
            if (typeof persistUserLocation === 'function') {
                persistUserLocation({ lat, lon, timestamp: Date.now() });
            }
        } catch {}
    } else {
        directionsState.destination = { lat, lon, label: defaultLabel };
        setFieldStatus('destination', fromDrag ? 'Punto ajustado' : 'Punto elegido', 'success');
    }

    renderDirectionsInputs();
    drawDirectionsPreviewMarkers();
    syncDirectionsStepperUI();
    reverseGeocodePoint(lat, lon, field);
}

function attachInteractiveMapPick(field) {
    stopDirectionsMapPick();
    if (!directionsState.isOpen) return;
    if (field !== 'origin' && field !== 'destination') return;

    directionsState.mapPickField = field;
    document.body?.classList?.add('is-picking-directions');
    updateDirectionsMapBanner();

    const mapInstance = typeof map !== 'undefined' ? map : null;
    if (!mapInstance || typeof mapInstance.on !== 'function') return;

    directionsState.mapPickHandler = (e) => {
        if (!directionsState.isOpen) return;
        if (directionsState.mapPickField !== field) return;
        if (!e?.latlng) return;
        applyMapPickedPoint(field, e.latlng.lat, e.latlng.lng);
        directionsState.mapPickExplicit = false;
        if (directionsState.origin && directionsState.destination && typeof calculateDirectionsRoutes === 'function') {
            stopDirectionsMapPick();
            calculateDirectionsRoutes();
        } else if (!directionsState.origin) {
            directionsState.step = 'origin';
            attachInteractiveMapPick('origin');
            if (typeof syncDirectionsStepperUI === 'function') syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
        } else if (!directionsState.destination) {
            directionsState.step = 'destination';
            attachInteractiveMapPick('destination');
            if (typeof syncDirectionsStepperUI === 'function') syncDirectionsStepperUI();
            if (typeof renderDirectionsInitialPrompt === 'function') renderDirectionsInitialPrompt();
        } else {
            stopDirectionsMapPick();
        }
    };

    mapInstance.on('click', directionsState.mapPickHandler);
}


// ─── Selección de punto en el mapa ───────────────────────────────────────────

function startDirectionsMapPick(field = 'destination') {
    if (typeof clearDirectionsAutoAdvance === 'function') clearDirectionsAutoAdvance();
    directionsState.mapPickExplicit = true;
    if (directionsState.step !== field && (field === 'origin' || (field === 'destination' && directionsState.origin))) {
        directionsState.step = field;
    }
    attachInteractiveMapPick(field);
    syncDirectionsStepperUI();

    // En mobile, contraer la hoja para dejar ver el mapa al elegir el punto.
    if (isMobileSheetViewport() && typeof setSheetState === 'function') {
        setSheetState('peek', { silent: true });
        updateDirectionsMapBanner();
    }
}

function stopDirectionsMapPick() {
    if (directionsState.mapPickHandler && typeof map !== 'undefined' && map && typeof map.off === 'function') {
        map.off('click', directionsState.mapPickHandler);
    }
    directionsState.mapPickHandler = null;
    directionsState.mapPickField = null;
    document.body?.classList?.remove('is-picking-directions');
}


// ─── Dibujo en el mapa con Leaflet ──────────────────────────────────────────

// Extrae los identificadores de líneas de la ruta activa para filtrar el mapa en tiempo real.
// Incluye dirección, ramal, contexto geométrico de cada tramo y las unidades próximas verificadas.

const COMPARE_ROUTE_PALETTE = ['#2563eb', '#dc2626', '#059669', '#9333ea', '#ea580c'];

function buildRouteMapChipText(route) {
    if (!route) return '';
    const dur = Number.isFinite(Number(route.durationMin)) ? `${Math.round(Number(route.durationMin))}'` : '';
    const transitPills = (route.summaryPills || [])
        .filter(p => p && p.icon !== '🚶')
        .map(p => String(p.text || '').replace(/^Línea\s*/i, '').trim())
        .filter(Boolean);
    const shortLine = transitPills.length > 0
        ? transitPills.slice(0, 2).join('→')
        : (route.type === 'walk' ? 'A pie' : (route.type === 'bike' ? 'Bici' : ''));
    return [dur, shortLine].filter(Boolean).join(' · ');
}

function getRouteLabelAnchor(route, offsetRank = 0) {
    const transitLegs = (route?.legs || []).filter(l => l && l.mode !== 'walk' && Array.isArray(l.coords) && l.coords.length >= 2);
    const primaryLeg = transitLegs[0] || (route?.legs || []).find(l => Array.isArray(l?.coords) && l.coords.length >= 2);
    if (!primaryLeg) return null;
    const coords = primaryLeg.coords;
    // Distribuir las etiquetas a lo largo del recorrido (35%, 52%, 68%) para evitar que se tapen entre sí
    const fractions = [0.5, 0.34, 0.66, 0.24, 0.76];
    const frac = fractions[offsetRank % fractions.length];
    const idx = Math.min(coords.length - 1, Math.max(0, Math.floor((coords.length - 1) * frac)));
    return coords[idx] || getPolylineMidpoint(coords);
}

function drawAlternativeDirectionsRoutes(layer, activeRoute, safeHtml, allLatLngs) {
    const allRoutes = Array.isArray(directionsState.routes) ? directionsState.routes : [];
    if (allRoutes.length <= 1 || typeof L?.polyline !== 'function') return;

    const activeIdx = directionsState.selectedRouteIndex;
    const comparedSet = directionsState.comparedRouteIndices instanceof Set ? directionsState.comparedRouteIndices : new Set();
    const filteredEntries = typeof getFilteredDirectionsEntries === 'function'
        ? getFilteredDirectionsEntries()
        : allRoutes.map((r, i) => ({ route: r, index: i }));

    // Dibujar SOLO los recorridos fijados explícitamente por el usuario (sin líneas grises fantasma que no se puedan sacar)
    const pinnedList = [];
    for (const idx of comparedSet) {
        if (idx === activeIdx) continue;
        const r = allRoutes[idx];
        if (r && r !== activeRoute) pinnedList.push({ route: r, index: idx });
    }
    if (pinnedList.length === 0) return;

    const drawAlt = ({ route: altRoute, index: altIdx }, pinnedOrdinal) => {
        const pinColor = COMPARE_ROUTE_PALETTE[pinnedOrdinal % COMPARE_ROUTE_PALETTE.length];
        for (const leg of (altRoute.legs || [])) {
            const coords = leg?.coords;
            if (!Array.isArray(coords) || coords.length < 2) continue;
            coords.forEach(pt => allLatLngs.push(pt));
            const isWalk = leg.mode === 'walk';
            if (!isWalk) {
                L.polyline(coords, {
                    color: '#ffffff',
                    weight: 8,
                    opacity: 0.72,
                    interactive: false,
                    className: 'dir-alt-route-halo'
                }).addTo(layer);
            }
            const poly = L.polyline(coords, {
                color: isWalk ? '#94a3b8' : pinColor,
                weight: isWalk ? 3 : 5,
                dashArray: isWalk ? '5, 7' : undefined,
                opacity: isWalk ? 0.65 : 0.9,
                interactive: true,
                className: 'dir-alt-route-line is-compared'
            }).addTo(layer);
            if (typeof poly.on === 'function') {
                poly.on('click', () => {
                    if (typeof selectDirectionsRoute === 'function') selectDirectionsRoute(altIdx, { fitBounds: false });
                });
            }
        }
        const anchor = getRouteLabelAnchor(altRoute, pinnedOrdinal + 1);
        const chipText = buildRouteMapChipText(altRoute);
        if (anchor && chipText && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
            const labelMarker = L.marker(anchor, {
                zIndexOffset: 465,
                icon: L.divIcon({
                    className: 'dir-alt-pill-wrap',
                    html: `<button type="button" class="dir-alt-route-pill is-compared" style="--alt-color:${safeHtml(pinColor)}">${safeHtml(chipText)}</button>`,
                    iconSize: [0, 0],
                    iconAnchor: [0, 0]
                })
            }).addTo(layer);
            if (typeof labelMarker.on === 'function') {
                labelMarker.on('click', () => {
                    if (typeof selectDirectionsRoute === 'function') selectDirectionsRoute(altIdx, { fitBounds: false });
                });
            }
        }
    };

    pinnedList.forEach((entry, i) => drawAlt(entry, i));
}

function drawDirectionsRoute(route, { fitBounds = true } = {}) {
    const layer = getDirectionsLayer();
    if (!layer) return;
    directionsState.liveOverlayLayer = null;
    layer.clearLayers();

    if (!route || !Array.isArray(route.legs)) {
        // Sin ruta activa: restaurar renderizado completo del mapa
        globalThis._directionsActiveTransit = null;
        if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });
        return;
    }

    // Calcular tiempos en vivo antes de filtrar marcadores para conocer las 2 próximas unidades verificadas
    const precomputedTiming = computeRouteDepartureTiming(route, Date.now());
    // Guardar los identificadores de la ruta activa para que renderMarkers pueda filtrar
    globalThis._directionsActiveTransit = getActiveRouteTransitIds(route, directionsState.routes, precomputedTiming);
    if (typeof scheduleRenderMarkers === 'function') scheduleRenderMarkers(50, { force: true });

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fmtDist = typeof formatDistanceText === 'function'
        ? formatDistanceText
        : m => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
    const allLatLngs = [];

    // 0. Dibujar alternativas atenuadas + recorridos fijados para comparar (debajo de la ruta activa)
    drawAlternativeDirectionsRoutes(layer, route, safeHtml, allLatLngs);

    // 1. Dibujar piernas de ruta
    route.legs.forEach(leg => {
        const coords = leg.coords || [];
        if (coords.length < 2) return;

        coords.forEach(pt => allLatLngs.push(pt));

        if (leg.mode === 'walk') {
            L.polyline(coords, {
                color: '#64748b',
                weight: 4,
                dashArray: '6, 8',
                lineJoin: 'round',
                lineCap: 'round',
                opacity: 0.9
            }).addTo(layer);
        } else {
            // Transit leg (subte, train, bus, bike)
            const color = leg.color || '#4f46e5';

            // Colectivo (tramos de transbordo secundarios): anticipo suave del recorrido previo;
            // para el primer colectivo el tramo restante en línea punteada se dibuja en renderDirectionsLiveOverlay.
            if (leg.mode === 'bus' && leg !== route.legs.find(l => l && l.mode === 'bus')
                && Array.isArray(leg.approachCoords) && leg.approachCoords.length >= 2) {
                L.polyline(leg.approachCoords, {
                    color,
                    weight: 3.5,
                    dashArray: '4, 8',
                    lineCap: 'round',
                    opacity: 0.3,
                    interactive: false,
                    className: 'dir-bus-approach-preview'
                }).addTo(layer);
            }

            // Ecobici: resaltar el camino sobre la bicisenda con halo de contraste + etiqueta
            if (leg.mode === 'bike') {
                L.polyline(coords, {
                    color: '#ffffff',
                    weight: 10,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.9,
                    interactive: false
                }).addTo(layer);
                L.polyline(coords, {
                    color: '#10b981',
                    weight: 6,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.98
                }).addTo(layer);
                const mid = getPolylineMidpoint(coords);
                if (mid && typeof L?.marker === 'function' && typeof L?.divIcon === 'function') {
                    const distLabel = Number.isFinite(leg.distanceMeters) ? ` · ${fmtDist(leg.distanceMeters)}` : '';
                    L.marker(mid, {
                        interactive: false,
                        zIndexOffset: 480,
                        icon: L.divIcon({
                            className: 'dir-live-pill-wrap',
                            html: `<div class="dir-live-pill dir-live-pill-bike"><span>🚲 ${leg.usesBikeLane === false ? 'En bici' : 'Bicisenda'}${safeHtml(distLabel)}</span></div>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, 0]
                        })
                    }).addTo(layer);
                }
            } else {
                L.polyline(coords, {
                    color: '#ffffff',
                    weight: 9.5,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.82,
                    interactive: false,
                    className: 'dir-active-route-halo'
                }).addTo(layer);
                L.polyline(coords, {
                    color,
                    weight: 6,
                    lineCap: 'round',
                    lineJoin: 'round',
                    opacity: 0.96
                }).addTo(layer);
                drawTransitDirectionArrows(layer, coords, color);
            }

            // Paradas de colectivo o estaciones Ecobici
            if (Array.isArray(leg.stops) && leg.mode !== 'subte' && leg.mode !== 'train') {
                const isFirstTransitLeg = leg === route.legs.find(l => l && l.mode !== 'walk');
                const isLastTransitLeg = leg === [...route.legs].reverse().find(l => l && l.mode !== 'walk');
                leg.stops.forEach(st => {
                    const isBoard = st.role === 'board';
                    const isAlight = st.role === 'alight';
                    const isEndpoint = isBoard || isAlight;
                    const isWaypoint = st.role === 'waypoint';
                    const marker = L.circleMarker([st.lat, st.lon], {
                        radius: isBoard ? 8 : (isAlight ? 7.5 : (isWaypoint ? 3.5 : 3)),
                        fillColor: isEndpoint ? '#ffffff' : (isWaypoint ? color : '#ffffff'),
                        color,
                        weight: isEndpoint ? 3.5 : 1.5,
                        fillOpacity: isEndpoint ? 1 : 0.65,
                        opacity: isEndpoint ? 1 : 0.55
                    }).addTo(layer);
                    let label;
                    if (leg.mode === 'bus') {
                        label = isBoard
                            ? `<b>Subís acá:</b> ${safeHtml(st.name)}`
                            : (isAlight ? `<b>Bajás acá:</b> ${safeHtml(st.name)}` : `<b>Parada:</b> ${safeHtml(st.name)}`);
                    } else if (leg.mode === 'bike') {
                        label = isBoard
                            ? `<b>Retirás bici:</b> ${safeHtml(st.name)}`
                            : (isAlight ? `<b>Devolvés bici:</b> ${safeHtml(st.name)}` : `Estación Ecobici ${safeHtml(st.name)}`);
                    } else {
                        label = `<b>Estación ${safeHtml(st.name)}</b>`;
                    }
                    marker.bindTooltip(label, { direction: 'top', offset: [0, -6] });

                    // Etiqueta permanente en el mapa para la esquina de subida y la de bajada
                    // (en colectivo, la parada de subida usa el cartel único unificado de renderDirectionsLiveOverlay)
                    const skipStaticBoardForBus = isBoard && isFirstTransitLeg && leg.mode === 'bus';
                    if (!skipStaticBoardForBus && typeof L?.marker === 'function' && typeof L?.divIcon === 'function'
                        && ((isBoard && isFirstTransitLeg) || (isAlight && isLastTransitLeg))) {
                        const shortName = shortenStopLabelForMap(st.name);
                        const roleTag = isBoard
                            ? (leg.mode === 'bike' ? 'Retirás bici' : 'Subís')
                            : (leg.mode === 'bike' ? 'Devolvés' : 'Bajás');
                        const calloutAnchor = computeStopCalloutAnchor(st.lat, st.lon, isBoard);
                        L.marker([st.lat, st.lon], {
                            interactive: false,
                            zIndexOffset: isBoard ? 520 : 498,
                            icon: L.divIcon({
                                className: 'dir-stop-callout-wrap',
                                html: `<div class="dir-stop-callout ${isBoard ? 'is-board' : 'is-alight'}" style="--stop-color:${safeHtml(color)}"><span class="dir-stop-callout-tag">${safeHtml(roleTag)}</span>${shortName ? `<span class="dir-stop-callout-name">${safeHtml(shortName)}</span>` : ''}</div>`,
                                iconSize: [0, 0],
                                iconAnchor: calloutAnchor
                            })
                        }).addTo(layer);
                    }
                });
            }

            // ── Estaciones de subte/tren con horarios en tiempo real ────────────────
            if ((leg.mode === 'subte' || leg.mode === 'train') && Array.isArray(leg.stops)) {
                const useCompactWaypoints = leg.stops.length > 5 && typeof L?.circleMarker === 'function';
                leg.stops.forEach(st => {
                    const lineId = leg.mode === 'subte'
                        ? (leg.lineName || '').replace(/Línea\s*/i, '').trim()
                        : null;
                    const isEndpoint = st.role === 'board' || st.role === 'alight';
                    if (useCompactWaypoints && !isEndpoint) {
                        const dotMarker = L.circleMarker([st.lat, st.lon], {
                            radius: 4.5,
                            fillColor: '#ffffff',
                            color,
                            weight: 2.5,
                            fillOpacity: 1,
                            opacity: 0.95
                        }).addTo(layer);
                        dotMarker.bindTooltip(
                            () => buildStationScheduleHtml(leg.mode, st.name, st.id, lineId),
                            { className: 'tooltip-dark directions-station-tooltip', direction: 'top', offset: [0, -8], sticky: false }
                        );
                        return;
                    }
                    const baseIconSpec = typeof getMarkerIconSpec === 'function'
                        ? getMarkerIconSpec(leg.mode, st.name, color, st)
                        : null;
                    const stationIcon = baseIconSpec && typeof buildMarkerIcon === 'function'
                        ? buildMarkerIcon(leg.mode, st.name, color, { ...baseIconSpec, dot: false })
                        : L.divIcon({
                            className: '',
                            html: `<div class="marker-container"><div class="vehicle-label">${safeHtml(st.name)}</div></div>`,
                            iconSize: [36, 24],
                            iconAnchor: [18, 12]
                        });
                    const stationMarker = L.marker([st.lat, st.lon], {
                        icon: stationIcon,
                        zIndexOffset: isEndpoint ? 140 : 100
                    }).addTo(layer);
                    stationMarker.bindTooltip(
                        () => buildStationScheduleHtml(leg.mode, st.name, st.id, lineId),
                        { className: 'tooltip-dark directions-station-tooltip', direction: 'top', offset: [0, -12], sticky: false }
                    );
                });
            }
        }
    });

    // 2. Marcador Origen ("A") siempre arrastrable para ajustar esquina en vivo
    const origin = directionsState.origin;
    if (origin) {
        allLatLngs.push([origin.lat, origin.lon]);
        createDraggableDirectionsPin(origin.lat, origin.lon, 'origin', origin.label, { alwaysDraggable: true }).addTo(layer);
    }

    // 3. Marcador Destino ("B") siempre arrastrable
    const dest = directionsState.destination;
    if (dest) {
        allLatLngs.push([dest.lat, dest.lon]);
        createDraggableDirectionsPin(dest.lat, dest.lon, 'destination', dest.label, { alwaysDraggable: true }).addTo(layer);
    }

    // 3b. Capa en vivo (persona -> parada + 2 próximos colectivos -> parada / ETA en estación de subte o tren)
    const routeTiming = renderDirectionsLiveOverlay(route, precomputedTiming);
    syncDirectionsCameraBar();
    bindDirectionsCameraUserGuard();

    // 4. Cámara inteligente: por defecto acerca a dónde estás + la esquina donde subís (+ próximo bondi si ya viene cerca),
    // en vez de alejar el mapa a toda la ciudad.
    if (fitBounds && allLatLngs.length > 0) {
        applyDirectionsCameraFocus(route, {
            mode: directionsState.cameraMode || 'boarding',
            routeTiming,
            allLatLngs
        });
        // La hoja inferior (mobile) termina de acomodarse después: re-encuadrar con el padding final si el usuario no movió el mapa.
        for (const delay of (typeof setTimeout === 'function' ? [350, 1100] : [])) {
            setTimeout(() => {
                if (!directionsState.isOpen || directionsState.userMovedCamera) return;
                if (directionsState.routes?.[directionsState.selectedRouteIndex] !== route) return;
                applyDirectionsCameraFocus(route, { mode: directionsState.cameraMode || 'boarding' });
            }, delay);
        }
    }
}

function shortenStopLabelForMap(rawName) {
    let text = String(rawName || '').trim();
    if (!text) return '';
    if (typeof formatBusStopName === 'function') {
        text = formatBusStopName(text);
    }
    text = text.replace(/^(?:Parada|Estación|Est\.)\s+/i, '').replace(/^\d+\s*[-–:]\s*/, '').trim();
    if (text.length > 26) {
        text = `${text.slice(0, 25).trim()}…`;
    }
    return text;
}

function computeStopCalloutAnchor(stopLat, stopLon, isBoard) {
    const mapInstance = typeof map !== 'undefined' ? map : null;
    const refPoint = isBoard ? directionsState.origin : directionsState.destination;
    if (mapInstance && refPoint && typeof mapInstance.latLngToContainerPoint === 'function') {
        try {
            const ptRef = mapInstance.latLngToContainerPoint([refPoint.lat, refPoint.lon]);
            const ptStop = mapInstance.latLngToContainerPoint([stopLat, stopLon]);
            const dy = ptStop.y - ptRef.y;
            // Si la parada está más abajo que A en pantalla, mostrar la etiqueta debajo de la parada; si está más arriba, encima.
            return [0, dy >= 0 ? -18 : 24];
        } catch {}
    }
    return [0, isBoard ? -18 : 24];
}

function drawTransitDirectionArrows(layer, coords, color) {
    if (!Array.isArray(coords) || coords.length < 2 || typeof L?.marker !== 'function' || typeof L?.divIcon !== 'function') {
        return;
    }
    const calcBearing = typeof computeBearingDeg === 'function' ? computeBearingDeg : globalThis.computeBearingDeg;
    if (typeof calcBearing !== 'function') return;

    const segLengths = [];
    let totalMeters = 0;
    for (let i = 1; i < coords.length; i += 1) {
        const d = haversineMeters(Number(coords[i - 1][0]), Number(coords[i - 1][1]), Number(coords[i][0]), Number(coords[i][1]));
        segLengths.push(d);
        totalMeters += d;
    }
    if (totalMeters < 450) return;

    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : s => String(s || '');
    const fractions = totalMeters >= 2400 ? [0.22, 0.5, 0.78] : [0.32, 0.68];
    for (const frac of fractions) {
        let target = totalMeters * frac;
        for (let i = 0; i < segLengths.length; i += 1) {
            const segLen = segLengths[i];
            if (target <= segLen && segLen > 5) {
                const t = target / segLen;
                const p0 = coords[i];
                const p1 = coords[i + 1];
                const lat = Number(p0[0]) + (Number(p1[0]) - Number(p0[0])) * t;
                const lon = Number(p0[1]) + (Number(p1[1]) - Number(p0[1])) * t;
                const bearing = calcBearing(Number(p0[0]), Number(p0[1]), Number(p1[0]), Number(p1[1]));
                if (Number.isFinite(bearing)) {
                    L.marker([lat, lon], {
                        interactive: false,
                        zIndexOffset: 440,
                        icon: L.divIcon({
                            className: 'dir-route-arrow-wrap',
                            html: `<span class="dir-route-arrow" style="--arrow-color:${safeHtml(color)};transform:translate(-50%,-50%) rotate(${Math.round(bearing)}deg)">▲</span>`,
                            iconSize: [0, 0],
                            iconAnchor: [0, 0]
                        })
                    }).addTo(layer);
                }
                break;
            }
            target -= segLen;
        }
    }
}

Object.assign(globalThis, { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, buildRouteMapChipText, getRouteLabelAnchor, drawAlternativeDirectionsRoutes, drawDirectionsRoute, shortenStopLabelForMap, computeStopCalloutAnchor, drawTransitDirectionArrows });
export { createDraggableDirectionsPin, drawDirectionsPreviewMarkers, drawDirectionsApproxArea, applyMapPickedPoint, attachInteractiveMapPick, startDirectionsMapPick, stopDirectionsMapPick, buildRouteMapChipText, getRouteLabelAnchor, drawAlternativeDirectionsRoutes, drawDirectionsRoute, shortenStopLabelForMap, computeStopCalloutAnchor, drawTransitDirectionArrows };
