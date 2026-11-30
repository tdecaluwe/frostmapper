// Definitions identifying the two sides of a contour atlas (cache keys and
// worker validation). Projections come from PROJECTION_STRINGS; geographic
// coordinates and the ellipsoid itself (ground, see scale-field.js) are
// added here. No imports: shared by the main thread and the atlas worker.
export const GROUND='ground'
const EXTRA={'EPSG:4326':'+proj=longlat +datum=WGS84 +no_defs',[GROUND]:'ground:wgs84-ecef-area'}
export function atlasDefinition(strings,code){return strings[code]??EXTRA[code]}

// Atlas format revision: part of the cache key and of the prebuilt files'
// URLs, so a change rebuilds (or refetches) every atlas.
export const ATLAS_VERSION='v14'

// Atlases shipped with the app (data/atlases, built by tools/build-atlases.mjs):
// every view the band tiles plan for, with Web Mercator sources. Others are
// built in the worker on first use.
export const PREBUILT=[
 ['FROST:TRIPTYCHIAL','EPSG:3857','target',4],
 ['EPSG:3031','EPSG:3857','target',4],
 ['EPSG:3035','EPSG:3857','target',4]
]
export function prebuiltFile(targetCode,sourceCode,coordinateProjection,steps){
 if(!PREBUILT.some(([t,s,c,n])=>t===targetCode&&s===sourceCode&&c===coordinateProjection&&n===steps))return null
 return `${[targetCode,sourceCode,coordinateProjection].map(part=>part.replace(/[^A-Za-z0-9]+/g,'-')).join('_')}_steps${steps}.json`
}
