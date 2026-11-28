// Compare cached border masks with the original vertex-by-vertex clip in Chromium.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#map{width:390px;height:844px}</style><div id="map"></div><script type="importmap">{"imports":{"ol/":"/modules/ol/","proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"}}</script>';
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end(html)}
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel);
 try{res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/plain');res.end(fs.readFileSync(file))}catch{res.statusCode=404;res.end()}
});

(async()=>{await new Promise(r=>server.listen(8775,'127.0.0.1',r));const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});try{
 const page=await browser.newPage();await page.goto('http://127.0.0.1:8775/');
 const result=await page.evaluate(async()=>{
  await import('/src/map/projections/index.js');
  const [{default:GeoJSON},{BorderClip},{apply},{createEmpty,extend}]=await Promise.all([import('ol/format/GeoJSON.js'),import('/src/map/layers/border-clip.js'),import('ol/transform.js'),import('ol/extent.js')]);
  const datasets=await Promise.all(['ch','fr','no'].map(name=>fetch('/data/'+name+'.geojson').then(r=>r.json())));
  datasets.push({type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry:{type:'Polygon',coordinates:[[[4,59],[10,59],[10,65],[4,65],[4,59]],[[6,61],[8,61],[8,63],[6,63],[6,61]]]}},{type:'Feature',properties:{},geometry:{type:'MultiPolygon',coordinates:[[[[11,60],[12,60],[12,61],[11,61],[11,60]]]]}}]});
  let cases=0,maximumMismatch=0;
  function reference(ctx,event,geometries,extent,worldWidth){
   ctx.save();ctx.beginPath();const frame=event.frameState.extent;
   const first=worldWidth?Math.ceil((frame[0]-extent[2])/worldWidth):0,last=worldWidth?Math.floor((frame[2]-extent[0])/worldWidth):0;
   for(let world=first;world<=last;world++)for(const geometry of geometries){
    const polygons=geometry.getType()==='Polygon'?[geometry.getCoordinates()]:geometry.getCoordinates();
    for(const polygon of polygons)for(const ring of polygon){ring.forEach((coord,i)=>{const point=apply(event.inversePixelTransform,apply(event.frameState.coordinateToPixelTransform,[coord[0]+world*worldWidth,coord[1]]));if(i===0)ctx.moveTo(...point);else ctx.lineTo(...point)});ctx.closePath()}
   }ctx.clip('evenodd');
  }
  const {get}=await import('ol/proj.js');
  for(const projection of ['EPSG:3857','EPSG:3035','FROST:TRIPTYCHIAL'])for(let dataset=0;dataset<datasets.length;dataset++){
   const geometries=new GeoJSON().readFeatures(datasets[dataset],{featureProjection:projection}).map(f=>f.getGeometry()),extent=createEmpty();for(const geometry of geometries)extend(extent,geometry.getExtent());
   const worldWidth=projection==='EPSG:3035'?0:get(projection).getExtent()[2]-get(projection).getExtent()[0],clip=new BorderClip(geometries,extent,worldWidth);
   for(const ratio of [1,2])for(const rotation of [0,Math.PI/6])for(const world of (worldWidth?[-1,0,1]:[0]))for(const mode of ['overview','detail',...(worldWidth?['wrapped']:[])]){
    let size=180,center=[(extent[0]+extent[2])/2+world*worldWidth,(extent[1]+extent[3])/2],resolution=Math.max(extent[2]-extent[0],extent[3]-extent[1])/120,co=Math.cos(rotation),si=Math.sin(rotation),a=co/resolution,b=si/resolution,c=si/resolution,d=-co/resolution;
    if(mode!=='overview'){
     if(mode==='wrapped'){center[0]=0;resolution=worldWidth/100}
     else{let point=geometries[0].getCoordinates();while(Array.isArray(point[0]))point=point[Math.floor(point.length/2)];center[0]=point[0]+world*worldWidth;center[1]=point[1];resolution=.5}
     a=co/resolution;b=si/resolution;c=si/resolution;d=-co/resolution;
    }
    const matrix=[a,b,c,d,size/2-a*center[0]-c*center[1],size/2-b*center[0]-d*center[1]],radius=size*resolution;
    const frame={extent:[center[0]-radius,center[1]-radius,center[0]+radius,center[1]+radius],coordinateToPixelTransform:matrix};
    const images=[];
    for(const cached of [false,true]){
     const canvas=document.createElement('canvas');canvas.width=canvas.height=size*ratio;const ctx=canvas.getContext('2d'),event={context:ctx,frameState:frame,inversePixelTransform:[ratio,0,0,ratio,0,0]};
     ctx.setTransform(1,.04,-.03,1,3,2);const before=Array.from(ctx.getTransform().toFloat64Array());
     if(cached)clip.apply(event);else reference(ctx,event,geometries,extent,worldWidth);
     if(Array.from(ctx.getTransform().toFloat64Array()).some((n,i)=>n!==before[i]))throw Error('Drawing transform was not restored');
     ctx.fillStyle='red';ctx.fillRect(-100,-100,canvas.width+200,canvas.height+200);ctx.restore();images.push(ctx.getImageData(0,0,canvas.width,canvas.height).data);
    }
    let mismatch=0,interior=0;const width=size*ratio;
    for(let y=2;y<width-2;y++)for(let x=2;x<width-2;x++){
     const index=(y*width+x)*4+3,old=images[0][index]>127,newValue=images[1][index]>127;if(old===newValue)continue;mismatch++;
     let edge=false;for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)if((images[0][((y+dy)*width+x+dx)*4+3]>127)!==old)edge=true;
     if(!edge)interior++;
    }
    if(interior)throw Error(JSON.stringify({projection,dataset,ratio,rotation,world,mode,interior,mismatch}));
    maximumMismatch=Math.max(maximumMismatch,mismatch);cases++;
   }
   // Steady frames must use cached coordinates and world-copy paths.
   for(const geometry of geometries)geometry.getCoordinates=()=>{throw Error('Coordinates read during draw')};
   const cached=clip.pathForExtent(extent);if(clip.pathForExtent(extent)!==cached)throw Error('World path was rebuilt');
   const canvas=document.createElement('canvas'),context=canvas.getContext('2d');
   clip.apply({context,inversePixelTransform:[1,0,0,1,0,0],frameState:{extent,coordinateToPixelTransform:[1,0,0,1,0,0]}});context.restore();
  }
  return {cases,maximumBoundaryPixelMismatch:maximumMismatch,interiorErrors:0};
 });console.log(JSON.stringify(result));assert.equal(result.interiorErrors,0);
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
