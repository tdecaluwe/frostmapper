/**
 * Identifies the two sides of a contour atlas, for cache keys and worker
 * validation. Projection definitions are PROJ strings supplied by the
 * caller; geographic coordinates and the ellipsoid itself (ground, see
 * DistortionField) are added here.
 */
export class AtlasDefinition {
  /** The code of the ellipsoid as an atlas side: an atlas of ground scale. */
  static GROUND = 'ground'

  /** Atlas format revision: part of the cache key, so a change rebuilds every cached atlas. */
  static VERSION = 'v16'

  /** The highest source zoom an atlas covers. */
  static MAX_SOURCE_ZOOM = 20

  static #extra = {
    'EPSG:4326': '+proj=longlat +datum=WGS84 +no_defs',
    [AtlasDefinition.GROUND]: 'ground:wgs84-ecef-area',
  }

  /** The definition of `code`: its PROJ string from `strings`, or a built-in one. */
  static of(strings, code) {
    return strings[code] ?? AtlasDefinition.#extra[code]
  }
}
