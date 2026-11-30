// Definitions identifying the two sides of a contour atlas (cache keys and
// worker validation). Projections come from PROJECTION_STRINGS; geographic
// coordinates and the ellipsoid itself (ground, see scale-field.js) are
// added here. No imports: shared by the main thread and the atlas worker.
export const GROUND='ground'
const EXTRA={'EPSG:4326':'+proj=longlat +datum=WGS84 +no_defs',[GROUND]:'ground:wgs84-ecef-area'}
export function atlasDefinition(strings,code){return strings[code]??EXTRA[code]}

// Atlas format revision: part of the cache key, so a change rebuilds every
// cached atlas.
export const ATLAS_VERSION='v14'
