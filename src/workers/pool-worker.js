// Entry point of every pool worker (pool.js); job handlers are loaded on demand.
import {createRuntime} from './runtime.js?v=worker-pool-v1'
const receive=createRuntime((message,transfer)=>self.postMessage(message,transfer))
self.addEventListener('message',event=>receive(event.data))
