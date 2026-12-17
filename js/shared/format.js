// Formateo puro de distancias, tiempos y nombres de línea compartidos por toda la app.

function formatDistanceText(meters) {
    const value = Number(meters);
    if (!Number.isFinite(value) || value < 0) return '-';
    if (value < 1000) return `${Math.round(value)} m`;
    return `${(value / 1000).toFixed(1)} km`;
}

function formatDurationText(minutes) {
    const value = Math.round(Number(minutes));
    if (!Number.isFinite(value) || value < 0) return '-';
    if (value < 60) return `${value} min`;
    const hours = Math.floor(value / 60);
    const rem = value % 60;
    return rem === 0 ? `${hours} h` : `${hours} h ${rem} min`;
}

function formatLocationAccuracy(meters) {
    if (!Number.isFinite(meters) || meters <= 0) return '';
    if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters)} m`;
}

function parseBusLineParts(rawName) {
    const cleaned = String(rawName || '')
        .replace(/^Línea\s*/i, '')
        .trim()
        .toUpperCase()
        .replace(/^(\d{1,4})\s*ENIE\b/, '$1Ñ');
    const match = cleaned.match(/^(\d{1,4})\s*([A-ZÑ][A-ZÑ0-9]{0,4})?/);
    if (match) {
        return { base: match[1], branch: match[2] || '' };
    }
    return { base: cleaned, branch: '' };
}

function formatTimestamp(ts) {
    if (!ts || ts <= 0) return '--:--';
    return new Date(ts * 1000).toLocaleTimeString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit'
    });
}

function formatDelay(delaySeconds) {
    const minutes = Math.round((delaySeconds || 0) / 60);
    if (minutes === 0) return 'A tiempo';
    if (minutes < 0) return `${minutes} min (adelantado)`;
    return `+${minutes} min`;
}

function formatEtaMinutes(arrivalTime, referenceTs) {
    if (!arrivalTime) return '-';
    const minToArrival = Math.round((arrivalTime - referenceTs) / 60);
    if (minToArrival <= 0) return 'Próximo';
    if (minToArrival === 1) return 'En 1 min';
    return `En ${minToArrival} min`;
}

globalThis.formatDistanceText = formatDistanceText;
globalThis.formatDurationText = formatDurationText;
globalThis.formatLocationAccuracy = formatLocationAccuracy;
globalThis.parseBusLineParts = parseBusLineParts;
globalThis.formatTimestamp = formatTimestamp;
globalThis.formatDelay = formatDelay;
globalThis.formatEtaMinutes = formatEtaMinutes;

Object.assign(globalThis, { formatDistanceText, formatDurationText, formatLocationAccuracy, parseBusLineParts, formatTimestamp, formatDelay, formatEtaMinutes });
export { formatDistanceText, formatDurationText, formatLocationAccuracy, parseBusLineParts, formatTimestamp, formatDelay, formatEtaMinutes };
