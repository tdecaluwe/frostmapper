import {equivalent} from 'ol/proj.js'
import {workerTileLoad} from './worker-tile-load.js?v=warp-worker-v25'
import {RefreshableTileSource} from './refreshable-tile-source.js?v=stored-tiles-v1'

// Tile sources (XYZ, WMTS) shown in any projection. Reprojected tiles are
// built within the source budget (layers/reprojection-budget.js) and are
// refreshable: when a source tile changes after the first reprojection, the
// target tile is redrawn through the manager's cooperative refresh queue.
// With a band manager (band-reprojection.js, configureZoomBands) the
// view projection's grid has quarter-zoom levels and each tile is assembled
// band by band at the source zoom its distortion calls for.
export function ZoomBandSource(Base){
 return class extends RefreshableTileSource(Base) {
  // Sources that load their tiles the plain way get them decoded in a worker (worker-tile-load.js).
  constructor(options){super(options);if(options&&!options.tileLoadFunction&&options.crossOrigin)this.setTileLoadFunction(workerTileLoad(options.crossOrigin))}
  configureZoomBands(manager){this.zoomBands=manager;manager.addSource(this);this.changed()}
  getTileGridForProjection(projection){
   const grid=super.getTileGridForProjection(projection)
   return this.zoomBands&&!equivalent(this.getProjection(),projection)?this.zoomBands.stepGrid(projection,grid):grid
  }
  getKey(){return this.zoomBands?`${super.getKey()}|${this.zoomBands.keySuffix(this)}`:super.getKey()}
  getTile(z,x,y,pixelRatio,projection){
   return this.zoomBands?.bandTile(this,z,x,y,pixelRatio,projection)??super.getTile(z,x,y,pixelRatio,projection)
  }
 }
}
