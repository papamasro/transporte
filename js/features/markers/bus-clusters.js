// Agrupado (clustering) en grilla de píxeles para colectivos en el mapa principal.
function getBusClusterConfig() {
    const cfg = globalThis.APP_CONFIG?.BUS_CLUSTER || {};
    const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    return {
        enabled: cfg.enabled !== false,
        chipsFromZoom: num(cfg.chipsFromZoom, 15),
        cellSizePx: Math.max(16, num(cfg.cellSizePx, 64)),
        minClusterSize: Math.max(2, num(cfg.minClusterSize, 2)),
        filterCellSizePx: Math.max(16, num(cfg.filterCellSizePx, 44)),
        filterMinClusterSize: Math.max(2, num(cfg.filterMinClusterSize, 8)),
        chipAreaPx: Math.max(0, num(cfg.chipAreaPx, 2000)),
        denseMaxZoom: num(cfg.denseMaxZoom, 17)
    };
}

// Tope de chips para el tamaño del mapa: por encima, aunque el zoom alcance se sigue agrupando.
// count incluye el margen de renderMarkers (bounds.pad(0.1)): el área se agranda igual.
function isBusChipDensityTooHigh(cfg, count, zoom) {
    if (!cfg.chipAreaPx || zoom >= cfg.denseMaxZoom) return false;
    const size = map.getSize();
    return count > Math.floor((size.x * 1.2 * size.y * 1.2) / cfg.chipAreaPx);
}

// null = todos los colectivos como chip (zoom suficiente o agrupado apagado).
function getBusClusterGrid(filter, zoom, count) {
    const cfg = getBusClusterConfig();
    if (!cfg.enabled) return null;
    if (zoom >= cfg.chipsFromZoom && !isBusChipDensityTooHigh(cfg, count, zoom)) return null;
    const maxZoom = Math.max(cfg.chipsFromZoom, Math.min(cfg.denseMaxZoom, Math.floor(zoom) + 2));
    return filter
        ? { cellSizePx: cfg.filterCellSizePx, minSize: cfg.filterMinClusterSize, maxZoom }
        : { cellSizePx: cfg.cellSizePx, minSize: cfg.minClusterSize, maxZoom };
}

function getBusClusterLayer() {
    if (!layers.busClusters && map) layers.busClusters = L.layerGroup().addTo(map);
    return layers.busClusters;
}

function getBusClusterSize(count) {
    if (count < 10) return 30;
    if (count < 50) return 36;
    if (count < 200) return 42;
    return 50;
}

function formatBusClusterCount(count) {
    if (count < 1000) return String(count);
    return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace('.', ',')}k`;
}

function buildBusClusterIcon(count) {
    const size = getBusClusterSize(count);
    return L.divIcon({
        className: 'bus-cluster-icon',
        html: `<div class="bus-cluster" style="width:${size}px;height:${size}px">${formatBusClusterCount(count)}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
    });
}

// El icono se recrea al cambiar el total: role/aria-label van en cada elemento nuevo.
function applyBusClusterA11y(marker) {
    const element = marker.getElement();
    if (!element) return;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', `${marker._clusterCount} colectivos. Acercar el mapa`);
}

function zoomToBusCluster(marker) {
    const bounds = marker._clusterBounds;
    if (!map || !bounds?.isValid()) return;
    const insets = typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets() : { top: 0, bottom: 0 };
    const maxZoom = Math.max(marker._clusterMaxZoom || 15, Math.floor(map.getZoom()) + 1);
    map.fitBounds(bounds, {
        paddingTopLeft: [48, 48 + (insets.top || 0)],
        paddingBottomRight: [48, 48 + (insets.bottom || 0)],
        maxZoom,
        animate: !prefersReducedMotion()
    });
}

function upsertBusClusterMarker(key, members, maxZoom) {
    const store = markerStores.busClusters;
    let latSum = 0;
    let lonSum = 0;
    const latLngs = members.map(item => {
        latSum += item.lat;
        lonSum += item.lon;
        return [item.lat, item.lon];
    });
    const lat = latSum / members.length;
    const lon = lonSum / members.length;
    const count = members.length;

    let marker = store.get(key);
    if (marker) {
        const current = marker.getLatLng();
        if (current.lat !== lat || current.lng !== lon) marker.setLatLng([lat, lon]);
        if (marker._clusterCount !== count) {
            marker._clusterCount = count;
            marker.setIcon(buildBusClusterIcon(count));
            applyBusClusterA11y(marker);
        }
    } else {
        marker = L.marker([lat, lon], { icon: buildBusClusterIcon(count), title: `${count} colectivos`, riseOnHover: true });
        marker._clusterCount = count;
        marker.on('add', () => applyBusClusterA11y(marker));
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            zoomToBusCluster(marker);
        });
        store.set(key, marker);
    }
    marker._clusterBounds = L.latLngBounds(latLngs);
    marker._clusterMaxZoom = maxZoom;
    const layer = getBusClusterLayer();
    if (layer && !layer.hasLayer(marker)) layer.addLayer(marker);
}

// Grilla en píxeles del mundo (map.project): las celdas no cambian al desplazar el mapa, solo con el
// zoom, así que en cada refresh se reutilizan las mismas burbujas (sin parpadeo). El colectivo con
// popup/tooltip abierto o seleccionado nunca se agrupa. Devuelve los que van como chip individual.
function clusterBusItems(items, grid, seenClusterKeys) {
    const store = markerStores.bus;
    const zoom = map.getZoom();
    const zoomKey = Math.round(zoom * 100);
    const pinnedKeys = new Set([globalThis.markerState?.openBusPopupKey, globalThis.markerState?.selectedBusVehicleKey].filter(Boolean));
    const cells = new Map();
    const individual = [];

    for (const item of items) {
        const existing = store.get(item.key);
        if (pinnedKeys.has(item.key) || (existing && layers.bus.hasLayer(existing) && isLayerOverlayOpen(existing))) {
            individual.push(item);
            continue;
        }
        const point = map.project([item.lat, item.lon], zoom);
        const cellKey = `${zoomKey}:${Math.floor(point.x / grid.cellSizePx)}:${Math.floor(point.y / grid.cellSizePx)}`;
        const cell = cells.get(cellKey);
        if (cell) cell.push(item);
        else cells.set(cellKey, [item]);
    }

    cells.forEach((members, cellKey) => {
        if (members.length < grid.minSize) {
            individual.push(...members);
            return;
        }
        seenClusterKeys.add(cellKey);
        upsertBusClusterMarker(cellKey, members, grid.maxZoom);
        members.forEach(item => {
            const marker = store.get(item.key);
            if (!marker || !layers.bus.hasLayer(marker)) return;
            layers.bus.removeLayer(marker);
            busAnimForget(marker);
        });
    });

    return individual;
}

Object.assign(globalThis, { getBusClusterConfig, isBusChipDensityTooHigh, getBusClusterGrid, getBusClusterLayer, getBusClusterSize, formatBusClusterCount, buildBusClusterIcon, applyBusClusterA11y, zoomToBusCluster, upsertBusClusterMarker, clusterBusItems });
export { getBusClusterConfig, isBusChipDensityTooHigh, getBusClusterGrid, getBusClusterLayer, getBusClusterSize, formatBusClusterCount, buildBusClusterIcon, applyBusClusterA11y, zoomToBusCluster, upsertBusClusterMarker, clusterBusItems };
