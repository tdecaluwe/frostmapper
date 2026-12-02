// A pool worker (src/workers/pool-worker.js) as a Node worker thread.
import {parentPort} from 'node:worker_threads'
import {createRuntime} from '../../src/workers/runtime.js'
const receive = createRuntime((message, transfer) => parentPort.postMessage(message, transfer))
parentPort.on('message', receive)
