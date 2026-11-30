import {guardReprojection} from '../layers/reprojection-budget.js?v=band-default-v1'
import {RefreshableTileSource} from './refreshable-tile-source.js?v=band-atlas-v1'

// Shared source integration for XYZ and WMTS; the manager (contour-
// reprojection.js) owns the atlas and builds band tiles, while the guard
// bounds each reprojection's stitch. Reprojected tiles are refreshable: when
// a source tile changes after the first reprojection, the target tile is
// redrawn through the manager's cooperative refresh queue rather than
// synchronously in the load callback.
export function ZoomBandSource(Base){
 return class extends RefreshableTileSource(Base) {
  constructor(options){super(options);guardReprojection(this)}
  configureZoomBands(manager){manager.addSource(this)}
 }
}
