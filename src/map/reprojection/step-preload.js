import CanvasTileLayerRenderer from 'ol/renderer/canvas/TileLayer.js'
import {StepTileGrid} from './step-tile-grid.js'

// Preload in whole zoom levels on step grids (step-tile-grid.js). A layer's
// `preload` asks OpenLayers to also load the levels below the current one, as
// a coarser fallback. On a step grid the next levels down are the same tiles
// (same physical resolution) planned a fraction of a zoom coarser, so they
// cost a second full set of reprojections and are no cheaper fallback. Here
// each preload level is a whole zoom level down (`steps` grid levels): a
// quarter as many tiles, as on an ordinary grid. Mirrors OL 10.6.1's
// renderFrame, which calls enqueueTiles(…, z − 1, …, preload − 1) after the
// current level (and enqueueTiles(…, targetZ, …, preload) for an animation's
// next extent).
const enqueueTiles=CanvasTileLayerRenderer.prototype.enqueueTiles
CanvasTileLayerRenderer.prototype.enqueueTiles=function(frameState,extent,initialZ,tilesByZ,preload){
 const grid=this.getLayer().getRenderSource()?.getTileGridForProjection?.(frameState.viewState.projection)
 if(!(grid instanceof StepTileGrid))return enqueueTiles.call(this,frameState,extent,initialZ,tilesByZ,preload)
 const levels=this.getLayer().getPreload(),current=grid.getZForResolution(frameState.viewState.resolution)
 const coarser=z=>{for(let k=1;k<=levels;k++){const level=z-k*grid.steps;if(level>=grid.getMinZoom())enqueueTiles.call(this,frameState,extent,level,tilesByZ,0)}}
 // OpenLayers' preload pass for the current level: whole levels down instead.
 if(levels>0&&initialZ===current-1&&preload===levels-1){coarser(current);return}
 // A level of its own (the current one, or an animation's target) and,
 // if asked, its preload.
 enqueueTiles.call(this,frameState,extent,initialZ,tilesByZ,0)
 if(preload>0)coarser(initialZ)
}
