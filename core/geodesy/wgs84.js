/** The WGS84 ellipsoid: the geographic frame of every supported projection. */
export class Wgs84 {
  /** Semi-major axis, metres. */
  static A = 6378137

  /** First eccentricity squared. */
  static E2 = 6.69437999014e-3

  /** Earth-centred, earth-fixed coordinates (metres) of a [lon, lat] in degrees. */
  static ecef(lonLat) {
    const lon = lonLat[0] * Math.PI / 180, lat = lonLat[1] * Math.PI / 180
    const s = Math.sin(lat), c = Math.cos(lat), n = Wgs84.A / Math.sqrt(1 - Wgs84.E2 * s * s)
    return [n * c * Math.cos(lon), n * c * Math.sin(lon), n * (1 - Wgs84.E2) * s]
  }
}
