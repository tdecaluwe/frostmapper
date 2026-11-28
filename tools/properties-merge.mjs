import fs from 'node:fs/promises'
import path from 'node:path'
import {gzipSync} from 'node:zlib'
import {pathToFileURL} from 'node:url'
export async function mergeProperties(directory='properties.d',output='_site/data/properties.geojson'){
 const files=(await fs.readdir(directory)).filter(f=>f.endsWith('.geojson')||f.endsWith('.json')).sort(),features=new Map(),sources=[]
 if(!files.length)throw new Error('No property source files')
 for(const file of files){
  const data=JSON.parse(await fs.readFile(path.join(directory,file),'utf8'))
  if(data.type!=='FeatureCollection'||!Array.isArray(data.features)||data.metadata?.inventoryComplete!==true)throw new Error(`Incomplete property source: ${file}`)
  sources.push(data.metadata)
  for(const feature of data.features){
   const p=feature.properties,c=feature.geometry?.coordinates
   if(!p?.source||!p.sourceId||feature.geometry!==null&&(feature.geometry?.type!=='Point'||c?.length!==2||!c.every(Number.isFinite)||Math.abs(c[0])>180||Math.abs(c[1])>90||c[0]===0&&c[1]===0))throw new Error(`Invalid property in ${file}`)
   const id=`${p.source}:${p.sourceId}`;if(features.has(id))throw new Error(`Duplicate property ID: ${id}`)
   features.set(id,{...feature,id})
  }
 }
 const result={type:'FeatureCollection',metadata:{schemaVersion:1,generatedAt:sources.map(s=>s.generatedAt).filter(Boolean).sort().at(-1)??new Date().toISOString(),builtAt:new Date().toISOString(),sources,count:features.size},features:[...features.values()].sort((a,b)=>a.id.localeCompare(b.id))},body=JSON.stringify(result)
 await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(`${output}.tmp`,body);await fs.rename(`${output}.tmp`,output);await fs.writeFile(`${output}.gz`,gzipSync(body))
 // Clean temporary source data only after the merged output was written.
 await fs.rm(directory,{recursive:true});console.log(`Merged ${features.size} properties from ${files.length} sources`);return result
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)mergeProperties(process.argv[2],process.argv[3]).catch(e=>{console.error(e);process.exitCode=1})
