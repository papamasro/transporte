let deferredInstallPrompt = null;
let installPromptEventsBound = false;
let installGuideTriggerEl = null;
let installGuideKeyHandler = null;
let installGuideBackdropBound = false;
const USER_LOCATION_STORAGE_KEY = 'radaramba.user-location-v1';
const USER_LOCATION_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
// Privacidad: una ubicación guardada más vieja que esto se borra del localStorage.
const USER_LOCATION_STORAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function setDashboardActionActive(actionKey, isActive) {
    const actionMap = {
        live: 'action-live',
        search: 'action-search',
        alerts: 'action-alerts',
        nearby: 'action-nearby',
        refresh: 'action-refresh',
        directions: 'action-directions'
    };

    const buttonId = actionMap[actionKey];
    if (!buttonId) return;

    const button = document.getElementById(buttonId);
    if (!button) return;
    button.classList.toggle('is-active', !!isActive);
}

function setInstallButtonState({ label, disabled = false, ready = false, title = '' } = {}) {
    const installBtn = document.getElementById('install-app-btn');
    const installLabel = document.getElementById('install-app-label');
    if (!installBtn || !installLabel) return;

    installBtn.disabled = !!disabled;
    installBtn.classList.toggle('install-ready', !!ready);
    if (title) installBtn.title = title;
    installLabel.innerText = label || 'Instalar app';
}

// iPadOS 13+ se presenta como "Macintosh" en el user agent; se distingue por el touch.
function isIosDevice(nav = globalThis.navigator) {
    const ua = nav?.userAgent || '';
    if (/iphone|ipad|ipod/i.test(ua)) return true;
    return Number(nav?.maxTouchPoints) > 1 && /Mac/.test(ua);
}

function isStandaloneApp(win = globalThis, nav = globalThis.navigator, doc = globalThis.document) {
    const matchesMedia = typeof win?.matchMedia === 'function'
        && (win.matchMedia('(display-mode: standalone)').matches
            || win.matchMedia('(display-mode: fullscreen)').matches
            || win.matchMedia('(display-mode: minimal-ui)').matches);
    const iosStandalone = nav?.standalone === true;
    const androidTwa = typeof doc?.referrer === 'string' && doc.referrer.startsWith('android-app://');
    return !!(matchesMedia || iosStandalone || androidTwa);
}

const IN_APP_BROWSER_RULES = [
    { id: 'whatsapp', label: 'WhatsApp', pattern: /WhatsApp/i },
    { id: 'instagram', label: 'Instagram', pattern: /Instagram/i },
    { id: 'facebook', label: 'Facebook', pattern: /FBAN|FBAV|FB_IAB|FBIOS|Messenger/i },
    { id: 'tiktok', label: 'TikTok', pattern: /BytedanceWebview|musical_ly|TikTok/i },
    { id: 'telegram', label: 'Telegram', pattern: /Telegram/i },
    { id: 'twitter', label: 'X', pattern: /Twitter/i },
    { id: 'linkedin', label: 'LinkedIn', pattern: /LinkedInApp/i },
    { id: 'snapchat', label: 'Snapchat', pattern: /Snapchat/i },
    { id: 'gmail', label: 'Gmail', pattern: /GSA\//i }
];

function detectInstallEnvironment(nav = globalThis.navigator, win = globalThis, doc = globalThis.document) {
    const ua = nav?.userAgent || '';
    const isIos = isIosDevice(nav);
    const isAndroid = !isIos && /android/i.test(ua);
    const platform = isIos ? 'ios' : isAndroid ? 'android' : 'desktop';
    const standalone = isStandaloneApp(win, nav, doc);

    let inApp = null;
    for (const rule of IN_APP_BROWSER_RULES) {
        if (rule.pattern.test(ua)) {
            inApp = { id: rule.id, label: rule.label };
            break;
        }
    }

    let browser = 'other';
    if (isIos) {
        if (/CriOS/i.test(ua)) browser = 'chrome';
        else if (/FxiOS/i.test(ua)) browser = 'firefox';
        else if (/EdgiOS/i.test(ua)) browser = 'edge';
        else if (/OPiOS/i.test(ua)) browser = 'opera';
        else if (/Safari/i.test(ua) && !inApp) browser = 'safari';
        else if (!inApp && /AppleWebKit/i.test(ua)) {
            // WebView embebido de iOS (ej. WhatsApp/Telegram/apps que no ponen su nombre en el UA).
            inApp = { id: 'webview', label: 'esta app' };
        }
    } else if (isAndroid) {
        if (!inApp && /; wv\)/i.test(ua)) inApp = { id: 'webview', label: 'esta app' };
        if (/SamsungBrowser/i.test(ua)) browser = 'samsung';
        else if (/Firefox/i.test(ua)) browser = 'firefox';
        else if (/EdgA/i.test(ua)) browser = 'edge';
        else if (/OPR\//i.test(ua)) browser = 'opera';
        else if (/Chrome\//i.test(ua)) browser = 'chrome';
    } else {
        if (/Edg\//i.test(ua)) browser = 'edge';
        else if (/Firefox\//i.test(ua)) browser = 'firefox';
        else if (/Chrome\//i.test(ua)) browser = 'chrome';
        else if (/Safari\//i.test(ua) && !/Chrome|Chromium/i.test(ua)) browser = 'safari';
    }

    return { platform, browser, inApp, isStandalone: standalone };
}

const IOS_SHARE_ICON_SVG = '<span class="ig-inline-icon" aria-label="Compartir"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg></span>';
const DOTS_V_ICON = '<span class="ig-inline-icon" aria-label="Menú tres puntos">⋮</span>';
const DOTS_H_ICON = '<span class="ig-inline-icon" aria-label="Más opciones">•••</span>';
const MENU_LINES_ICON = '<span class="ig-inline-icon" aria-label="Menú">≡</span>';
const DOWNLOAD_ICON = '<span class="ig-inline-icon" aria-label="Descargar">↓</span>';

function buildInstallGuide(env = detectInstallEnvironment()) {
    if (env.platform === 'ios') {
        if (env.inApp) {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: `iPhone / iPad · abierto desde ${env.inApp.label}`,
                callout: `Desde el navegador de ${env.inApp.label} Apple no muestra la opción para instalar. Primero abrilo en Safari.`,
                calloutTone: 'warn',
                steps: [
                    {
                        html: `Tocá el ícono de <strong>Safari</strong> (la brújula abajo a la derecha) o ${DOTS_H_ICON} → <strong>“Abrir en Safari”</strong>.`,
                        hint: 'Si no ves esa opción, tocá “Copiar enlace” acá abajo y pegalo en Safari.'
                    },
                    {
                        html: `Ya en Safari, tocá el botón <strong>Compartir</strong> ${IOS_SHARE_ICON_SVG} en la <strong>barra inferior</strong>.`,
                        hint: 'En iOS nuevos puede estar dentro de ••• abajo a la derecha. No uses el botón Compartir de Radar AMBA.'
                    },
                    {
                        html: '<strong>Deslizá hacia abajo</strong> en la hoja que se abre (o tocá <strong>“Más”</strong>) y elegí <strong>“Agregar a pantalla de inicio”</strong> → <strong>Agregar</strong>.',
                        hint: 'Según el idioma de tu iPhone puede decir “Añadir a la pantalla de inicio” o “Add to Home Screen”.'
                    }
                ],
                note: '',
                showCopyLink: true
            };
        }

        if (env.browser === 'chrome') {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: 'iPhone / iPad · Chrome',
                callout: 'En Chrome para iPhone el botón Compartir está arriba a la derecha (en la barra de direcciones), no abajo.',
                calloutTone: 'info',
                steps: [
                    {
                        html: `Tocá el botón <strong>Compartir</strong> ${IOS_SHARE_ICON_SVG} <strong>arriba a la derecha</strong>, junto a la dirección web.`,
                        hint: 'No uses el botón “Compartir” de adentro de Radar AMBA.'
                    },
                    {
                        html: '<strong>Deslizá hacia abajo</strong> en las opciones y elegí <strong>“Agregar a pantalla de inicio”</strong>.',
                        hint: 'También puede figurar como “Añadir a la pantalla de inicio” o “Add to Home Screen”.'
                    },
                    {
                        html: 'Tocá <strong>“Agregar”</strong> para dejar el ícono de Radar AMBA en tu pantalla de inicio.',
                        hint: ''
                    }
                ],
                note: 'Si en tu versión de Chrome no aparece la opción, copiá el enlace y abrilo en Safari.',
                showCopyLink: true
            };
        }

        if (env.browser === 'safari') {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: 'iPhone / iPad · Safari',
                callout: 'Usá el botón Compartir de la barra de Safari, no el “Compartir” del menú de Radar AMBA.',
                calloutTone: 'info',
                steps: [
                    {
                        html: `Tocá el botón <strong>Compartir</strong> ${IOS_SHARE_ICON_SVG} en la <strong>barra inferior de Safari</strong>.`,
                        hint: `Si tu barra es compacta y no lo ves, tocá ${DOTS_H_ICON} en la barra inferior para encontrar Compartir.`
                    },
                    {
                        html: '<strong>Deslizá hacia abajo</strong> en la lista que se abre y tocá <strong>“Agregar a pantalla de inicio”</strong>.',
                        hint: 'No aparece arriba de todo: hay que bajar (o tocar “Más”). Puede decir “Añadir a la pantalla de inicio” o “Add to Home Screen”.'
                    },
                    {
                        html: 'Tocá <strong>“Agregar”</strong> arriba a la derecha. ¡Listo! Te queda como app en tu inicio.',
                        hint: ''
                    }
                ],
                note: '',
                showCopyLink: false
            };
        }

        return {
            title: 'Instalar Radar AMBA',
            subtitle: 'iPhone / iPad',
            callout: 'En iPhone la instalación funciona desde Safari.',
            calloutTone: 'warn',
            steps: [
                {
                    html: 'Tocá <strong>“Copiar enlace”</strong> acá abajo y pegalo en <strong>Safari</strong>.',
                    hint: 'Algunos navegadores en iOS ocultan o no incluyen la opción de agregar al inicio.'
                },
                {
                    html: `En Safari, tocá <strong>Compartir</strong> ${IOS_SHARE_ICON_SVG} en la barra inferior.`,
                    hint: ''
                },
                {
                    html: '<strong>Deslizá hacia abajo</strong> y tocá <strong>“Agregar a pantalla de inicio”</strong> → <strong>Agregar</strong>.',
                    hint: ''
                }
            ],
            note: '',
            showCopyLink: true
        };
    }

    if (env.platform === 'android') {
        if (env.inApp) {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: `Android · abierto desde ${env.inApp.label}`,
                callout: `Desde el navegador de ${env.inApp.label} no aparece la opción para instalar. Primero abrilo en Chrome.`,
                calloutTone: 'warn',
                steps: [
                    {
                        html: `Tocá el menú ${DOTS_V_ICON} arriba a la derecha y elegí <strong>“Abrir en Chrome”</strong> (o <strong>“Abrir en el navegador”</strong>).`,
                        hint: 'Si no lo ves, tocá “Copiar enlace” acá abajo y pegalo en Chrome.'
                    },
                    {
                        html: `Ya en Chrome, tocá ${DOTS_V_ICON} arriba a la derecha y elegí <strong>“Instalar app”</strong> (o <strong>“Agregar a la pantalla principal”</strong>).`,
                        hint: ''
                    },
                    {
                        html: 'Confirmá tocando <strong>“Instalar”</strong>.',
                        hint: ''
                    }
                ],
                note: '',
                showCopyLink: true
            };
        }

        if (env.browser === 'samsung') {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: 'Android · Samsung Internet',
                callout: '',
                calloutTone: 'info',
                steps: [
                    {
                        html: `Tocá el ícono ${DOWNLOAD_ICON} en la barra de direcciones, o abrí el menú ${MENU_LINES_ICON} abajo a la derecha.`,
                        hint: ''
                    },
                    {
                        html: 'Elegí <strong>“Añadir página a”</strong> → <strong>“Pantalla de inicio”</strong> (o <strong>“Instalar”</strong>).',
                        hint: ''
                    },
                    {
                        html: 'Confirmá tocando <strong>“Añadir”</strong>.',
                        hint: ''
                    }
                ],
                note: '',
                showCopyLink: false
            };
        }

        if (env.browser === 'firefox') {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: 'Android · Firefox',
                callout: '',
                calloutTone: 'info',
                steps: [
                    {
                        html: `Tocá el menú ${DOTS_V_ICON} en la barra de direcciones.`,
                        hint: ''
                    },
                    {
                        html: 'Elegí <strong>“Instalar”</strong> (o <strong>“Añadir a la pantalla de inicio”</strong>).',
                        hint: ''
                    },
                    {
                        html: 'Confirmá tocando <strong>“Añadir”</strong>.',
                        hint: ''
                    }
                ],
                note: '',
                showCopyLink: false
            };
        }

        return {
            title: 'Instalar Radar AMBA',
            subtitle: env.browser === 'edge' ? 'Android · Edge' : 'Android · Chrome',
            callout: '',
            calloutTone: 'info',
            steps: [
                {
                    html: `Tocá el menú ${DOTS_V_ICON} <strong>arriba a la derecha</strong> del navegador.`,
                    hint: 'Es el menú de Chrome, no el botón ••• de Radar AMBA.'
                },
                {
                    html: 'Elegí <strong>“Instalar app”</strong> (o <strong>“Agregar a la pantalla principal”</strong> → <strong>“Instalar”</strong>).',
                    hint: ''
                },
                {
                    html: 'Confirmá tocando <strong>“Instalar”</strong>. En unos segundos aparece entre tus apps.',
                    hint: ''
                }
            ],
            note: 'Si no aparece “Instalar app”, puede que ya esté instalada en tu celular o estés navegando en modo incógnito.',
            showCopyLink: false
        };
    }

    if (env.browser === 'safari') {
        return {
            title: 'Instalar Radar AMBA',
            subtitle: 'Mac · Safari',
            callout: '',
            calloutTone: 'info',
            steps: [
                {
                    html: `En Safari, abrí <strong>Archivo</strong> en la barra superior (o tocá ${IOS_SHARE_ICON_SVG} en la barra de herramientas).`,
                    hint: ''
                },
                {
                    html: 'Elegí <strong>“Agregar al Dock…”</strong> (o “Añadir al Dock…”).',
                    hint: ''
                },
                {
                    html: 'Confirmá tocando <strong>“Agregar”</strong>.',
                    hint: ''
                }
            ],
            note: '',
            showCopyLink: false
        };
    }

    return {
        title: 'Instalar Radar AMBA',
        subtitle: 'Computadora',
        callout: '',
        calloutTone: 'info',
        steps: [
            {
                html: 'Buscá el <strong>ícono de instalar</strong> en el extremo derecho de la barra de direcciones.',
                hint: ''
            },
            {
                html: `Si no aparece, abrí el menú del navegador (${DOTS_V_ICON} o ${DOTS_H_ICON}) → <strong>“Enviar, guardar y compartir”</strong> → <strong>“Instalar página como app”</strong>.`,
                hint: ''
            },
            {
                html: 'Confirmá tocando <strong>“Instalar”</strong>.',
                hint: ''
            }
        ],
        note: 'Disponible en Chrome, Edge y otros navegadores basados en Chromium.',
        showCopyLink: false
    };
}

function openInstallGuide(guide = buildInstallGuide()) {
    const overlay = document.getElementById('install-guide-overlay');
    const modal = document.getElementById('install-guide-modal');
    if (!overlay || !modal) {
        const plain = [guide.callout, ...guide.steps.map((s, i) => `${i + 1}. ${s.html.replace(/<[^>]+>/g, '')}`)].filter(Boolean).join('\n');
        alert(plain);
        return;
    }

    if (typeof closeAppMenu === 'function') closeAppMenu({ returnFocus: false });

    const titleEl = document.getElementById('install-guide-title');
    const subtitleEl = document.getElementById('install-guide-subtitle');
    const calloutEl = document.getElementById('install-guide-callout');
    const stepsEl = document.getElementById('install-guide-steps');
    const noteEl = document.getElementById('install-guide-note');
    const copyBtn = document.getElementById('install-guide-copy');
    const copyLabel = document.getElementById('install-guide-copy-label');

    if (titleEl) titleEl.textContent = guide.title || 'Instalar Radar AMBA';
    if (subtitleEl) subtitleEl.textContent = guide.subtitle || '';
    if (calloutEl) {
        if (guide.callout) {
            calloutEl.textContent = guide.callout;
            calloutEl.dataset.tone = guide.calloutTone || 'info';
            calloutEl.hidden = false;
        } else {
            calloutEl.textContent = '';
            calloutEl.hidden = true;
        }
    }
    if (stepsEl) {
        stepsEl.innerHTML = guide.steps.map((step, index) => `
            <li class="ig-step">
                <span class="ig-step-num" aria-hidden="true">${index + 1}</span>
                <div class="ig-step-body">
                    <span>${step.html}</span>
                    ${step.hint ? `<span class="ig-step-hint">${step.hint}</span>` : ''}
                </div>
            </li>
        `).join('');
    }
    if (noteEl) {
        if (guide.note) {
            noteEl.textContent = guide.note;
            noteEl.hidden = false;
        } else {
            noteEl.textContent = '';
            noteEl.hidden = true;
        }
    }
    if (copyBtn) {
        copyBtn.hidden = !guide.showCopyLink;
        if (copyLabel) copyLabel.textContent = 'Copiar enlace';
    }

    if (!installGuideBackdropBound) {
        installGuideBackdropBound = true;
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) closeInstallGuide();
        });
    }

    installGuideTriggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    overlay.inert = false;
    overlay.classList.remove('hidden');

    if (installGuideKeyHandler) document.removeEventListener('keydown', installGuideKeyHandler);
    installGuideKeyHandler = (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeInstallGuide();
            return;
        }
        if (event.key !== 'Tab') return;
        const focusables = [...modal.querySelectorAll('button:not([disabled]):not([hidden]), [href], [tabindex]:not([tabindex="-1"])')]
            .filter(el => el.offsetParent !== null);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === modal)) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };
    document.addEventListener('keydown', installGuideKeyHandler);

    if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
        try { lucide.createIcons({ attrs: { 'aria-hidden': 'true' } }); } catch {}
    }
    modal.focus();
}

function closeInstallGuide() {
    const overlay = document.getElementById('install-guide-overlay');
    if (!overlay) return;
    overlay.classList.add('hidden');
    overlay.inert = true;
    if (installGuideKeyHandler) {
        document.removeEventListener('keydown', installGuideKeyHandler);
        installGuideKeyHandler = null;
    }
    const target = installGuideTriggerEl && installGuideTriggerEl.isConnected
        ? installGuideTriggerEl
        : document.getElementById('app-menu-btn');
    installGuideTriggerEl = null;
    if (target && typeof target.focus === 'function') target.focus();
}

async function copyInstallGuideUrl() {
    const cleanUrl = (() => {
        try { return new URL('./', globalThis.location.href).href; }
        catch { return globalThis.location?.href || ''; }
    })();
    if (!cleanUrl) return;
    let copied = false;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(cleanUrl);
            copied = true;
        }
    } catch {}
    if (!copied && typeof document !== 'undefined') {
        try {
            const textarea = document.createElement('textarea');
            textarea.value = cleanUrl;
            textarea.setAttribute('readonly', '');
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            copied = document.execCommand('copy');
            textarea.remove();
        } catch {}
    }
    const copyLabel = document.getElementById('install-guide-copy-label');
    if (copied) {
        if (copyLabel) copyLabel.textContent = '¡Enlace copiado!';
        if (typeof showToast === 'function') showToast('Enlace copiado. Pegalo en tu navegador para instalar.', 'success');
    } else if (typeof showToast === 'function') {
        showToast('No se pudo copiar automáticamente.', 'error');
    }
}

function bindEarlyInstallEvents() {
    if (installPromptEventsBound || typeof globalThis.addEventListener !== 'function') return;
    installPromptEventsBound = true;

    globalThis.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        deferredInstallPrompt = event;
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Instalar aplicación'
        });
    });

    globalThis.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        closeInstallGuide();
        setInstallButtonState({
            label: 'App instalada',
            disabled: true,
            ready: false,
            title: 'La app ya está instalada'
        });
    });
}
bindEarlyInstallEvents();

function setupInstallPrompt() {
    bindEarlyInstallEvents();
    const installBtn = document.getElementById('install-app-btn');
    if (!installBtn) return;

    const isSupportedOrigin = globalThis.location.protocol === 'http:' || globalThis.location.protocol === 'https:';
    if (!isSupportedOrigin) {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: true,
            ready: false,
            title: 'Disponible solo desde HTTP/HTTPS'
        });
        return;
    }

    const env = detectInstallEnvironment();

    if (env.isStandalone) {
        setInstallButtonState({
            label: 'App instalada',
            disabled: true,
            ready: false,
            title: 'La app ya está instalada'
        });
        return;
    }

    if (deferredInstallPrompt) {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Instalar aplicación'
        });
        return;
    }

    if (env.platform === 'ios') {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Ver cómo instalar en iPhone / iPad'
        });
        return;
    }

    if (env.platform === 'android') {
        setInstallButtonState({
            label: 'Instalar app',
            disabled: false,
            ready: true,
            title: 'Instalar aplicación'
        });
        return;
    }

    setInstallButtonState({
        label: 'Instalar app',
        disabled: false,
        ready: false,
        title: 'Ver cómo instalar en este navegador'
    });
}

async function installApp() {
    const isSupportedOrigin = globalThis.location.protocol === 'http:' || globalThis.location.protocol === 'https:';
    if (!isSupportedOrigin) {
        openInstallGuide({
            title: 'Instalar Radar AMBA',
            subtitle: 'Origen no compatible',
            callout: 'Para instalar la app, abrila desde HTTPS o un servidor local (no desde file://).',
            calloutTone: 'warn',
            steps: [],
            note: '',
            showCopyLink: false
        });
        return;
    }

    const env = detectInstallEnvironment();
    if (env.isStandalone) {
        setInstallButtonState({
            label: 'App instalada',
            disabled: true,
            ready: false,
            title: 'La app ya está instalada'
        });
        return;
    }

    if (deferredInstallPrompt) {
        // prompt() solo se puede usar una vez por evento: se descarta siempre, pero el botón sigue
        // habilitado para poder abrir la guía manual si el usuario canceló sin querer.
        const promptEvent = deferredInstallPrompt;
        deferredInstallPrompt = null;
        let choice = null;
        try {
            if (typeof closeAppMenu === 'function') closeAppMenu({ returnFocus: false });
            await promptEvent.prompt();
            choice = await promptEvent.userChoice;
        } catch (error) {
            console.warn('No se pudo mostrar el prompt de instalación', error);
        }
        if (choice?.outcome === 'accepted') {
            setInstallButtonState({
                label: 'App instalada',
                disabled: true,
                ready: false,
                title: 'La app ya está instalada'
            });
        } else {
            setInstallButtonState({
                label: 'Instalar app',
                disabled: false,
                ready: !!deferredInstallPrompt,
                title: 'Ver cómo instalar en este navegador'
            });
        }
        return;
    }

    openInstallGuide(buildInstallGuide(env));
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

function buildUserLocationTooltip(position) {
    const coords = position?.coords || {};
    const latitude = Number(coords.latitude || 0);
    const longitude = Number(coords.longitude || 0);
    const latFixed = latitude.toFixed(6);
    const lonFixed = longitude.toFixed(6);

    return `
        <div class="glass p-2.5 rounded-2xl shadow-xl border border-white/50 min-w-[210px]">
            <div class="text-[9px] font-black text-indigo-700 uppercase tracking-wide mb-1">Tu ubicación</div>
            <div class="text-[10px] font-black text-slate-800 leading-tight">${latFixed}, ${lonFixed}</div>
        </div>`;
}

function drawUserMarker(lat, lon, tooltipPosition = null) {
    if (!userLayer) return null;
    userLayer.clearLayers();
    const userMarker = L.marker([lat, lon], {
        draggable: true,
        icon: L.divIcon({
            className: 'user-location-icon',
            html: '<div class="user-person-marker"><div class="user-person-pulse"></div><div class="user-person-body">🧍</div></div>',
            iconSize: [38, 38],
            iconAnchor: [19, 19]
        })
    }).addTo(userLayer);

    const tooltipData = tooltipPosition || { coords: { latitude: lat, longitude: lon } };
    userMarker.bindTooltip(buildUserLocationTooltip(tooltipData), {
        className: 'custom-tooltip',
        direction: 'top',
        offset: [0, -20],
        opacity: 1
    });

    userMarker.bindPopup(`
        <div class="user-marker-popup p-1 text-center">
            <p class="font-bold text-xs text-slate-800 dark:text-white mb-1">🧍 Tu ubicación</p>
            <p class="text-[11px] text-slate-600 dark:text-slate-300 mb-2">Arrastrá el muñequito para moverlo o tocalo para reubicarlo.</p>
            <button type="button" onclick="startRelocateUser()" class="btn-reubicar-popup text-xs font-semibold px-2.5 py-1 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors">Cambiar ubicación</button>
        </div>
    `, { className: 'custom-popup', offset: [0, -15] });

    userMarker.on('dragend', () => {
        const pos = userMarker.getLatLng();
        const payload = {
            lat: pos.lat,
            lon: pos.lng,
            timestamp: Date.now()
        };
        globalThis.cache.userLocation = payload;
        persistUserLocation(payload);
        userMarker.setTooltipContent(buildUserLocationTooltip({ coords: { latitude: pos.lat, longitude: pos.lng } }));
        try {
            if (globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
                refreshNearbyTransport({ silent: true }).catch(() => {});
            }
        } catch {}
    });

    return userMarker;
}

function readStoredUserLocation() {
    try {
        const raw = globalThis.localStorage?.getItem(USER_LOCATION_STORAGE_KEY);
        if (!raw) return null;

        const parsed = JSON.parse(raw);
        const lat = Number(parsed?.lat);
        const lon = Number(parsed?.lon);
        const timestamp = Number(parsed?.timestamp || 0);
        const isExpired = !Number.isFinite(timestamp) || timestamp <= 0
            || (Date.now() - timestamp) > USER_LOCATION_STORAGE_MAX_AGE_MS;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || isExpired) {
            globalThis.localStorage?.removeItem(USER_LOCATION_STORAGE_KEY);
            return null;
        }

        const label = typeof parsed?.label === 'string' ? parsed.label.trim().slice(0, 120) : '';
        return label ? { lat, lon, timestamp, label } : { lat, lon, timestamp };
    } catch {
        return null;
    }
}

// Al cargar: purga la ubicación guardada si venció (readStoredUserLocation la borra).
function purgeExpiredStoredUserLocation() {
    readStoredUserLocation();
}

function persistUserLocation(location) {
    const lat = Number(location?.lat);
    const lon = Number(location?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const label = typeof location?.label === 'string' ? location.label.trim().slice(0, 120) : '';
    const payload = {
        lat,
        lon,
        timestamp: Number(location?.timestamp || Date.now()),
        ...(label ? { label } : {})
    };

    try {
        globalThis.localStorage?.setItem(USER_LOCATION_STORAGE_KEY, JSON.stringify(payload));
    } catch {
        // ignore storage failures
    }
}

function getKnownUserLocation() {
    const memory = globalThis.cache?.userLocation;
    if (Number.isFinite(Number(memory?.lat)) && Number.isFinite(Number(memory?.lon))) {
        const label = typeof memory?.label === 'string' ? memory.label.trim().slice(0, 120) : '';
        return {
            lat: Number(memory.lat),
            lon: Number(memory.lon),
            timestamp: Number(memory.timestamp || Date.now()),
            ...(label ? { label } : {})
        };
    }

    const stored = readStoredUserLocation();
    if (stored) {
        if (globalThis.cache) globalThis.cache.userLocation = stored;
        return stored;
    }

    return null;
}

function isLocationCacheFresh(location, maxAgeMs = USER_LOCATION_CACHE_MAX_AGE_MS) {
    const timestamp = Number(location?.timestamp || 0);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    return (Date.now() - timestamp) <= maxAgeMs;
}

async function getGeolocationPermissionState() {
    if (!navigator?.permissions?.query) return null;

    try {
        const permissionStatus = await navigator.permissions.query({ name: 'geolocation' });
        return permissionStatus?.state || null;
    } catch {
        return null;
    }
}

const LOCATION_GPS_DESIRED_ACCURACY_M = 65;
const LOCATION_GPS_AUTO_MAX_ACCURACY_M = 250;
const LOCATION_GPS_MAX_USABLE_ACCURACY_M = 5000;
const LOCATION_GPS_REFINE_MS = 2800;
const AMBA_BOUNDS = { minLat: -35.2, maxLat: -34.1, minLon: -59.2, maxLon: -57.7 };

function _isGeolocationContextSecure() {
    if (typeof globalThis.isSecureContext === 'boolean') return globalThis.isSecureContext;
    return true;
}

function _isInsideAmba(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon)
        && lat >= AMBA_BOUNDS.minLat && lat <= AMBA_BOUNDS.maxLat
        && lon >= AMBA_BOUNDS.minLon && lon <= AMBA_BOUNDS.maxLon;
}

function _isBetterPositionSample(candidate, currentBest) {
    if (!candidate) return false;
    if (!currentBest) return true;
    const candAcc = Number(candidate.coords?.accuracy);
    const bestAcc = Number(currentBest.coords?.accuracy);
    if (Number.isFinite(candAcc) && Number.isFinite(bestAcc)) return candAcc < bestAcc;
    return Number.isFinite(candAcc) && !Number.isFinite(bestAcc);
}

// Usa watchPosition para afinar la primera lectura: si llega una posición precisa (<= 65 m)
// resuelve enseguida; si la primera es aproximada (Wi-Fi/antena), espera unos segundos quedándose
// con la de menor error. Si alta precisión falla o vence (típico en escritorio o interiores),
// reintenta automáticamente con ubicación por red (enableHighAccuracy: false).
function _watchPrecisePosition({
    timeoutMs = 12000,
    refineMs = LOCATION_GPS_REFINE_MS,
    desiredAccuracy = LOCATION_GPS_DESIRED_ACCURACY_M,
    onUpdate = null,
    onDone,
    onError
}) {
    if (!_isGeolocationContextSecure()) {
        onError?.({ code: 1, insecure: true });
        return () => {};
    }
    if (!navigator.geolocation) {
        onError?.({ code: 2 });
        return () => {};
    }

    let settled = false;
    let best = null;
    let watchId = null;
    let refineTimer = null;
    let hardTimer = null;
    let triedLowAccuracyFallback = false;

    const clearCurrentWatch = () => {
        if (watchId !== null && typeof navigator.geolocation.clearWatch === 'function') {
            try { navigator.geolocation.clearWatch(watchId); } catch {}
        }
        watchId = null;
    };

    const cleanup = () => {
        clearCurrentWatch();
        clearTimeout(refineTimer);
        clearTimeout(hardTimer);
        refineTimer = null;
        hardTimer = null;
    };

    const finishWithBest = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (best) onDone?.(best);
        else onError?.({ code: 3 });
    };

    const handlePosition = (pos) => {
        if (settled) return;
        const lat = Number(pos?.coords?.latitude);
        const lon = Number(pos?.coords?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const accuracy = Number(pos?.coords?.accuracy);

        if (_isBetterPositionSample(pos, best)) {
            best = pos;
            onUpdate?.(pos);
        }

        // Si ya venimos del fallback de baja precisión, aceptamos de inmediato sin esperar afinado GPS.
        if (triedLowAccuracyFallback || !Number.isFinite(accuracy) || accuracy <= desiredAccuracy) {
            finishWithBest();
            return;
        }

        if (!refineTimer) {
            refineTimer = setTimeout(finishWithBest, refineMs);
        }
    };

    const startLowAccuracyFallback = () => {
        if (settled || triedLowAccuracyFallback) return false;
        if (typeof navigator.geolocation.getCurrentPosition !== 'function') return false;
        triedLowAccuracyFallback = true;
        clearCurrentWatch();
        clearTimeout(hardTimer);
        const fallbackTimeout = Math.max(4000, Math.min(8000, timeoutMs));
        hardTimer = setTimeout(() => {
            if (best) finishWithBest();
            else handleError({ code: 3 });
        }, fallbackTimeout + 1500);
        try {
            navigator.geolocation.getCurrentPosition(handlePosition, handleError, {
                enableHighAccuracy: false,
                timeout: fallbackTimeout,
                maximumAge: 120000
            });
            return true;
        } catch {
            return false;
        }
    };

    const handleError = (err) => {
        if (settled) return;
        // Si ya tenemos una lectura previa y luego falla/vence una actualización, devolvemos la mejor.
        if (best && err?.code !== 1) {
            finishWithBest();
            return;
        }
        // En escritorio o interiores el GPS de alta precisión suele fallar (code 2) o vencer (code 3):
        // probamos una lectura por Wi-Fi/red antes de rendirnos.
        if (err?.code !== 1 && startLowAccuracyFallback()) {
            return;
        }
        settled = true;
        cleanup();
        onError?.(err);
    };

    const hasFallback = typeof navigator.geolocation.getCurrentPosition === 'function';
    const highAccTimeout = hasFallback ? Math.min(timeoutMs, 6500) : timeoutMs;

    hardTimer = setTimeout(() => {
        if (best) finishWithBest();
        else if (!startLowAccuracyFallback()) handleError({ code: 3 });
    }, highAccTimeout + 2000);

    // maximumAge: 0 en alta precisión evita que el navegador devuelva un fix viejo y grueso (±2 km) al instante.
    const geoOptions = { enableHighAccuracy: true, timeout: highAccTimeout, maximumAge: 0 };
    try {
        if (typeof navigator.geolocation.watchPosition === 'function') {
            const id = navigator.geolocation.watchPosition(handlePosition, handleError, geoOptions);
            if (settled) {
                if (typeof navigator.geolocation.clearWatch === 'function') {
                    try { navigator.geolocation.clearWatch(id); } catch {}
                }
            } else {
                watchId = id;
            }
        } else {
            navigator.geolocation.getCurrentPosition(handlePosition, handleError, geoOptions);
        }
    } catch (err) {
        handleError(err);
    }

    return () => {
        if (settled) return;
        settled = true;
        cleanup();
    };
}

// Toma una única lectura confiable de ubicación sin mover el mapa en lecturas intermedias.
// Devuelve { promise, cancel }. Al resolver, entrega { ok, lat, lon, accuracy, precision } o
// { ok: false, reason, accuracy }.
function acquireUserLocationOnce({
    auto = false,
    timeoutMs = 10000,
    refineMs = LOCATION_GPS_REFINE_MS,
    desiredAccuracy = LOCATION_GPS_DESIRED_ACCURACY_M,
    maxAcceptableAccuracy = auto ? LOCATION_GPS_AUTO_MAX_ACCURACY_M : LOCATION_GPS_MAX_USABLE_ACCURACY_M
} = {}) {
    if (!_isGeolocationContextSecure()) {
        return {
            promise: Promise.resolve({ ok: false, reason: 'insecure', accuracy: null }),
            cancel: () => {}
        };
    }
    if (!navigator?.geolocation) {
        return {
            promise: Promise.resolve({ ok: false, reason: 'unavailable', accuracy: null }),
            cancel: () => {}
        };
    }

    let cancelled = false;
    let stopWatch = () => {};
    let resolvePromise = () => {};

    const promise = new Promise(resolve => {
        resolvePromise = resolve;
        stopWatch = _watchPrecisePosition({
            timeoutMs,
            refineMs,
            desiredAccuracy,
            onUpdate: null,
            onDone: (pos) => {
                if (cancelled) return;
                const lat = Number(pos?.coords?.latitude);
                const lon = Number(pos?.coords?.longitude);
                const rawAcc = pos?.coords?.accuracy;
                const accuracy = Number.isFinite(Number(rawAcc)) ? Number(rawAcc) : null;

                if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
                    resolve({ ok: false, reason: 'unavailable', accuracy: null });
                    return;
                }
                if (!_isInsideAmba(lat, lon)) {
                    resolve({ ok: false, reason: 'outside-amba', accuracy });
                    return;
                }
                if (accuracy !== null && accuracy > maxAcceptableAccuracy) {
                    resolve({ ok: false, reason: 'imprecise', accuracy });
                    return;
                }
                const precision = (accuracy === null || accuracy <= 180) ? 'exact' : 'approximate';
                resolve({ ok: true, lat, lon, accuracy, precision });
            },
            onError: (err) => {
                if (cancelled) return;
                const reason = err?.insecure
                    ? 'insecure'
                    : (err?.code === 1 ? 'denied' : (err?.code === 3 ? 'timeout' : 'unavailable'));
                resolve({ ok: false, reason, accuracy: null });
            }
        });
    });

    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        try { stopWatch(); } catch {}
        resolvePromise({ ok: false, reason: 'cancelled', accuracy: null });
    };

    return { promise, cancel };
}

async function locateUser(options = {}) {
    if (!options.fromDirections
        && globalThis.directionsState?.isOpen
        && (globalThis.directionsState.step === 'origin' || !globalThis.directionsState.origin)
        && typeof setOriginToCurrentLocation === 'function') {
        setOriginToCurrentLocation();
        return null;
    }

    const {
        autoActivateNearby = false,
        refreshNearby = true,
        skipPromptIfCached = false,
        maxCachedAgeMs = USER_LOCATION_CACHE_MAX_AGE_MS
    } = options;

    const applyUserLocation = async (location, tooltipPosition, shouldPersist) => {
        const lat = Number(location?.lat);
        const lon = Number(location?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

        const payload = {
            lat,
            lon,
            timestamp: Number(location?.timestamp || Date.now())
        };

        globalThis.cache.userLocation = payload;
        if (shouldPersist) {
            persistUserLocation(payload);
        }

        drawUserMarker(lat, lon, tooltipPosition);

        map?.stop?.();
        moveMapTo(map, getVisibleMapCenter([lat, lon], 15), 15, {
            animate: true,
            duration: 0.9,
            easeLinearity: 0.15,
            noMoveStart: true
        });

        try {
            if (autoActivateNearby && typeof activateNearbyFromLocation === 'function') {
                await activateNearbyFromLocation();
            } else if (refreshNearby && globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
                await refreshNearbyTransport({ silent: true });
            }
        } catch {
            // geolocation should still resolve even if nearby refresh fails
        }

        return { lat, lon };
    };

    const knownLocation = getKnownUserLocation();
    const permissionState = await getGeolocationPermissionState();

    if (skipPromptIfCached && knownLocation) {
        const isFresh = isLocationCacheFresh(knownLocation, maxCachedAgeMs);
        const canRefreshWithoutPrompt = permissionState === 'granted';

        if (isFresh || !canRefreshWithoutPrompt) {
            const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
            return applyUserLocation(knownLocation, tooltipData, false);
        }
    }

    if (!navigator.geolocation) {
        if (!knownLocation) return null;
        const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
        return applyUserLocation(knownLocation, tooltipData, false);
    }

    const locateBtn = document.getElementById('map-locate-fab');
    locateBtn?.classList.add('is-loading');
    const { promise } = acquireUserLocationOnce({ auto: false, timeoutMs: 12000 });
    let result;
    try {
        result = await promise;
    } finally {
        locateBtn?.classList.remove('is-loading');
    }
    if (!result.ok) {
        if (typeof showToast === 'function') {
            if (result.reason === 'insecure') {
                showToast('El GPS requiere abrir la app por HTTPS o localhost.', { id: 'geo-warn' });
            } else if (result.reason === 'imprecise') {
                showToast(`Ubicación poco precisa (±${_formatLocationAccuracy(result.accuracy)}). Tocá el mapa para marcarte.`, { id: 'geo-warn' });
            } else if (result.reason === 'denied') {
                showToast('Sin permiso de ubicación. Activalo en el navegador o marcá tu punto en el mapa.', { id: 'geo-warn' });
            } else if (result.reason === 'outside-amba') {
                showToast('Tu ubicación aparece fuera del AMBA. Marcá un punto en el mapa.', { id: 'geo-warn' });
            } else if (result.reason === 'timeout') {
                showToast('El GPS tardó demasiado en responder. Reintentá o marcá tu ubicación en el mapa.', { id: 'geo-warn' });
            } else {
                showToast('No pudimos obtener tu ubicación GPS. Activá la ubicación del dispositivo o marcá en el mapa.', { id: 'geo-warn' });
            }
        }
        if (knownLocation) {
            const tooltipData = { coords: { latitude: knownLocation.lat, longitude: knownLocation.lon } };
            return applyUserLocation(knownLocation, tooltipData, false);
        }
        return null;
    }

    const liveLocation = {
        lat: result.lat,
        lon: result.lon,
        timestamp: Date.now()
    };
    const pos = { coords: { latitude: result.lat, longitude: result.lon, accuracy: result.accuracy } };
    return applyUserLocation(liveLocation, pos, true);
}

// --- Location prompt flow ---
// Tarjeta no bloqueante sobre el mapa: el usuario marca su posición (GPS, toque/clic en el mapa o
// arrastrando el pin) y la confirma. Cada apertura es una "sesión": los callbacks de GPS de sesiones
// viejas se ignoran, y cada pedido de GPS tiene su propio watchdog para que la UI nunca quede trabada
// si el navegador no responde (p. ej. el cartel de permiso queda sin contestar).

const LOCATION_PROMPT_GPS_TIMEOUT_MS = 12000;
const LOCATION_PROMPT_GPS_WATCHDOG_MS = LOCATION_PROMPT_GPS_TIMEOUT_MS + 3000;
const LOCATION_PROMPT_PICK_ZOOM = 16;
const LOCATION_PROMPT_COPY = {
    initial: { title: '¿Dónde estás?', subtitle: 'Así te mostramos el transporte que tenés cerca.' },
    relocate: { title: 'Cambiar tu ubicación', subtitle: 'Elegí el nuevo punto en el mapa y confirmalo.' }
};

const _locationPrompt = {
    session: 0,
    mode: 'initial',
    marker: null,
    accuracyCircle: null,
    picked: null,
    accuracy: null,
    manual: false, // el usuario tocó o arrastró: un GPS automático tardío no lo pisa
    mapHandler: null,
    resolve: null,
    returnFocus: null,
    restoreSheetState: null,
    gpsToken: 0,
    gpsWatchdog: null,
    gpsCancel: null,
    gpsLoading: false,
    gpsTried: false
};

function _lpEl(suffix) {
    return document.getElementById(`location-prompt-${suffix}`);
}

function _lpIsTouch() {
    return !globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches;
}

// "Tocá el mapa" en pantallas táctiles, "Hacé clic en el mapa" con mouse.
function _lpMapAction(capitalized = true) {
    const text = _lpIsTouch() ? 'tocá el mapa' : 'hacé clic en el mapa';
    return capitalized ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function _formatLocationAccuracy(meters) {
    if (!Number.isFinite(meters)) return '';
    return meters < 1000 ? `${Math.max(1, Math.round(meters))} m` : `${(meters / 1000).toFixed(1)} km`;
}

function _getLocationPromptFocusables() {
    const modal = _lpEl('modal');
    if (!modal) return [];
    return Array.from(modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter(el => !el.disabled && el.getClientRects().length > 0);
}

function _isLocationPromptVisible() {
    const overlay = _lpEl('overlay');
    return !!overlay && !overlay.classList.contains('hidden');
}

function _setLocationPromptMessage(text, tone = 'info') {
    const el = _lpEl('text');
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
}

// Refleja el estado interno en la tarjeta (pasos, botones, coordenadas). Idempotente.
function _syncLocationPromptUI() {
    const state = _locationPrompt;
    const hasPin = !!state.picked;
    const modal = _lpEl('modal');
    if (modal) {
        modal.dataset.state = hasPin ? 'picked' : (state.gpsLoading ? 'locating' : 'waiting');
        modal.dataset.mode = state.mode;
    }

    const confirmBtn = _lpEl('confirm');
    if (confirmBtn) confirmBtn.disabled = !hasPin;

    const gpsBtn = _lpEl('gps');
    if (gpsBtn) {
        gpsBtn.classList.toggle('is-loading', state.gpsLoading);
        gpsBtn.setAttribute('aria-busy', String(state.gpsLoading));
    }
    const gpsLabel = _lpEl('gps-label');
    if (gpsLabel) {
        gpsLabel.textContent = state.gpsLoading ? 'Buscando…' : (state.gpsTried ? 'Reintentar GPS' : 'Usar mi GPS');
    }

    const coordsEl = _lpEl('coords');
    if (coordsEl) {
        if (hasPin) {
            const accuracy = _formatLocationAccuracy(state.accuracy);
            coordsEl.textContent = `${state.picked.lat.toFixed(5)}, ${state.picked.lon.toFixed(5)}${accuracy ? ` · precisión ±${accuracy}` : ''}`;
            coordsEl.hidden = false;
        } else {
            coordsEl.textContent = '';
            coordsEl.hidden = true;
        }
    }

    const stepStatus = {
        1: hasPin ? 'done' : 'current',
        2: !hasPin ? 'todo' : (state.manual ? 'done' : 'current'),
        3: hasPin ? 'current' : 'todo'
    };
    modal?.querySelectorAll('[data-step]').forEach(step => {
        const status = stepStatus[step.dataset.step] || 'todo';
        step.dataset.status = status;
        if (status === 'current') step.setAttribute('aria-current', 'step');
        else step.removeAttribute('aria-current');
    });
}

function _showLocationPromptOverlay(show) {
    const overlay = _lpEl('overlay');
    if (!overlay) return;
    const wasVisible = _isLocationPromptVisible();
    overlay.inert = !show;
    if (show) {
        overlay.classList.remove('hidden');
        if (!wasVisible) _lpEl('modal')?.focus({ preventScroll: true });
        return;
    }
    overlay.classList.add('hidden');
    if (!wasVisible) return;
    const returnTo = _locationPrompt.returnFocus;
    _locationPrompt.returnFocus = null;
    const active = document.activeElement;
    // Solo se mueve el foco si quedó dentro de la tarjeta (o se perdió): no se le roba a quien ya siguió.
    if (active && active !== document.body && !overlay.contains(active)) return;
    if (returnTo?.isConnected && returnTo.getClientRects().length > 0 && !returnTo.closest('[inert]')) {
        returnTo.focus({ preventScroll: true });
    } else if (typeof focusAppHome === 'function') {
        focusAppHome();
    }
}

function _trapLocationPromptTab(e) {
    const focusables = _getLocationPromptFocusables();
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables.at(-1);
    const modal = _lpEl('modal');
    const active = document.activeElement;
    if (!modal?.contains(active) || active === modal) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
    }
}

// Centra el punto en la parte del mapa que queda libre entre la tarjeta (arriba) y la hoja (abajo).
function _centerMapOnPick(lat, lon, zoom = LOCATION_PROMPT_PICK_ZOOM) {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    try {
        const targetZoom = Math.max(map.getZoom?.() || 0, zoom);
        const bottomInset = (typeof getMapObscuredInsets === 'function' ? getMapObscuredInsets().bottom : 0) || 0;
        let topInset = 0;
        const modal = _lpEl('modal');
        if (modal && _isLocationPromptVisible()) {
            const mapTop = map.getContainer().getBoundingClientRect().top;
            topInset = Math.max(0, modal.getBoundingClientRect().bottom - mapTop);
        }
        const point = map.project(L.latLng(lat, lon), targetZoom).add([0, (bottomInset - topInset) / 2]);
        moveMapTo(map, map.unproject(point, targetZoom), targetZoom, { animate: true, duration: 0.8 });
    } catch (err) {
        console.warn('Location prompt: no se pudo centrar el mapa', err);
    }
}

function _updatePickAccuracyCircle(lat, lon, accuracy) {
    const shouldShow = map && Number.isFinite(accuracy) && accuracy >= 15 && accuracy <= 3000;
    if (!shouldShow) {
        if (_locationPrompt.accuracyCircle) map?.removeLayer(_locationPrompt.accuracyCircle);
        _locationPrompt.accuracyCircle = null;
        return;
    }
    if (_locationPrompt.accuracyCircle) {
        _locationPrompt.accuracyCircle.setLatLng([lat, lon]).setRadius(accuracy);
        return;
    }
    _locationPrompt.accuracyCircle = L.circle([lat, lon], {
        radius: accuracy,
        interactive: false,
        className: 'location-pick-accuracy',
        color: '#6366f1',
        weight: 1,
        opacity: 0.6,
        fillColor: '#6366f1',
        fillOpacity: 0.12
    }).addTo(map);
}

function _placePickMarker(lat, lon, { accuracy = null, manual = false } = {}) {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (_locationPrompt.marker) {
        _locationPrompt.marker.setLatLng([lat, lon]);
    } else {
        const marker = L.marker([lat, lon], {
            draggable: true,
            autoPan: true,
            keyboard: true,
            zIndexOffset: 1000,
            title: 'Tu ubicación: arrastrá para ajustar',
            alt: 'Pin de tu ubicación',
            icon: L.divIcon({
                className: 'location-pick-marker',
                html: '<div class="location-pick-pin"><span class="location-pick-pin-head"></span></div><span class="location-pick-pin-shadow"></span>',
                iconSize: [40, 48],
                iconAnchor: [20, 42]
            })
        }).addTo(map);

        marker.on('dragstart', () => {
            marker.getElement()?.classList.add('is-dragging');
            _cancelPromptGPS();
        });
        marker.on('dragend', () => {
            marker.getElement()?.classList.remove('is-dragging');
            const pos = marker.getLatLng();
            _placePickMarker(pos.lat, pos.lng, { manual: true });
            _setLocationPromptMessage('¡Listo! Si el pin está bien, confirmá tu ubicación.', 'success');
        });
        _locationPrompt.marker = marker;
    }

    _locationPrompt.picked = { lat, lon };
    _locationPrompt.accuracy = Number.isFinite(accuracy) ? accuracy : null;
    if (manual) _locationPrompt.manual = true;
    _updatePickAccuracyCircle(lat, lon, _locationPrompt.accuracy);
    _syncLocationPromptUI();
}

function _removePickMarker() {
    if (_locationPrompt.marker) map?.removeLayer(_locationPrompt.marker);
    if (_locationPrompt.accuracyCircle) map?.removeLayer(_locationPrompt.accuracyCircle);
    _locationPrompt.marker = null;
    _locationPrompt.accuracyCircle = null;
    _locationPrompt.picked = null;
    _locationPrompt.accuracy = null;
}

function _enableMapPick() {
    if (_locationPrompt.mapHandler || !map) return;
    _locationPrompt.mapHandler = (e) => {
        if (!_isLocationPromptVisible()) return;
        _cancelPromptGPS();
        _placePickMarker(e.latlng.lat, e.latlng.lng, { manual: true });
        _setLocationPromptMessage('Marcaste tu ubicación. Podés arrastrar el pin para ajustarla o confirmarla.', 'success');
    };
    map.on('click', _locationPrompt.mapHandler);
}

function _disableMapPick() {
    if (_locationPrompt.mapHandler && map) map.off('click', _locationPrompt.mapHandler);
    _locationPrompt.mapHandler = null;
}

// Invalida el pedido de GPS en curso (su callback se ignora) y libera el botón.
function _cancelPromptGPS() {
    _locationPrompt.gpsToken += 1;
    clearTimeout(_locationPrompt.gpsWatchdog);
    _locationPrompt.gpsWatchdog = null;
    if (typeof _locationPrompt.gpsCancel === 'function') {
        try { _locationPrompt.gpsCancel(); } catch {}
    }
    _locationPrompt.gpsCancel = null;
    if (_locationPrompt.gpsLoading) {
        _locationPrompt.gpsLoading = false;
        _syncLocationPromptUI();
    }
}

function _describeLocationError(err, hasPin) {
    if (err?.insecure) {
        return 'El navegador bloquea el GPS sin HTTPS. Abrí la app por HTTPS o localhost, o marcá tu punto en el mapa.';
    }
    if (hasPin) {
        return err?.code === 1
            ? 'No tenemos permiso para usar el GPS. Podés arrastrar el pin hasta donde estás y confirmar.'
            : 'No pudimos actualizar con el GPS. Podés arrastrar el pin hasta donde estás y confirmar.';
    }
    if (err?.code === 1) return `No tenemos permiso para usar tu ubicación. Activalo en el navegador o ${_lpMapAction(false)} para marcarla.`;
    if (err?.code === 3) return `El GPS está tardando demasiado. Reintentá o ${_lpMapAction(false)} para marcar dónde estás.`;
    return `No pudimos detectar tu ubicación. Verificá que la ubicación del dispositivo esté activa o ${_lpMapAction(false)}.`;
}

function _requestPromptGPS({ auto = false } = {}) {
    if (_locationPrompt.gpsLoading) return; // ya hay uno en curso: el botón no "rebota"
    if (!navigator.geolocation) {
        _locationPrompt.gpsTried = true;
        _setLocationPromptMessage(`Tu dispositivo no permite usar el GPS. ${_lpMapAction()} para marcar dónde estás.`, 'warning');
        _syncLocationPromptUI();
        return;
    }

    const session = _locationPrompt.session;
    const token = ++_locationPrompt.gpsToken;
    _locationPrompt.gpsLoading = true;
    _locationPrompt.gpsTried = true;
    _setLocationPromptMessage(
        auto && _locationPrompt.picked
            ? 'Mostramos tu última ubicación guardada mientras buscamos una más precisa…'
            : `Buscando tu ubicación… También podés ${_lpMapAction(false)}.`,
        'info'
    );
    _syncLocationPromptUI();

    const isCurrent = () => session === _locationPrompt.session && token === _locationPrompt.gpsToken;
    const finish = () => {
        clearTimeout(_locationPrompt.gpsWatchdog);
        _locationPrompt.gpsWatchdog = null;
        _locationPrompt.gpsCancel = null;
        _locationPrompt.gpsLoading = false;
    };

    const getPickZoomForAccuracy = (accuracy) => {
        if (!Number.isFinite(accuracy) || accuracy <= 150) return LOCATION_PROMPT_PICK_ZOOM;
        if (accuracy <= 600) return 15;
        if (accuracy <= LOCATION_GPS_MAX_USABLE_ACCURACY_M) return 14;
        return 13;
    };

    // No movemos el mapa ni ponemos pins en lecturas intermedias: esperamos una única mejor posición.
    const onUpdate = null;

    const onSuccess = (pos) => {
        if (!isCurrent()) return;
        finish();
        const latitude = Number(pos?.coords?.latitude);
        const longitude = Number(pos?.coords?.longitude);
        const accuracy = Number(pos?.coords?.accuracy);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || (auto && _locationPrompt.manual)) {
            _syncLocationPromptUI();
            return;
        }
        if (!_isInsideAmba(latitude, longitude)) {
            _setLocationPromptMessage(
                `Tu dispositivo devolvió una ubicación fuera de AMBA. ${_lpMapAction()} para marcar dónde estás.`,
                'warning'
            );
            _syncLocationPromptUI();
            return;
        }
        const maxAllowed = auto ? LOCATION_GPS_AUTO_MAX_ACCURACY_M : LOCATION_GPS_MAX_USABLE_ACCURACY_M;
        if (Number.isFinite(accuracy) && accuracy > maxAllowed) {
            _setLocationPromptMessage(
                `La señal GPS es muy aproximada (±${_formatLocationAccuracy(accuracy)}). ${_lpMapAction()} para marcar tu esquina exacta.`,
                'warning'
            );
            _syncLocationPromptUI();
            return;
        }
        _locationPrompt.manual = false;
        _placePickMarker(latitude, longitude, { accuracy });
        _centerMapOnPick(latitude, longitude, getPickZoomForAccuracy(accuracy));
        const precise = !Number.isFinite(accuracy) || accuracy <= 180;
        _setLocationPromptMessage(
            precise
                ? '¡Te encontramos! Revisá que el pin esté bien y confirmá.'
                : `Ubicación aproximada (±${_formatLocationAccuracy(accuracy)}). Arrastrá el pin o ${_lpMapAction(false)} para corregirla.`,
            precise ? 'success' : 'warning'
        );
        // Teclado: si el usuario pidió el GPS desde la tarjeta, el siguiente paso natural es confirmar.
        const modal = _lpEl('modal');
        if (!auto && modal?.contains(document.activeElement)) _lpEl('confirm')?.focus({ preventScroll: true });
    };

    const onError = (err) => {
        if (!isCurrent()) return;
        finish();
        if (err?.code !== 1) console.warn('Location prompt GPS error', err);
        _setLocationPromptMessage(_describeLocationError(err, !!_locationPrompt.picked), 'warning');
        _syncLocationPromptUI();
    };

    // El timeout de la API no corre mientras el cartel de permiso está abierto: watchdog propio.
    _locationPrompt.gpsWatchdog = setTimeout(() => {
        if (typeof _locationPrompt.gpsCancel === 'function') {
            try { _locationPrompt.gpsCancel(); } catch {}
        }
        onError({ code: 3 });
    }, LOCATION_PROMPT_GPS_WATCHDOG_MS);

    _locationPrompt.gpsCancel = _watchPrecisePosition({
        timeoutMs: LOCATION_PROMPT_GPS_TIMEOUT_MS,
        refineMs: LOCATION_GPS_REFINE_MS,
        desiredAccuracy: LOCATION_GPS_DESIRED_ACCURACY_M,
        onUpdate,
        onDone: onSuccess,
        onError
    });
}

function _isSheetLayout() {
    return globalThis.matchMedia?.('(max-width: 767px)')?.matches === true;
}

function _openLocationPrompt(mode) {
    const state = _locationPrompt;
    if (!_isLocationPromptVisible()) {
        const active = document.activeElement;
        state.returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
    }

    _cancelPromptGPS();
    state.session += 1;
    state.mode = LOCATION_PROMPT_COPY[mode] ? mode : 'initial';
    state.manual = false;
    state.gpsTried = false;
    _removePickMarker();

    const copy = LOCATION_PROMPT_COPY[state.mode];
    const titleEl = _lpEl('title');
    const subtitleEl = _lpEl('subtitle');
    if (titleEl) titleEl.textContent = copy.title;
    if (subtitleEl) subtitleEl.textContent = copy.subtitle;

    try { if (typeof closeAppMenu === 'function') closeAppMenu(); } catch {}
    try { map?.closePopup?.(); } catch {}

    // Mobile: se baja la hoja para dejar mapa libre donde marcar; al cerrar vuelve como estaba.
    if (_isSheetLayout() && typeof getSheetState === 'function' && typeof setSheetState === 'function') {
        const current = getSheetState();
        if (current && current !== 'peek') {
            state.restoreSheetState = state.restoreSheetState || current;
            setSheetState('peek', { silent: true });
        }
    }

    document.body.classList.add('is-picking-location');
    _enableMapPick();
    _syncLocationPromptUI();
    _showLocationPromptOverlay(true);
    try { createLucideIconsIn(_lpEl('modal')); } catch {}
}

function _cleanupLocationPrompt() {
    const state = _locationPrompt;
    _cancelPromptGPS();
    state.session += 1;
    _disableMapPick();
    _removePickMarker();
    state.manual = false;
    state.gpsTried = false;
    document.body.classList.remove('is-picking-location');
    _syncLocationPromptUI();
    _showLocationPromptOverlay(false);

    const restore = state.restoreSheetState;
    state.restoreSheetState = null;
    if (restore && _isSheetLayout() && typeof getSheetState === 'function' && getSheetState() === 'peek') {
        try { setSheetState(restore, { silent: true }); } catch {}
    }
}

function _settleLocationPrompt(value) {
    const resolve = _locationPrompt.resolve;
    _locationPrompt.resolve = null;
    if (resolve) resolve(value);
}

function locationPromptUseGPS() {
    _requestPromptGPS({ auto: false });
}

function locationPromptConfirm() {
    const picked = _locationPrompt.picked;
    if (!picked) {
        _setLocationPromptMessage(`Primero marcá tu ubicación: usá el GPS o ${_lpMapAction(false)}.`, 'warning');
        return;
    }

    const location = { lat: picked.lat, lon: picked.lon, timestamp: Date.now() };

    // Primero se cierra la tarjeta: aunque algo de lo siguiente falle, nunca queda colgada.
    _cleanupLocationPrompt();

    try {
        globalThis.cache.userLocation = location;
        persistUserLocation(location);
        drawUserMarker(location.lat, location.lon);
        moveMapTo(map, getVisibleMapCenter([location.lat, location.lon], 15), 15, { animate: true, duration: 1.05, easeLinearity: 0.15 });
    } catch (err) {
        console.warn('Location prompt: error aplicando la ubicación', err);
    }

    try { if (typeof announce === 'function') announce('Ubicación confirmada'); } catch {}

    try {
        if (globalThis.nearbyState?.active && typeof refreshNearbyTransport === 'function') {
            Promise.resolve(refreshNearbyTransport({ silent: true })).catch(() => {});
        }
    } catch {}

    _settleLocationPrompt(location);
}

function locationPromptDismiss() {
    _cleanupLocationPrompt();
    _settleLocationPrompt(null);
}

function startRelocateUser() {
    if (globalThis.directionsState?.isOpen && typeof goToDirectionsStep === 'function') {
        goToDirectionsStep('origin');
        if (typeof startDirectionsMapPick === 'function') startDirectionsMapPick('origin');
        return;
    }

    // Ya abierta (p. ej. el prompt inicial): no se reinicia, solo se lleva el foco a la tarjeta.
    if (_isLocationPromptVisible()) {
        _lpEl('modal')?.focus({ preventScroll: true });
        return;
    }

    _openLocationPrompt('relocate');

    const known = getKnownUserLocation();
    if (known && Number.isFinite(known.lat) && Number.isFinite(known.lon)) {
        _placePickMarker(known.lat, known.lon);
        _centerMapOnPick(known.lat, known.lon, 15);
    } else {
        const center = (typeof getVisibleViewCenter === 'function' ? getVisibleViewCenter() : null) || map?.getCenter?.();
        if (center) _placePickMarker(center.lat, center.lng);
    }
    _setLocationPromptMessage(`${_lpMapAction()} o arrastrá el pin hasta tu nueva ubicación, y confirmá.`, 'info');
}

function showLocationPrompt() {
    const knownLocation = getKnownUserLocation();
    if (knownLocation && isLocationCacheFresh(knownLocation)) {
        return locateUser({ skipPromptIfCached: true })
            .catch(() => null)
            .then(() => knownLocation);
    }

    return new Promise((resolve) => {
        // Una promesa anterior sin responder se da por omitida: nunca quedan dos esperando.
        _settleLocationPrompt(null);
        _locationPrompt.resolve = resolve;

        // La tarjeta aparece enseguida (antes se esperaba al GPS y parecía colgada).
        _openLocationPrompt('initial');

        if (knownLocation && Number.isFinite(knownLocation.lat) && Number.isFinite(knownLocation.lon)) {
            _placePickMarker(knownLocation.lat, knownLocation.lon);
            _centerMapOnPick(knownLocation.lat, knownLocation.lon, 15);
        }

        _requestPromptGPS({ auto: true });
    });
}

// Escape equivale a "Omitir por ahora"; Tab queda atrapado dentro de la tarjeta mientras está visible.
globalThis.addEventListener('keydown', (e) => {
    if (!_isLocationPromptVisible()) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        locationPromptDismiss();
    } else if (e.key === 'Tab') {
        _trapLocationPromptTab(e);
    }
});

globalThis.startRelocateUser = startRelocateUser;
globalThis._watchPrecisePosition = _watchPrecisePosition;
globalThis.acquireUserLocationOnce = acquireUserLocationOnce;
globalThis.formatLocationAccuracy = _formatLocationAccuracy;

purgeExpiredStoredUserLocation();
