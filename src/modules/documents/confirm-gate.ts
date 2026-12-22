import { ServiceBusyError } from '../../middleware/busy.js';

/**
 * T7-01: how many uploads are checked at once on one task. Each holds the whole file in memory and uses CPU, so the rest
 * wait in a short queue; past it, or after too long in it, the answer is 503 BUSY before anything is read or locked.
 */
export class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly maxActive = 2,
    private readonly maxQueue = 30,
    private readonly maxWaitMs = 10_000,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.enter();
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      // The place passes straight to the next in line, so `active` stays as it is.
      if (next) next();
      else this.active -= 1;
    }
  }

  private enter(): Promise<void> {
    if (this.active < this.maxActive) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueue) return Promise.reject(new ServiceBusyError('Too many uploads are being checked', 5));
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(start), 1);
        reject(new ServiceBusyError('Too many uploads are being checked', 5));
      }, this.maxWaitMs);
      this.waiting.push(start);
    });
  }
}
