/**
 * Token bucket: at most `burst` requests at once, refilled at `rate` per
 * second. `pause(ms)` stops all takes for a while (e.g. after a 429/503 with
 * Retry-After). Callers await take() before each request, or charge() after
 * a request that turned out to need the network. The clock and sleep are
 * injectable for tests.
 */
export class TokenBucket {
  constructor({rate, burst = rate, now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms))}) {
    Object.assign(this, {rate, burst, now, sleep})
    this.tokens = burst
    this.updated = now()
    this.pausedUntil = 0
    this.chain = Promise.resolve()
  }

  refill() {
    const t = this.now()
    this.tokens = Math.min(this.burst, this.tokens + (t - this.updated) / 1000 * this.rate)
    this.updated = t
  }

  /** Resolves when a request may start. Takes are served in call order. */
  take() {
    const next = this.chain.then(async () => {
      for (;;) {
        const wait = this.pausedUntil - this.now()
        if (wait > 0) { await this.sleep(wait); continue }
        this.refill()
        if (this.tokens >= 1) { this.tokens -= 1; return }
        await this.sleep(Math.ceil((1 - this.tokens) / this.rate * 1000))
      }
    })
    this.chain = next.catch(() => {})
    return next
  }

  /** Spends a token after the fact (may go negative: later takes wait). */
  charge() {
    this.refill()
    this.tokens -= 1
  }

  /** Refilling restarts only when the pause ends (no burst right after a 429). */
  pause(ms) {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms)
    this.tokens = 0
    this.updated = Math.max(this.updated, this.pausedUntil)
  }
}
