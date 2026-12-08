import { normalizeText, getBaseStopId, isSuspiciousTripRealtime } from '../shared/utils.js';

        function buildSubteForecastIndex(forecastData) {
            const byBaseStop = {};
            const byName = {};
            const headerTs = forecastData?.Header?.timestamp || 0;

            (forecastData?.Entity || []).forEach(entity => {
                const linea = entity?.Linea;
                if (!linea) return;
                if (isSuspiciousTripRealtime(linea.Estaciones || [], headerTs)) return;

                const routeId = linea.Route_Id || 'Subte';
                const routeShort = routeId.replace('Linea', '');
                const tripId = linea.Trip_Id || '-';
                const directionId = Number(linea.Direction_ID);
                const destination = (linea.Estaciones || []).slice(-1)[0]?.stop_name || '-';

                (linea.Estaciones || []).forEach(est => {
                    const delay = Number(est.arrival?.delay) || 0;
                    const departureDelay = Number(est.departure?.delay) || 0;
                    let arrivalTime = Number(est.arrival?.time) || 0;
                    // En forecastGTFS de GCBA `arrival.delay` son los segundos hasta el próximo tren
                    // (y normalmente `arrival.time === headerTs + delay`). Si algún registro trae el
                    // tiempo base sin sumar el offset, se suma acá para evitar mostrar la hora actual.
                    if (headerTs > 0 && delay > 0 && (arrivalTime === 0 || arrivalTime === headerTs)) {
                        arrivalTime = headerTs + delay;
                    }

                    const row = {
                        routeId,
                        routeShort,
                        tripId,
                        directionId,
                        destination,
                        stopId: est.stop_id,
                        stopName: est.stop_name,
                        arrivalTime,
                        delay,
                        headerTs,
                        isAtPlatform: delay === 0 && departureDelay > 0
                    };

                    const baseStopId = getBaseStopId(row.stopId);
                    if (!byBaseStop[baseStopId]) byBaseStop[baseStopId] = [];
                    byBaseStop[baseStopId].push(row);

                    const normalizedName = normalizeText(row.stopName);
                    if (!byName[normalizedName]) byName[normalizedName] = [];
                    byName[normalizedName].push(row);
                });
            });

            Object.values(byBaseStop).forEach(list => list.sort((a, b) => a.arrivalTime - b.arrivalTime));
            Object.values(byName).forEach(list => list.sort((a, b) => a.arrivalTime - b.arrivalTime));

            globalThis.cache.subteForecastByBaseStop = byBaseStop;
            globalThis.cache.subteForecastByName = byName;
        }

        function getSubteStationForecast(station) {
            const byBaseStop = globalThis.cache.subteForecastByBaseStop[getBaseStopId(station.id)] || [];
            const byName = byBaseStop.length === 0
                ? (globalThis.cache.subteForecastByName[normalizeText(station.name)] || [])
                : [];

            // Las filas de un stop_id siempre están en byBaseStop de su id base: no hace falta otro índice.
            return [...byBaseStop, ...byName]
                .filter(item => item.routeId === station.routeId)
                .sort((a, b) => a.arrivalTime - b.arrivalTime);
        }

Object.assign(globalThis, { buildSubteForecastIndex, getSubteStationForecast });
export { buildSubteForecastIndex, getSubteStationForecast };
