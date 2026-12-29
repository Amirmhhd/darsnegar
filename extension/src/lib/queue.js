// Bounded FIFO queue with drop-oldest overflow. Used for audio chunks
// waiting on the ASR worker so a slow/stuck recognizer can never grow
// memory without bound during a long class.

export class BoundedQueue {
  /**
   * @param {number} maxItems hard cap; pushing beyond it drops the oldest
   */
  constructor(maxItems) {
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new Error('BoundedQueue maxItems must be a positive integer');
    }
    this.maxItems = maxItems;
    this._items = [];
    this._head = 0; // index of oldest item; avoids O(n) Array.shift
    this.droppedTotal = 0;
  }

  get size() {
    return this._items.length - this._head;
  }

  get isEmpty() {
    return this.size === 0;
  }

  /**
   * Push an item. Returns the dropped oldest item if the queue was full,
   * otherwise null. Caller accounts dropped audio duration from it.
   */
  push(item) {
    let dropped = null;
    if (this.size >= this.maxItems) {
      dropped = this.shift();
      this.droppedTotal++;
    }
    this._items.push(item);
    return dropped;
  }

  shift() {
    if (this.isEmpty) return undefined;
    const item = this._items[this._head];
    this._items[this._head] = undefined; // release reference promptly
    this._head++;
    // Compact occasionally so the backing array itself stays bounded.
    if (this._head >= 1024 && this._head * 2 >= this._items.length) {
      this._items = this._items.slice(this._head);
      this._head = 0;
    }
    return item;
  }

  peek() {
    return this.isEmpty ? undefined : this._items[this._head];
  }

  clear() {
    this._items = [];
    this._head = 0;
  }
}
