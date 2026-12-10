import { ReadingDispatcher, ReadingWorkMessage } from './messages.js';
import { MessageQueue } from './message-queue.js';

/** Sends reading work to the worker's queue. */
export class QueueReadingDispatcher implements ReadingDispatcher {
  constructor(private readonly queue: MessageQueue) {}

  async dispatch(message: ReadingWorkMessage): Promise<void> {
    await this.queue.send(JSON.stringify(message));
  }
}
