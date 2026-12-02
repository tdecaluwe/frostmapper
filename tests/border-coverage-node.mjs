// Norway's border with its territorial sea: tile classification.
// Run: node --loader ./tests/node-real-ol-loader.mjs tests/border-coverage-node.mjs
// (after `npm install --prefix tests/node-deps`).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createXYZ} from 'ol/tilegrid.js'
import {get as getProjection,fromLonLat} from 'ol/proj.js'
import {createCoverageIndex} from '../src/map/layers/coverage.js'

const mercator=getProjection('EPSG:3857')
const grid=createXYZ({extent:mercator.getExtent(),maxZoom:18})
const norway=JSON.parse(fs.readFileSync(new URL('../data/no.geojson',import.meta.url)))
const coverage=createCoverageIndex(norway,mercator,grid)
const tileAt=(lon,lat,z)=>grid.getTileCoordForCoordAndZ(fromLonLat([lon,lat]),z)

test('Norway coverage: land, territorial sea, open sea, Svalbard and the Swedish border',()=>{
 const cases=[
  ['Oslo, inland',10.75,59.91,10,2],
  ['Hardangervidda',7.5,60.1,8,2],
  ['sea off Stad, 8 km out (outside the old coastline border)',5.0,62.2,12,2],
  ['Vestfjorden, between Lofoten and the mainland',14.5,68.0,11,2],
  ['Norwegian Sea, 50 km offshore',3.5,61.5,10,0],
  ['Svalbard (Kartverket topo has no tiles there)',15.6,78.22,8,0],
  ['Jan Mayen',-8.3,71.0,8,0],
  ['Swedish border near Storlien',12.1,63.32,9,1],
 ]
 for(const [name,lon,lat,z,expected] of cases)assert.equal(coverage.classify(tileAt(lon,lat,z)),expected,name)
 // The old border stopped at the coast: the outer skerries and the sea
 // within 12 nautical miles are now inside.
 assert.equal(coverage.classify(tileAt(4.75,61.0,13)),2,'sea west of Solund')
 // One ring, no Svalbard or Jan Mayen.
 assert.equal(norway.features.length,1)
})
