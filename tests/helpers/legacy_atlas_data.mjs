import {BezierPath} from '../../core/bezier_path.js'

/**
 * ContourAtlas data (format 4: continuous BezierPath points) in the layout of
 * the engines it replaces (format 3: one 8-number array per curve, with the
 * orientation per path and per curve), for comparison with them.
 */
export class LegacyAtlasData {
  static of(data) {
    return {
      ...data, version: 3,
      paths: data.paths.map(({step, closed, quality, periodic, points}) => {
        const path = new BezierPath(points), curves = Array.from({length: path.count}, (_, i) => path.curve(i))
        return {step, closed, quality, orientation: 'high-left', periodic, orientations: curves.map(() => true), curves}
      }),
    }
  }
}
