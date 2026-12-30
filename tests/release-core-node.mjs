// Whole versions of the app in the service worker (src/offline/release-core.js):
// the stored index changes only with all of its files. Run: node tests/release-core-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const context={Response,URL,AbortController,TypeError,Error,Promise,JSON}
vm.runInNewContext(fs.readFileSync(new URL('../src/offline/release-core.js',import.meta.url),'utf8'),context)
const {createReleases,resolve}=context.FrostRelease
const ROOT='https://app.test/frost/'
const index=tag=>`<link rel="stylesheet" href="./main.css?v=1"><script type="importmap">{"imports":{"lib/":"https://cdn.test/lib/"}}</script><script type="module" src="./src/app.js?v=${tag}"></script>`
const site=tag=>({'':index(tag),'main.css?v=1':'body{}',[`src/app.js?v=${tag}`]:`import './a.js?v=${tag}'\nimport x from 'lib/x.js'\nimport './plain.js' // see './gone.js'`,
 [`src/a.js?v=${tag}`]:`new URL('./job.js?v=${tag}',import.meta.url)`,[`src/job.js?v=${tag}`]:'job','src/plain.js':`plain ${tag}`,'https://cdn.test/lib/x.js':'import"/lib/y.mjs"','https://cdn.test/lib/y.mjs':'y'})

function setup(){
 const app={files:{},stored:new Map(),record:null,requests:[],stalled:()=>false,hangs:false}
 const deploy=files=>{app.files=Object.fromEntries(Object.entries(files).map(([path,body])=>[new URL(path,ROOT).href,body]))}
 const network=async(url,signal)=>{app.requests.push(url)
  if(app.stalled(url))return new Promise((_,reject)=>signal?.addEventListener('abort',()=>reject(signal.reason)))
  return url in app.files?new Response(app.files[url]):new Response('',{status:404})}
 const storage=value=>app.hangs?new Promise(()=>{}):Promise.resolve(value())
 const releases=createReleases({entry:ROOT,accepts:url=>/^https:\/\/(app|cdn)\.test\//.test(url),versioned:url=>url.includes('?v=')||url.includes('cdn.test'),
  load:async url=>{if(!app.hangs&&app.stored.has(url))return new Response(app.stored.get(url));const response=await network(url);if(response.ok&&!app.hangs)app.stored.set(url,await response.clone().text());return response},
  fetch:network,read:url=>storage(()=>app.stored.get(url)??null),write:async(url,response)=>{app.stored.set(url,await response.text())},
  readRecord:()=>storage(()=>app.record),writeRecord:async record=>{app.record=record}})
 return {app,deploy,releases}
}
const settle=()=>new Promise(resolve=>setTimeout(resolve,20))

test('a version is stored with every file it imports, through the import map and in jobs',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'))
 assert.equal(await releases.update().stored,true)
 assert.deepEqual([...app.stored.keys()].sort(),Object.keys(app.files).sort())
})
test('while a file is stalled the stored version stays whole; the next update goes on from there',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'));await releases.update().stored
 deploy(site('two'));app.stalled=url=>url.includes('job.js')
 const stalled=releases.update();stalled.stored.catch(()=>{});await settle()
 assert.equal(app.stored.get(ROOT),index('one'));assert.equal(app.stored.get(`${ROOT}src/plain.js`),'plain one')
 assert.ok(releases.update()===stalled,'joined')
 app.stalled=()=>false;app.requests=[]
 assert.equal(await releases.update({restart:true}).stored,true)
 assert.equal(app.stored.get(ROOT),index('two'));assert.equal(app.stored.get(`${ROOT}src/plain.js`),'plain two')
 assert.ok(!app.requests.some(url=>url.includes('a.js?v=two')),'stored before')
 assert.ok(app.record.previous.includes(`${ROOT}src/app.js?v=one`))
 await assert.rejects(stalled.stored)
})
test('an unchanged version stores nothing; a changed file without a tag is stored',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'));await releases.update().stored
 assert.equal(await releases.update().stored,false)
 app.files[`${ROOT}src/plain.js`]='edited'
 assert.equal(await releases.update().stored,true);assert.equal(app.stored.get(`${ROOT}src/plain.js`),'edited')
})
test('another deployment during the update, a sign-in page or an error: the stored version stays',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'));await releases.update().stored
 deploy(site('two'));let asked=0;app.stalled=url=>{if(url===ROOT&&++asked===2)app.files[ROOT]=index('three');return false}
 await assert.rejects(releases.update().stored,/meanwhile/)
 deploy({'':'<html>Sign in</html>'});await assert.rejects(releases.update().stored,/not the app/)
 deploy({});await assert.rejects(releases.update().stored,/404/)
 assert.equal(app.stored.get(ROOT),index('one'))
})
test('a storage that does not answer: the version still arrives in full',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'));app.hangs=true
 const run=releases.update();await run.complete
 assert.equal((await run.index).status,200)
})
test('nothing stored yet: an incomplete first version is stored as far as it came',async()=>{
 const {app,deploy,releases}=setup();deploy(site('one'))
 const files=app.files;app.files=new Proxy(files,{get:(target,url)=>{if(String(url).includes('cdn.test'))throw new TypeError('unreachable');return target[url]}})
 await assert.rejects(releases.update().stored,/unreachable/)
 assert.equal(app.stored.get(ROOT),index('one'));assert.equal(app.record,null)
 app.files=files;assert.equal(await releases.update().stored,true)
})
test('bare specifiers without a mapping are not files',()=>{
 assert.equal(resolve('other',ROOT,{base:ROOT}),null)
})
