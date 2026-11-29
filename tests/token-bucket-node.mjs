// Run: node tests/token-bucket-node.mjs
import assert from 'node:assert/strict'
import {TokenBucket} from '../src/offline/token-bucket.js'
let clock=0
const sleeps=[],bucket=new TokenBucket({rate:2,burst:3,now:()=>clock,sleep:async ms=>{sleeps.push(ms);clock+=ms}})
const times=[];for(let i=0;i<7;i++){await bucket.take();times.push(clock)}
assert.deepEqual(times,[0,0,0,500,1000,1500,2000],'burst of 3, then 2 per second')
bucket.pause(10000);await bucket.take();assert.equal(clock,12500,'pause delays, then refills from empty')
bucket.charge();bucket.charge();await bucket.take();assert.equal(clock,14000,'charges after the fact delay later takes')
console.log('Token bucket burst, refill rate, pause and charge passed')
