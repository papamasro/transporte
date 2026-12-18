// Acciones del dashboard e indicador de estado global (LIVE / CARGANDO / ERROR / OFFLINE).
function setDashboardActionActive(actionKey, isActive) {
    const actionMap = {
        live: 'action-live',
        search: 'action-search',
        alerts: 'action-alerts',
        nearby: 'action-nearby',
        favorites: 'action-favorites',
        refresh: 'action-refresh',
        directions: 'action-directions'
    };

    const buttonId = actionMap[actionKey];
    if (!buttonId) return;

    const button = document.getElementById(buttonId);
    if (!button) return;
    button.classList.toggle('is-active', !!isActive);
}

// Estado interno (LIVE | CARGANDO | ERROR) separado del texto visible: la lógica compara el estado
// (data-status / getStatus()), nunca la etiqueta. Sin conexión, todo lo que no sea CARGANDO es OFFLINE.
const STATUS_BADGES = {
    LIVE: { label: 'EN VIVO', tone: 'is-live' },
    CARGANDO: { label: 'CARGANDO', tone: 'is-loading' },
    ERROR: { label: 'ERROR', tone: 'is-error' },
    OFFLINE: { label: 'SIN CONEXIÓN', tone: 'is-offline' }
};
let requestedStatus = 'CARGANDO';

function getStatus() {
    const offline = typeof isAppOffline === 'function' && isAppOffline();
    return offline && requestedStatus !== 'CARGANDO' ? 'OFFLINE' : requestedStatus;
}

function renderStatusBadge() {
    const dot = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    if (!dot || !text) return;
    const state = getStatus();
    const badge = STATUS_BADGES[state];
    dot.className = `status-badge ${badge.tone}`;
    dot.dataset.status = state;
    // #status-text es aria-live: solo se reescribe si cambia, para no repetir el anuncio.
    if (text.textContent !== badge.label) text.textContent = badge.label;
}

function setStatus(state) {
    requestedStatus = Object.hasOwn(STATUS_BADGES, state) && state !== 'OFFLINE' ? state : 'LIVE';
    renderStatusBadge();
}

Object.assign(globalThis, { setDashboardActionActive, getStatus, renderStatusBadge, setStatus, STATUS_BADGES });
export { setDashboardActionActive, getStatus, renderStatusBadge, setStatus, STATUS_BADGES };
