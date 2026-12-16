# TODO — Radar AMBA

## Base de datos D1 (`transporte-feed`) — Tablas compactas (reducción 10x–20x de `rows_read`)

El Worker (`049d8723`) ya está desplegado y detecta automáticamente estas tablas apenas existan (no hace falta volver a desplegar el Worker después de correr el script).

Se divide en 2 días UTC para respetar el límite gratuito de Cloudflare D1 (**100.000 escrituras/día** y **5.000.000 lecturas/día**, reinicio a las **00:00 UTC / 21:00 hs Argentina**).

- [x] **Etapa 1** *(aplicada 2026-12-15)* — `shape_geoms` (2.095 filas) y `canonical_trip_stops` (2.095 filas). En producción: `/info-trayecto` bajó a **2 filas leídas**, `/buscar-linea` bajó de ~21.500+ a **16–64 filas**.
- [x] **Etapa 1b** *(aplicada 2026-12-15)* — `route_catalog` (`WITHOUT ROWID`, 2.095 filas): baja la carga fría del catálogo en el Worker de 28.688 filas a **2.095 filas** (-92,7 %) y habilita 100 % HIT en `canonical_trip_stops`.
- [x] **Etapa 2a** *(aplicada 2026-12-15)* — 1ª mitad (`75.134` filas de `1.048` trips canónicos) cargada en `canonical_stop_times_staging` (`WITHOUT ROWID`), sin afectar producción.
- [ ] **Etapa 2b** — Correr **mañana 2026-12-16 después de las 21:00 hs AR** (`00:00 UTC`): carga la 2ª mitad (`~73.689` filas de `1.047` trips) y hace el swap atómico `canonical_stop_times_staging` → `canonical_stop_times`.
  ```powershell
  cd worker
  node scripts/optimize-d1.mjs --stage=2b --remote
  ```
- [ ] **Verificación post-aplicación**: confirmar `canonical_stop_times` activa y baja de `X-D1-Rows-Read` en `/planificar-colectivo` y `/paradas-cercanas`.
  ```powershell
  cd worker
  node node_modules/wrangler/bin/wrangler.js d1 info transporte-feed
  ```
