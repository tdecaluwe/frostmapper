// TEMPORARY adapter, worker side of pool_executor.js: runs an executor task
// (a static work method) as a pool job. The work context gives the method
// this worker's projections, and an executor that spreads further work
// through the page in one request (the job is suspended meanwhile, so its
// worker can take part of that work).
import {get, PROJECTION_STRINGS} from '../map/projections/worker-index.js?v=tags-aligned-v1'
import {getTransform} from 'https://esm.sh/ol@10.6.1/proj.js'

// Kept per worker across tasks (the context's `cache`).
const cache = new Map()

class WorkerExecutor {
  remote = true

  constructor(ctx, concurrency) {
    this.ctx = ctx
    this.concurrency = concurrency
  }

  runAll(tasks, options = {}) {
    return this.ctx.request('executor-run', {tasks, options})
  }

  async run(task, options) {
    return (await this.runAll([task], options))[0]
  }
}

export async function run({task, stream, concurrency, warm}, ctx) {
  if (warm) {
    await import(warm)
    return {result: null}
  }
  const Class = (await import(task.module))[task.name]
  if (typeof Class?.[task.method] !== 'function') throw Error(`No work method ${task.name}.${task.method} in ${task.module}`)
  const context = {
    executor: new WorkerExecutor(ctx, concurrency), cache, signal: ctx.signal, setPriority: priority => ctx.setPriority(priority),
    projection: get, transforms: getTransform, definitions: PROJECTION_STRINGS,
  }
  if (!stream) return {result: await Class[task.method](task.payload, context)}
  for await (const value of Class[task.method](task.payload, context)) ctx.notify('executor-yield', {stream, value})
  return {result: null}
}
