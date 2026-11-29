import {guardReprojection} from '../layers/reprojection-budget.js?v=contour-bands'
import {RefreshableTileSource} from './refreshable-tile-source.js?v=queued-reprojection-v1'

// Shared source integration for XYZ and WMTS; the manager owns the atlas and
// source-tile assembler, while the guard bounds each ReprojTile stitch.
// Reprojected tiles are refreshable: when an assembled source tile refines
// (detail imagery arrives), the target tile is redrawn through the manager's
// cooperative refresh queue rather than synchronously in the load callback.
export function ZoomBandSource(Base){
 return class extends RefreshableTileSource(Base) {
  constructor(options){super(options);guardReprojection(this)}
  configureZoomBands(manager){manager.addSource(this)}
 }
}
