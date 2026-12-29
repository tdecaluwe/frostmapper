// Entry point of every pool worker (pool.js); job handlers are loaded on demand.
import {createRuntime} from './runtime.js?v=route-compulsory-cut-decode-ready-release-v1'
const receive=createRuntime((message,transfer)=>self.postMessage(message,transfer))
self.addEventListener('message',event=>receive(event.data))
