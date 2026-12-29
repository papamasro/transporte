// Archivo generado por `npm run build:config` a partir de `.env` / variables de entorno.
// No editar manualmente si usás `.env`: corré `npm run build:config` tras cambiar variables.
(() => {
    const existing = (globalThis.APP_CONFIG && typeof globalThis.APP_CONFIG === 'object')
        ? globalThis.APP_CONFIG
        : {};
    const existingDirections = (existing.DIRECTIONS && typeof existing.DIRECTIONS === 'object')
        ? existing.DIRECTIONS
        : {};
    globalThis.APP_CONFIG = {
        ...existing,
        DIRECTIONS: {
            ...existingDirections,
            ...{}
        }
    };
})();

export {};
