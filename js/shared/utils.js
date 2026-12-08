function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

// Solo colores que no pueden romper un atributo style: hex o hsl()/rgb() numéricos.
const SAFE_CSS_COLOR_PATTERN = /^(#[0-9a-f]{3,8}|(?:hsl|rgb)a?\(\s*[\d.]+%?(?:\s*,\s*[\d.]+%?){2,3}\s*\))$/i;

function safeCssColor(value, fallback = '#64748b') {
    const raw = (value ?? '').toString().trim();
    if (!raw) return fallback;
    return SAFE_CSS_COLOR_PATTERN.test(raw) ? raw : fallback;
}

function formatLineName(name) {
    if (!name) return "??";
    return name.toString().replace(/^0+/, '') || name;
}

function getVehicleShortName(vehicle) {
    const candidates = [
        vehicle?.route_short_name,
        vehicle?.routeShortName,
        vehicle?.short_name,
        vehicle?.shortName,
        vehicle?.vehicle?.trip?.route_short_name,
        vehicle?.vehicle?.trip?.routeShortName,
        vehicle?.trip?.route_short_name,
        vehicle?.trip?.routeShortName
    ];

    for (const candidate of candidates) {
        const value = (candidate || '').toString().trim();
        if (value) return value;
    }

    return '';
}

function getBusDisplayLine(vehicle) {
    const candidates = [
        getVehicleShortName(vehicle),
        vehicle?.route_id,
        vehicle?.trip_headsign
    ];

    for (const candidate of candidates) {
        const str = (candidate || '').toString().trim();
        if (!str) continue;

        // Extraer identificador limpio de la línea (ej: "140", "140H", "60", "152")
        // Ignora descripciones largas posteriores como "140h - Estación Villa Urquiza" o "140hEstacion..."
        const match = str.match(/^(?:linea\s*)?(\d{1,4}\s*[a-zA-Z]?)/i);
        if (match && match[1]) {
            const cleaned = match[1].replaceAll(/\s+/g, '').toUpperCase();
            if (cleaned.length <= 5) return cleaned;
        }

        const innerDigits = str.match(/\b(\d{1,4}[a-zA-Z]?)\b/);
        if (innerDigits && innerDigits[1]) {
            const cleaned = innerDigits[1].toUpperCase();
            if (cleaned.length <= 5) return cleaned;
        }
    }

    const fallback = formatLineName(getVehicleShortName(vehicle) || vehicle?.route_id || '??');
    return fallback.slice(0, 5).toUpperCase();
}

function getColor(type, line) {
    if (type === 'bike') return '#10b981';
    const safeLine = (line || 'default').toString();
    const colors = globalThis.lineColors || (globalThis.lineColors = {});
    if (colors[safeLine]) return colors[safeLine];
    let hash = 0;
    for (let i = 0; i < safeLine.length; i++) hash = (safeLine.codePointAt(i) || 0) + ((hash << 5) - hash);
    colors[safeLine] = `hsl(${Math.abs(hash % 360)}, 65%, 45%)`;
    return colors[safeLine];
}

function normalizeText(value) {
    return (value || '')
        .toString()
        .normalize('NFD')
        .replaceAll(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function normalizeLineToken(value) {
    return normalizeText(value).replaceAll(/[^a-z0-9]+/g, '');
}

// Coincidencia de línea por token exacto o prefijo con límite dígito/letra:
// "60" matchea "60", "60A", "60 Ramal" pero no "160", "460" ni "601".
function matchesLineToken(lineToken, filterToken) {
    if (!filterToken) return true;
    if (!lineToken) return false;
    if (lineToken === filterToken) return true;
    if (!lineToken.startsWith(filterToken)) return false;
    const isDigit = ch => ch >= '0' && ch <= '9';
    return isDigit(filterToken.at(-1)) !== isDigit(lineToken[filterToken.length]);
}

function toLucideComponentName(iconName) {
    return iconName.replaceAll(/(\w)(\w*)(_|-|\s*)/g, (_match, first, rest) => first.toUpperCase() + rest.toLowerCase());
}

// lucide@0.321 no soporta `root` en createIcons(): reemplaza solo los <i data-lucide> dentro de `root`.
function createLucideIconsIn(root) {
    const lucideLib = globalThis.lucide;
    if (!root || !lucideLib) return;
    if (typeof lucideLib.createElement !== 'function' || !lucideLib.icons) {
        lucideLib.createIcons?.();
        return;
    }

    root.querySelectorAll('[data-lucide]:not(svg)').forEach(element => {
        const iconName = element.getAttribute('data-lucide');
        const iconNode = iconName ? lucideLib.icons[toLucideComponentName(iconName)] : null;
        if (!iconNode) return;

        const [tag, iconAttributes, children] = iconNode;
        const elementAttrs = {};
        Array.from(element.attributes).forEach(attr => { elementAttrs[attr.name] = attr.value; });
        const className = ['lucide', `lucide-${iconName}`, elementAttrs.class].filter(Boolean).join(' ');
        const svgElement = lucideLib.createElement([tag, { ...iconAttributes, ...elementAttrs, 'data-lucide': iconName, class: className }, children]);
        element.replaceWith(svgElement);
    });
}

function isSuspiciousTripRealtime(estaciones, headerTs) {
    if (!Array.isArray(estaciones) || estaciones.length < 6 || !headerTs) return false;
    let sameAsHeader = 0;
    estaciones.forEach(est => {
        if ((est?.arrival?.time || 0) === headerTs) sameAsHeader += 1;
    });
    return (sameAsHeader / estaciones.length) >= 0.6;
}

function getDelayTone(delaySeconds) {
    const minutes = Math.round((delaySeconds || 0) / 60);
    if (minutes <= 1) {
        return {
            textClass: 'text-emerald-600',
            badgeClass: 'bg-emerald-50 border-emerald-200 text-emerald-700',
            borderColor: '#34d399'
        };
    }
    if (minutes <= 4) {
        return {
            textClass: 'text-amber-600',
            badgeClass: 'bg-amber-50 border-amber-200 text-amber-700',
            borderColor: '#fbbf24'
        };
    }
    return {
        textClass: 'text-rose-600',
        badgeClass: 'bg-rose-50 border-rose-200 text-rose-700',
        borderColor: '#fb7185'
    };
}

function getBaseStopId(stopId) {
    if (!stopId) return '';
    return stopId.toString().replace(/[NSEO]$/, '');
}

function formatSubteDataStatus(stationHasDynamicData) {
    const ts = globalThis.cache.subteTimestamp;
    if (stationHasDynamicData && ts) {
        return `Dinámico API • ${new Date(ts * 1000).toLocaleTimeString('es-AR', { hour12: false })}`;
    }
    return 'Sin dinámico • solo estático GTFS';
}

Object.assign(globalThis, { escapeHtml, safeCssColor, formatLineName, getVehicleShortName, getBusDisplayLine, getColor, normalizeText, normalizeLineToken, matchesLineToken, toLucideComponentName, createLucideIconsIn, isSuspiciousTripRealtime, getDelayTone, getBaseStopId, formatSubteDataStatus, SAFE_CSS_COLOR_PATTERN });
export { escapeHtml, safeCssColor, formatLineName, getVehicleShortName, getBusDisplayLine, getColor, normalizeText, normalizeLineToken, matchesLineToken, toLucideComponentName, createLucideIconsIn, isSuspiciousTripRealtime, getDelayTone, getBaseStopId, formatSubteDataStatus, SAFE_CSS_COLOR_PATTERN };
