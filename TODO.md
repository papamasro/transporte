# TODO — Radar AMBA

## Base de datos D1 (`transporte-feed`) — Tablas compactas (reducción 10x–20x de `rows_read`)

El Worker (`049d8723`) ya está desplegado y detecta automáticamente estas tablas apenas existan (no hace falta volver a desplegar el Worker después de correr el script).

Se divide en 2 días UTC para respetar el límite gratuito de Cloudflare D1 (**100.000 escrituras/día** y **5.000.000 lecturas/día**, reinicio a las **00:00 UTC / 21:00 hs Argentina**).

- [ ] **Etapa 1** — Correr después de las **21:00 hs AR** (`00:00 UTC`): crea índices faltantes (`routes`/`trips`), `shape_geoms` y `canonical_trip_stops` (~24k escrituras, ~900k lecturas).
  ```powershell
  cd worker
  node scripts/optimize-d1.mjs --stage=1 --remote
  ```
- [ ] **Etapa 2** — Correr al **día siguiente después de las 21:00 hs AR**: crea `canonical_stop_times` (`WITHOUT ROWID`, 1 trip canónico por `shape_id`, ~80k escrituras, ~160k lecturas).
  ```powershell
  cd worker
  node scripts/optimize-d1.mjs --stage=2 --remote
  ```
- [ ] **Verificación post-aplicación**: confirmar tablas creadas y baja de `X-D1-Rows-Read` en un miss real.
  ```powershell
  cd worker
  node node_modules/wrangler/bin/wrangler.js d1 info transporte-feed
  ```
