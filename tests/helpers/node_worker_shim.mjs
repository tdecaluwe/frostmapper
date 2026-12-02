// A Node worker thread with the browser Worker interface the pool uses.
import {Worker} from 'node:worker_threads'
const ENTRY = new URL('./node_pool_worker.mjs', import.meta.url)
export class NodeWorkerShim {
  constructor() { this.worker = new Worker(ENTRY) }
  addEventListener(type, listener) {
    if (type === 'message') this.worker.on('message', data => listener({data}))
    else if (type === 'error') this.worker.on('error', error => listener({message: error.message}))
  }
  postMessage(message, transfer) { this.worker.postMessage(message, transfer) }
  terminate() { return this.worker.terminate() }
}
