// Updates of the stored app (src/offline/app-update.js): a new index page is
// used only once every file of its version is stored. Run: node tests/app-update-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const context={Response,URL,Promise,Error,console}
vm.runInNewContext(fs.readFileSync(new URL('../src/offline/app-update.js',import.meta.url),'utf8'),context)
const ROOT='https://app.test/map/'
const html=(tag,extra='')=>`<link rel="stylesheet" href="https://cdn.test/ol.css"><script type="importmap">{"imports":{"ol/":"https://cdn.test/ol/"}}</script><script type="module" src="./src/app.js?v=${tag}"></script>${extra}`
const site=(tag)=>({
 [ROOT]:html(tag),
 [`${ROOT}src/app.js?v=${tag}`]:`import {a} from './a.js?v=${tag}'\nimport Map from 'ol/Map.js'\nimport './same.js?v=1'\nimport './plain.js'\n// see './gone.js'`,
 [`${ROOT}src/a.js?v=${tag}`]:`const job=new URL('./job.js?v=${tag}',import.meta.url)`,
 [`${ROOT}src/job.js?v=${tag}`]:'export{}',[`${ROOT}src/same.js?v=1`]:'export{}',[`${ROOT}src/plain.js`]:`export const tag='${tag}'`,
 'https://cdn.test/ol.css':'','https://cdn.test/ol/Map.js':'import{x}from"/deep.mjs";','https://cdn.test/deep.mjs':'export{}'
})
function setup(server){
 const stored=new Map(),requests=[]
 const cache={match:async key=>stored.has(key)?new Response(stored.get(key),{headers:{'Content-Type':'text/javascript'}}):undefined,put:async(key,response)=>{stored.set(key,await response.text())},delete:async key=>stored.delete(key),keys:async()=>[...stored.keys()].map(url=>({url}))}
 const state={server,down:()=>false}
 const updater=context.FrostAppUpdate.createUpdater({index:ROOT,accepts:url=>/\.test$/.test(url.host),open:async()=>cache,
  fetch:async url=>{requests.push(url);if(state.down(url))throw new TypeError('no connection');return url in state.server?new Response(state.server[url],{headers:{'Content-Type':'text/javascript'}}):new Response('',{status:404})}})
 return {stored,requests,state,offer:()=>updater.offer(new Response(state.server[ROOT]))}
}

test('the first index is stored at once; an unchanged one asks nothing',async()=>{
 const {stored,requests,offer}=setup(site('1'))
 await offer();assert.equal(stored.get(ROOT),html('1'));await offer();assert.deepEqual(requests,[])
})

test('a new index replaces the stored one only when all its files are stored; a cut-off update goes on',async()=>{
 const {stored,requests,state,offer}=setup(site('1'))
 await offer();for(const [url,body] of Object.entries(site('1')))stored.set(url,body)
 state.server=site('2');state.down=url=>url.includes('job.js')
 await offer()
 assert.equal(stored.get(ROOT),html('1'));assert.ok(stored.has(`${ROOT}src/a.js?v=2`));assert.ok(stored.has(`${ROOT}src/job.js?v=1`))
 state.down=()=>false;requests.length=0
 await offer()
 assert.equal(stored.get(ROOT),html('2'));assert.ok(stored.has(`${ROOT}src/job.js?v=2`))
 assert.ok(!requests.includes(`${ROOT}src/a.js?v=2`),'stored files are not fetched again')
 assert.ok(!requests.some(url=>url.startsWith('https://cdn.test')),'nor library files')
 assert.equal(stored.get(`${ROOT}src/plain.js`),`export const tag='2'`,'an untagged file is fetched again')
})

test('library files a new version adds are stored, with what they import',async()=>{
 const {stored,state,offer}=setup(site('1'));await offer();state.server=site('2');await offer()
 for(const url of Object.keys(site('2')))assert.ok(stored.has(url),url)
})

test('another version deployed during an update: that one is stored instead',async()=>{
 const {stored,state,offer}=setup(site('1'));await offer()
 state.server=site('2');const update=offer();state.server={...site('2'),...site('3')};await update
 assert.equal(stored.get(ROOT),html('3'));assert.ok(stored.has(`${ROOT}src/job.js?v=3`))
})

test('the version before is kept, older ones go',async()=>{
 const {stored,state,offer}=setup(site('1'));await offer()
 for(const tag of ['2','3','4']){state.server=site(tag);await offer()}
 assert.deepEqual([...stored.keys()].filter(url=>url.includes('/job.js')),[`${ROOT}src/job.js?v=3`,`${ROOT}src/job.js?v=4`])
 assert.ok(stored.has(`${ROOT}src/same.js?v=1`))
})
