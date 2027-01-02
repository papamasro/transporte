# AGENTS.md — Guía para agentes de desarrollo (Radar AMBA)

Este documento es la referencia obligatoria para cualquier agente o asistente que trabaje sobre **Radar AMBA**. Seguí estas reglas al pie de la letra en cada tarea.

---

## 1. Regla de oro: preguntar antes de implementar

- **Nunca asumas requisitos ambiguos.** Antes de escribir o modificar código en una funcionalidad nueva, cambio de UX, refactor o decisión de arquitectura, **hacé todas las preguntas necesarias al usuario y sacate todas las dudas**.
- Confirmá siempre que haya ambigüedad:
  - Alcance exacto y qué queda fuera.
  - Comportamiento esperado en **desktop y mobile** (y qué pasa en casos borde: sin permisos, offline, datos incompletos, error de red).
  - Si el cambio afecta solo al frontend o también al Worker (`worker/`), D1, KV o variables de entorno.
- Cuando haya más de una alternativa razonable, explicá brevemente las opciones con sus pros/contras, recomendá una y esperá confirmación antes de implementar.
- Excepción: correcciones triviales, evidentes y sin ambigüedad que el usuario pidió explícitamente ejecutar directo.

---

## 2. Resumen del proyecto

**Radar AMBA** es una PWA estática de transporte en tiempo real para el Área Metropolitana de Buenos Aires (AMBA), publicada en GitHub Pages (`https://papamasro.github.io/transporte/`).

Funcionalidades principales:
- **Colectivos en vivo**: posiciones en mapa con animación interpolada, clustering, búsqueda por línea y overlay de recorridos/paradas (desde JSON estáticos o Worker).
- **Subte**: líneas, estaciones, pronóstico GTFS y alertas de servicio.
- **Trenes (SOFSE)**: líneas, estaciones, formaciones en vivo y arribos por estación/línea.
- **EcoBici**: estaciones (info + disponibilidad en vivo) y red de ciclovías.
- **Cómo llegar (planificador multimodal)**: caminata, colectivo (directo y combinaciones vía D1), subte, tren y bici, con geocodificación híbrida (USIG + Photon + Nominatim), tiempos estimados y compartición por link/WhatsApp.
- **Cerca / Guardados / Alertas**: transporte cercano a la ubicación del usuario, favoritos en `localStorage`, alertas de servicio y tema claro/oscuro.

---

## 3. Stack y tecnologías

### Frontend (PWA estática, sin bundler)
- **Lenguajes**: HTML5, CSS y JavaScript vanilla en **ES Modules** (`type="module"` con único entrypoint en `js/main.js`).
- **Mapa e íconos**: **Leaflet 1.9.4** y **Lucide 0.321.0** self-hosted en `assets/vendor/`.
- **Estilos**: **Tailwind CSS v3.4.17** precompilado localmente (`assets/styles/tailwind.input.css` → `assets/styles/tailwind.css`) + `assets/styles/main.css` compilado por `scripts/build-styles.mjs`. Fuentes autoalojadas en `assets/fonts/` (prohibido agregar Google Fonts o CDNs externos).
- **PWA**: `manifest.webmanifest`, `sw.js` y `js/app/sw-updater.js`. El hook `pre-commit` auto-incrementa `CACHE_VERSION` y `appVersion` vía `scripts/bump-cache-version.mjs`.

### Backend (`worker/`)
- **Plataforma**: **Cloudflare Workers** (`transporte-be`, Wrangler v4, `worker/wrangler.toml`).
- **Datos**:
  - **Cloudflare D1** (`MY_FEED` / `transporte-feed`): tablas GTFS de paradas, viajes y recorridos para el planificador.
  - **Cloudflare KV** (`MY_REDIS`): datasets estáticos/cacheados (`subte-lines`, `subte-stations`, `train-lines`, `train-stations`, etc.).
  - **Cloudflare Cache**: habilitado en `wrangler.toml` para respuestas con `Cache-Control`.
- **Fuentes externas**: API GCBA (colectivos, subte, Ecobici), SOFSE (trenes), Photon/Nominatim/USIG (búsqueda de lugares).

### Testing, Scripts y CI
- **Unit tests (front)**: `node:test` (`tests/unit/**/*.test.mjs`), Node >= 20.
- **Unit tests (worker)**: `node worker/test/unit.mjs` (sin requerir Wrangler).
- **E2E tests**: **Playwright** (Chromium en proyectos `desktop` 1440×900 y `mobile` 390×844 táctil) contra `tests/server.mjs` con todo el backend y tiles mockeados en `tests/fixtures/` (cero requests reales a internet).
- **ETL / Datos**: scripts en Python (`scripts/build-static-routes.py`, `scripts/loadBusSQL.py`).
- **CI y Git Hooks**: `.github/workflows/ci.yml` y `.githooks/{pre-commit,pre-push}` ejecutan `scripts/run-all-checks.mjs`.

---

## 4. Estructura del repositorio

```text
.
├── index.html                  # Documento principal
├── sw.js                       # Service Worker (caché PWA)
├── manifest.webmanifest        # Manifiesto PWA
├── tailwind.config.js          # Configuración Tailwind v3
├── js/
│   ├── main.js                 # Entrypoint único ESM (define orden de carga)
│   ├── app/                    # Núcleo: config, store, bootstrap, services, location, ui, polling, url-state, sw-updater, feature-flags
│   ├── shared/                 # Utilidades puras: geo.js, format.js, device.js, utils.js
│   └── features/               # Módulos funcionales: directions/, nearby/, markers/, subte.js, alerts.js, search.js, favorites.js, bus-animation.js
├── assets/
│   ├── styles/                 # tailwind.input.css, tailwind.css (generado), main.css (generado)
│   ├── vendor/                 # Leaflet y Lucide self-hosted
│   ├── fonts/                  # Fuentes autoalojadas
│   └── icons/                  # Íconos PWA y maskable
├── worker/                     # Backend Cloudflare Worker (index.js, wrangler.toml, migrations/, test/)
├── scripts/                    # Checks, build de CSS/config, auto-bump SW, ETL Python, pipeline IA
├── tests/
│   ├── unit/                   # Tests unitarios del front (node:test)
│   ├── e2e/                    # Tests E2E Playwright (desktop + mobile)
│   └── fixtures/               # Mocks de backend y datos sintéticos
└── tickets/                    # Historial y backlog de tickets del proyecto
```

---

## 5. Cobertura de tests y verificación obligatoria (Coverage)

**Todo desarrollo o corrección debe tener cobertura de tests.** No se considera terminada una tarea sin tests que validen el cambio:

1. **Tests unitarios obligatorios**:
   - Toda lógica pura, cálculo, normalización, geolocalización, ruteo, scoring, búsqueda o formateo en el front debe cubrirse en `tests/unit/*.test.mjs`.
   - Todo cambio en endpoints, parsers o queries del Worker debe cubrirse en `worker/test/unit.mjs`.
   - Cubrir siempre: **caso feliz, casos borde (valores nulos/inválidos/vacíos/timeout) y regresión del bug corregido**.
2. **Tests E2E obligatorios para cambios de UI o flujos**:
   - Cualquier cambio visible en mapa, paneles, búsqueda, ubicación, Cómo llegar o responsive debe tener cobertura en `tests/e2e/*.spec.mjs` (verificando tanto `desktop` como `mobile` cuando corresponda).
   - Los tests E2E deben usar mocks/fixtures locales y **nunca** depender de internet real.
3. **Verificación antes de dar por cerrada la tarea**:
   - Correr los tests afectados durante el desarrollo y, antes de cerrar cambios grandes o commitear, correr la suite completa:
     ```bash
     npm run check:all      # Corre los 5 pasos del CI: build:css + diff, node --check, test:unit, test:worker, test:e2e
     ```
   - Comandos individuales:
     ```bash
     npm run build:css      # Obligatorio si se agregan/modifican clases Tailwind o estilos
     npm run test:unit      # node --test "tests/unit/**/*.test.mjs"
     npm run test:worker    # Tests unitarios del Worker
     npm run test:e2e       # Playwright desktop + mobile
     ```
   - En **Windows PowerShell** con ExecutionPolicy restringida, invocar `npm.cmd`, `npx.cmd` o `node` directamente.
   - **Nunca** usar `SKIP_HOOKS=1` para esquivar tests rotos ni entregar cambios con errores de sintaxis, CSS desactualizado o tests fallando.

---

## 6. Buenas prácticas de programación y convenciones

### Diseño y calidad de código
- **Responsabilidad única y modularidad**: funciones cortas, claras y enfocadas; extraer helpers reutilizables en `js/shared/` o en el submódulo correspondiente en lugar de duplicar lógica.
- **Sin código muerto**: no dejar variables, imports, funciones, logs de debug (`console.log`) ni comentarios obsoletos.
- **Manejo explícito de errores**: manejar rechazos de promesas, timeouts de red, respuestas vacías y permisos denegados con fallbacks claros y sin romper la UI.
- **Inmutabilidad y efectos secundarios controlados**: evitar mutar datos compartidos en caché (como redes de ciclovías o arrays de rutas) entre búsquedas consecutivas.
- **Configuración centralizada**: no hardcodear URLs, endpoints, TTLs ni intervalos de polling; definirlos en `js/app/config.js` (y secretos/vars en `.env.example` / `worker/.dev.vars.example`).

### Arquitectura del front (ES Modules y Tailwind)
- Si creás un módulo nuevo en `js/`, registralo explícitamente en `js/main.js` respetando el orden de dependencias y verificá que pase `tests/unit/esm-modules.test.mjs`.
- **Tailwind CSS**: escribir siempre clases completas y literales (nunca `` `bg-${color}-500` ``). Si necesitás clases dinámicas, agregarlas al `safelist` de `tailwind.config.js`. Correr `npm run build:css` y commitear `assets/styles/tailwind.css` y `assets/styles/main.css`.
- No agregar dependencias externas por CDN ni scripts/fuentes de terceros (hay tests E2E que lo bloquean).

### Seguridad y privacidad
- **XSS**: escapar todo texto dinámico insertado en HTML con `escapeHtml(...)` y validar colores con `safeCssColor(...)`.
- **Secretos**: nunca commitear `.env`, `worker/.dev.vars`, tokens ni claves de API.
- **Privacidad de ubicación y analytics**:
  - No persistir lecturas GPS imprecisas en `localStorage` como ubicación exacta.
  - Respetar el flujo de consentimiento (`js/app/consent.js`): no cargar analytics sin aceptación explícita.

### UX, Mobile, Accesibilidad y Performance
- Pensar siempre **mobile-first** y probar en viewport móvil (390×844) y escritorio (1440×900).
- Mantener el arranque limpio estilo Google Maps: no tapar el mapa con modales bloqueantes al entrar.
- Respetar `prefersReducedMotion()` para animaciones de mapa y UI.
- **Accesibilidad y temas**: todo control interactivo nuevo debe tener `aria-label` o texto visible, soporte de teclado (`Tab` y `Escape` en modales/paneles, focus trap donde corresponda) y contraste correcto tanto en **modo claro** como en **modo oscuro**.
- Cuidar el consumo de red y la cuota de Cloudflare Workers/D1/KV: mantener polling solo cuando la capa está activa y la pestaña está visible.

### Mapa (Leaflet) y PWA (`sw.js`)
- No recrear capas ni marcadores en cada `moveend` sin debounce (usar `scheduleRenderMarkers`).
- **Nunca robarle la cámara al usuario**: cualquier centrado automático (GPS, refrescos, etc.) debe cancelarse si el usuario ya interactuó con el mapa o tiene un panel abierto (`Cómo llegar`, `Cerca`).
- Respetar `busMinZoom` y el clustering de paradas/colectivos para mantener buen rendimiento en celulares de gama media/baja.
- Si agregás un archivo estático nuevo (JS, CSS, fuente, ícono) necesario offline, revisá si corresponde sumarlo al precache de `sw.js` (el hook `pre-commit` actualiza `CACHE_VERSION` automáticamente).

### Backend (`worker/`), D1 y KV
- Al cambiar el esquema de D1, crear siempre una **migración nueva** en `worker/migrations/` (no editar migraciones ya aplicadas).
- Si se recargan datos GTFS en D1, incrementar `GTFS_VERSION` en `worker/wrangler.toml` para invalidar la caché interna.
- Respetar `Cache-Control`, rate limiting y `ALLOWED_ORIGINS` para cuidar la cuota gratuita de Cloudflare.
- Aclarar siempre al usuario cuando un cambio en `worker/` requiere `wrangler deploy` aparte del `git push` de GitHub Pages (recordando que `wrangler deploy` sincroniza los bindings/vars definidos en `worker/wrangler.toml`).

### Contexto vivo (`tickets/`, `TODO.md` y documentación)
- Antes de encarar refactors o cambios grandes, revisar `tickets/` (en especial `tickets/TICKET-016-detalles-conocidos.md`) y `TODO.md` para no chocar con decisiones o limitaciones ya documentadas.
- Si un cambio modifica endpoints, variables de entorno o arquitectura, actualizar `README.md` y `.env.example` / `worker/.dev.vars.example` en el mismo cambio.

### Idioma, Git y Deploy
- **Idioma**: textos visibles de la UI en español (rioplatense claro y conciso, coherente con el resto de la app); mensajes de commit en español siguiendo formato convencional (`feat(scope): ...`, `fix(scope): ...`, `refactor(scope): ...`, `test(scope): ...`, `chore(scope): ...`).
- **Deploy y Git**: no ejecutar `git push`, `wrangler deploy` ni operaciones destructivas de git sin autorización explícita del usuario.

---

## 7. Qué NO hacer (Anti-patrones prohibidos)

- No instalar paquetes npm ni agregar librerías/CDNs externos sin consultar antes al usuario.
- No editar archivos dentro de `assets/vendor/`.
- No usar `window.alert()`, `confirm()` ni `prompt()` nativos (usar `showToast` o los modales propios de la app).
- No deshabilitar, saltear ni debilitar tests existentes para "hacer pasar" el CI.
- No romper la compatibilidad con `loadScripts` en `tests/unit/` ni el orden de imports en `js/main.js`.
- No dejar `console.log` de debug, código comentado ni archivos temporales en el repositorio.

---

## 8. Checklist de "Terminado" (Definition of Done)

Antes de dar por finalizada cualquier tarea, verificar:
- [ ] Todas las dudas de alcance y UX fueron aclaradas con el usuario antes de implementar.
- [ ] El código es modular, limpio, seguro (sin XSS ni secretos expuestos) y usa `js/app/config.js` para configuración.
- [ ] Si se agregaron/cambiaron clases o estilos, se corrió `npm run build:css` y el CSS compilado quedó actualizado.
- [ ] Si se tocó `js/` o `sw.js`, pasan `node --check` y `tests/unit/esm-modules.test.mjs`.
- [ ] Se agregaron o actualizaron tests (unitarios y/o E2E) cubriendo caso feliz, casos borde y regresión.
- [ ] Los tests ejecutados (o `npm run check:all`) pasaron en verde en desktop y mobile.
- [ ] La documentación (`README.md`, `.env.example`, etc.) está al día si cambió algún endpoint o configuración.
