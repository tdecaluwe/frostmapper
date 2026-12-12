import test from 'node:test'
import assert from 'node:assert/strict'
import {downloadWakeLock} from '../src/offline/screen-wake-lock.js'
import {TileJobs} from '../src/offline/tile-jobs.js'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const store={flush:async()=>{}}
function sentinel(){
 return Object.assign(new EventTarget(),{released:false,async release(){
  this.released=true
  this.dispatchEvent(new Event('release'))
 }})
}
function fixture(){
 const doc=Object.assign(new EventTarget(),{visibilityState:'visible'}),locks=[]
 const api={async request(type){
  assert.equal(type,'screen')
  const lock=sentinel()
  locks.push(lock)
  return lock
 }}
 const visibility=state=>{doc.visibilityState=state;doc.dispatchEvent(new Event('visibilitychange'))}
 return {doc,api,locks,visibility}
}

test('concurrent downloads share the lock and cancellation releases the last hold',async()=>{
 const {doc,api,locks}=fixture()
 const jobs=new TileJobs({wakeLock:downloadWakeLock(api,doc)})
 let finish
 const first=jobs.run('first','download',1,store,()=>new Promise(resolve=>{finish=resolve}))
 const second=jobs.run('second','download',1,store,(_job,signal)=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})))
 await tick()
 assert.equal(locks.length,1)
 finish()
 await first
 assert.equal(locks[0].released,false)
 jobs.cancel('second')
 await second
 assert.equal(locks[0].released,true)
 await jobs.run('clear','clear',1,store,async()=>{})
 assert.equal(locks.length,1)
})

test('visibility changes release and reacquire while a download is active',async()=>{
 const {doc,api,locks,visibility}=fixture()
 const finish=downloadWakeLock(api,doc).hold()
 await tick()
 visibility('hidden')
 await tick()
 assert.equal(locks[0].released,true)
 visibility('visible')
 await tick()
 assert.equal(locks.length,2)
 assert.equal(locks[1].released,false)
 finish()
 await tick()
 assert.equal(locks[1].released,true)
})

test('a lock arriving after completion is released',async()=>{
 const {doc}=fixture()
 let resolve
 const end=downloadWakeLock({request:()=>new Promise(done=>{resolve=done})},doc).hold()
 end()
 const lock=sentinel()
 resolve(lock)
 await tick()
 assert.equal(lock.released,true)
})

test('a failed download releases the lock, and a rejected lock never blocks downloads',async()=>{
 const {doc,api,locks}=fixture()
 const jobs=new TileJobs({wakeLock:downloadWakeLock(api,doc)})
 await assert.rejects(jobs.run('failure','download',1,store,async()=>{throw Error('download failed')}),/download failed/)
 assert.equal(locks[0].released,true)
 const denied=new TileJobs({wakeLock:downloadWakeLock({request:async()=>{throw Error('denied')}},doc)})
 await denied.run('denied','download',1,store,async()=>{})
})

test('a revoked lock is recovered once per visible period and reported if revoked again',async()=>{
 const {doc,api,locks,visibility}=fixture()
 const controller=downloadWakeLock(api,doc)
 const finish=controller.hold()
 await tick()
 assert.equal(controller.status,'held')
 await locks[0].release()
 await tick()
 assert.equal(locks.length,2)
 assert.equal(controller.status,'held')
 await locks[1].release()
 await tick()
 assert.equal(locks.length,2)
 assert.equal(controller.status,'unavailable')
 visibility('hidden')
 visibility('visible')
 await tick()
 assert.equal(locks.length,3)
 assert.equal(controller.status,'held')
 finish()
 assert.equal(controller.status,'idle')
})

test('unsupported and denied wake locks report that the screen may lock',async()=>{
 const {doc}=fixture()
 for(const api of [null,{request:async()=>{throw Error('denied')}}]){
  const controller=downloadWakeLock(api,doc)
  const done=controller.hold()
  await tick()
  assert.equal(controller.status,'unavailable')
  done()
  assert.equal(controller.status,'idle')
 }
})
