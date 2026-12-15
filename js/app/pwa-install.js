// Detección de entorno, prompt nativo y modal guiado de instalación PWA.
let deferredInstallPrompt = null;
let installPromptEventsBound = false;
let installGuideTriggerEl = null;
let installGuideKeyHandler = null;
let installGuideBackdropBound = false;

const INSTALL_BANNER_DISMISS_KEY = 'radaramba.install-banner-dismissed-at';
const INSTALL_BANNER_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000; // 14 días

function isInstallBannerDismissed() {
    try {
        const raw = globalThis.localStorage?.getItem(INSTALL_BANNER_DISMISS_KEY);
        const ts = Number(raw);
        if (!Number.isFinite(ts) || ts <= 0) return false;
        return (Date.now() - ts) < INSTALL_BANNER_COOLDOWN_MS;
    } catch {
        return false;
    }
}

function dismissInstallBanner() {
    try {
        globalThis.localStorage?.setItem(INSTALL_BANNER_DISMISS_KEY, String(Date.now()));
    } catch {}
    const banner = document.getElementById('install-banner');
    if (banner) banner.hidden = true;
}

function updateInstallBanner(env = detectInstallEnvironment()) {
    const banner = document.getElementById('install-banner');
    if (!banner) return;

    const isSupportedOrigin = globalThis.location?.protocol === 'http:' || globalThis.location?.protocol === 'https:';
    const shouldShow = isSupportedOrigin
        && !env.isStandalone
        && !isInstallBannerDismissed()
        && (env.platform === 'ios' || env.platform === 'android' || !!deferredInstallPrompt);

    banner.hidden = !shouldShow;
    if (!shouldShow) return;

    const titleEl = document.getElementById('install-banner-title');
    const subEl = document.getElementById('install-banner-sub');
    const ctaEl = document.getElementById('install-banner-cta');
    if (env.platform === 'ios') {
        if (titleEl) titleEl.textContent = 'Instalá la app en iPhone';
        if (subEl) subEl.textContent = env.inApp ? 'Abrilo en Safari para instalar' : 'Sin App Store · en 2 toques';
        if (ctaEl) ctaEl.textContent = 'Ver cómo';
    } else {
        if (titleEl) titleEl.textContent = 'Instalá Radar AMBA';
        if (subEl) subEl.textContent = 'Acceso rápido como app';
        if (ctaEl) ctaEl.textContent = 'Instalar';
    }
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
const IOS_COMPASS_ICON_SVG = '<span class="ig-inline-icon" aria-label="Safari"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg></span>';
const DOTS_V_ICON = '<span class="ig-inline-icon" aria-label="Menú tres puntos">⋮</span>';
const DOTS_H_ICON = '<span class="ig-inline-icon" aria-label="Más opciones">•••</span>';
const MENU_LINES_ICON = '<span class="ig-inline-icon" aria-label="Menú">≡</span>';
const DOWNLOAD_ICON = '<span class="ig-inline-icon" aria-label="Descargar">↓</span>';

const IOS_SAFARI_BAR_VISUAL = `
<div class="ig-safari-mock" aria-hidden="true">
    <div class="ig-safari-bar">
        <span class="ig-safari-glyph">‹</span>
        <span class="ig-safari-glyph">›</span>
        <span class="ig-safari-share-target">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>
        </span>
        <span class="ig-safari-glyph">Aa</span>
        <span class="ig-safari-glyph">•••</span>
    </div>
    <div class="ig-safari-caption">Tocá <strong>Compartir</strong> en la barra inferior de Safari (o <strong>•••</strong> en iOS 26) y elegí <strong>＋ Agregar a pantalla de inicio</strong></div>
</div>`;

const IOS_TROUBLESHOOT_ITEMS = [
    `<strong>¿Abriste el link desde WhatsApp, Instagram o Mail?</strong> Aunque se parezca a Safari, Apple oculta la instalación ahí. Tocá la brújula de Safari ${IOS_COMPASS_ICON_SVG} abajo a la derecha, o tocá <strong>“Copiar enlace”</strong> acá abajo y pegalo en Safari.`,
    `<strong>¿Tenés iOS 26 y no ves el ícono de Compartir?</strong> En la barra compacta nueva está adentro de ${DOTS_H_ICON} abajo a la derecha → <strong>Compartir</strong> → <strong>“Ver más”</strong> → <strong>“Agregar a pantalla de inicio”</strong>.`,
    '<strong>¿Seguís sin verlo?</strong> Deslizá bien hacia abajo en la hoja de Compartir (o tocá “Editar acciones”) y verificá no estar en <strong>Navegación privada</strong>.'
];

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
                troubleshoot: IOS_TROUBLESHOOT_ITEMS,
                note: 'Si en tu versión de Chrome no aparece la opción, tocá “Copiar enlace” abajo y abrilo en Safari.',
                showCopyLink: true
            };
        }

        if (env.browser === 'safari') {
            return {
                title: 'Instalar Radar AMBA',
                subtitle: 'iPhone / iPad · Safari',
                callout: 'En iPhone no se baja desde el App Store: se agrega directo desde Safari y queda como una app más.',
                calloutTone: 'info',
                visualHtml: IOS_SAFARI_BAR_VISUAL,
                steps: [
                    {
                        html: `Tocá el botón <strong>Compartir</strong> ${IOS_SHARE_ICON_SVG} en la <strong>barra inferior de Safari</strong>.`,
                        hint: `Si tu barra es compacta (iOS 26), tocá ${DOTS_H_ICON} abajo a la derecha → Compartir. No uses el “Compartir” de adentro de Radar AMBA.`
                    },
                    {
                        html: '<strong>Deslizá hacia abajo</strong> en la lista que se abre y tocá <strong>“Agregar a pantalla de inicio”</strong>.',
                        hint: 'No aparece arriba de todo: hay que bajar (o tocar “Ver más”). También puede decir “Añadir a la pantalla de inicio” o “Add to Home Screen”.'
                    },
                    {
                        html: 'Tocá <strong>“Agregar”</strong> arriba a la derecha. ¡Listo! Te queda como app en tu inicio.',
                        hint: ''
                    }
                ],
                troubleshoot: IOS_TROUBLESHOOT_ITEMS,
                note: '',
                showCopyLink: true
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
    const visualEl = document.getElementById('install-guide-visual');
    const stepsEl = document.getElementById('install-guide-steps');
    const troubleshootEl = document.getElementById('install-guide-troubleshoot');
    const troubleshootListEl = document.getElementById('install-guide-troubleshoot-list');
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
    if (visualEl) {
        if (guide.visualHtml) {
            visualEl.innerHTML = guide.visualHtml;
            visualEl.hidden = false;
        } else {
            visualEl.innerHTML = '';
            visualEl.hidden = true;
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
    if (troubleshootEl && troubleshootListEl) {
        const items = Array.isArray(guide.troubleshoot) ? guide.troubleshoot : [];
        if (items.length > 0) {
            troubleshootListEl.innerHTML = items.map(html => `<li>${html}</li>`).join('');
            troubleshootEl.open = false;
            troubleshootEl.hidden = false;
        } else {
            troubleshootListEl.innerHTML = '';
            troubleshootEl.hidden = true;
        }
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
        updateInstallBanner();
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
        updateInstallBanner();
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
    updateInstallBanner(env);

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

Object.assign(globalThis, { setInstallButtonState, updateInstallBanner, dismissInstallBanner, isInstallBannerDismissed, isIosDevice, isStandaloneApp, detectInstallEnvironment, buildInstallGuide, openInstallGuide, closeInstallGuide, copyInstallGuideUrl, bindEarlyInstallEvents, setupInstallPrompt, installApp, IN_APP_BROWSER_RULES, IOS_SHARE_ICON_SVG, IOS_COMPASS_ICON_SVG, DOTS_V_ICON, DOTS_H_ICON, MENU_LINES_ICON, DOWNLOAD_ICON });
export { setInstallButtonState, updateInstallBanner, dismissInstallBanner, isInstallBannerDismissed, isIosDevice, isStandaloneApp, detectInstallEnvironment, buildInstallGuide, openInstallGuide, closeInstallGuide, copyInstallGuideUrl, bindEarlyInstallEvents, setupInstallPrompt, installApp, IN_APP_BROWSER_RULES, IOS_SHARE_ICON_SVG, IOS_COMPASS_ICON_SVG, DOTS_V_ICON, DOTS_H_ICON, MENU_LINES_ICON, DOWNLOAD_ICON };
