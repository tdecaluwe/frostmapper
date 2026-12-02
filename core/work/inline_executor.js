/**
 * Runs work in-process: the default executor, for tests, Node and code that
 * already runs in a worker.
 *
 * An executor runs a static work method of an exported class, named by a
 * task: {module, name, method, payload}, with `module` an absolute URL
 * (usually the class's own import.meta.url). The method is called as
 * `Class[method](payload, context)`; it returns a result, or is an
 * (async) generator for stream(). The context holds:
 *
 *   executor     an executor the method may use for further work
 *   cache        a Map kept by the executor across tasks (per worker)
 *   signal       an AbortSignal, aborted when the task is cancelled
 *   setPriority  (priority) → lowers or raises the task's priority
 *
 * plus whatever the executor was given (e.g. projection lookups).
 *
 * Executors also expose `remote` (whether tasks leave this thread) and
 * `concurrency` (how many tasks can run at once).
 */
export class InlineExecutor {
  remote = false
  concurrency = 1
  #cache = new Map()
  #modules = new Map()

  constructor({context = {}} = {}) {
    this.context = context
  }

  async run(task, {signal} = {}) {
    const Class = await this.#resolve(task)
    return Class[task.method](task.payload, this.#contextFor(signal))
  }

  async runAll(tasks, options = {}) {
    const results = []
    for (const task of tasks) results.push(await this.run(task, options))
    return results
  }

  async *stream(task, {signal} = {}) {
    const Class = await this.#resolve(task)
    yield* Class[task.method](task.payload, this.#contextFor(signal))
  }

  /** Loads a task's module ahead of use. */
  async warm(module) {
    await this.#load(module)
  }

  #load(module) {
    if (!this.#modules.has(module)) this.#modules.set(module, import(module))
    return this.#modules.get(module)
  }

  async #resolve({module, name, method}) {
    const Class = (await this.#load(module))[name]
    if (typeof Class?.[method] !== 'function') throw Error(`No work method ${name}.${method} in ${module}`)
    return Class
  }

  #contextFor(signal) {
    return {...this.context, executor: this, cache: this.#cache, signal, setPriority() {}}
  }
}
