// TEMPORARY adapter: the executor interface (core/work/inline_executor.js)
// on top of the current worker pool (pool.js). Tasks run through one generic
// job module (pool_executor_job.js); work they spread from a worker comes
// back here (topic 'executor-run') and goes out to the pool again, and
// stream values arrive as notifications ('executor-yield').
const JOB = new URL('./pool_executor_job.js', import.meta.url).href

export class PoolExecutor {
  remote = true
  #pool
  #streams = new Map()
  #nextStream = 0

  /** One executor per pool: it answers the pool's executor topics. */
  constructor(pool) {
    this.#pool = pool
    pool.provide('executor-run', ({tasks, options}) => this.runAll(tasks, options))
    pool.provide('executor-yield', ({stream, value}) => this.#streams.get(stream)?.(value))
  }

  get concurrency() {
    return this.#pool.size
  }

  /** {priority, rank, affinity, pinned}: as WorkerPool.submit. */
  run(task, {priority = 'background', rank = 0, affinity = null, pinned = false} = {}) {
    return this.#pool.submit({module: JOB, payload: {task, concurrency: this.concurrency}, priority, rank, affinity, pinned}).promise
  }

  runAll(tasks, options = {}) {
    return Promise.all(tasks.map(task => this.run(task, options)))
  }

  /** Loads a module on all but one worker, ahead of the work spread to them. */
  warm(module) {
    for (let i = 1; i < this.#pool.size; i++) {
      this.#pool.submit({module: JOB, payload: {warm: module}, priority: 'background'}).promise.catch(() => {})
    }
  }

  /** Runs a generator work method on a worker, yielding its values as they arrive. */
  async *stream(task, {priority = 'background', rank = 0, affinity = null, pinned = false} = {}) {
    const id = ++this.#nextStream, values = []
    let wake = null, finished = false, failure = null
    this.#streams.set(id, value => { values.push(value); wake?.() })
    const job = this.#pool.submit({module: JOB, payload: {task, stream: id, concurrency: this.concurrency}, priority, rank, affinity, pinned})
    job.promise.then(() => { finished = true; wake?.() }, error => { failure = error; finished = true; wake?.() })
    try {
      for (;;) {
        if (values.length) { yield values.shift(); continue }
        if (failure) throw failure
        if (finished) return
        await new Promise(resolve => { wake = resolve })
        wake = null
      }
    } finally {
      this.#streams.delete(id)
      // Stopping the iteration cancels the work.
      if (!finished) job.cancel()
    }
  }
}
