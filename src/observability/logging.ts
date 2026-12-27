/**
 * The on-disk log sink.
 *
 * The gateway keeps a log file so an operator can diagnose a failed start.
 * The previous implementation appended synchronously from inside
 * `process.stdout.write`, which had three problems:
 *   1. every log line blocked the event loop on a disk write;
 *   2. the first-run administrator token was written out in plaintext;
 *   3. the directory grew forever.
 *
 * This sink fixes all three: writes are buffered and flushed asynchronously,
 * every line passes through the redaction layer (so a registered secret can
 * never reach the file), and the file is size-capped with a bounded number of
 * rotations. The terminal still receives the unredacted stream, because the
 * operator is the intended reader.
 */

import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { redactString } from '../security/redact.js';

/** Options for {@link LogFileSink}. */
export interface LogFileSinkOptions {
  /** Directory that holds the log files. */
  readonly directory: string;
  /** Base file name, without extension. */
  readonly fileName?: string;
  /** Rotate once the file exceeds this many bytes. */
  readonly maxBytes?: number;
  /** How many rotated files to keep. */
  readonly maxFiles?: number;
  /** How long to buffer before flushing, in milliseconds. */
  readonly flushIntervalMs?: number;
  /** Maximum buffered characters before an immediate flush. */
  readonly maxBufferChars?: number;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;
const DEFAULT_FLUSH_MS = 400;
const DEFAULT_MAX_BUFFER = 64 * 1024;

/** A buffered, redacting, size-capped log file. */
export class LogFileSink {
  private readonly directory: string;
  private readonly baseName: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferChars: number;
  private buffer = '';
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;
  private dropped = 0;
  private writtenBytes = 0;

  constructor(options: LogFileSinkOptions) {
    this.directory = options.directory;
    this.baseName = options.fileName ?? 'muktodwar';
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.maxBufferChars = options.maxBufferChars ?? DEFAULT_MAX_BUFFER;
  }

  /** The active log file, named for the calendar day. */
  private activePath(): string {
    const day = new Date().toISOString().slice(0, 10);
    return join(this.directory, `${this.baseName}-${day}.log`);
  }

  /** Create the directory and learn the current file size. */
  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    try {
      this.writtenBytes = (await stat(this.activePath())).size;
    } catch {
      this.writtenBytes = 0;
    }
  }

  /**
   * Queue a chunk for the file.
   *
   * The chunk is redacted before it is buffered, so no secret is ever in the
   * buffer, in a pending write, or on disk.
   */
  write(chunk: string): void {
    if (this.closed) return;
    const redacted = redactString(chunk);
    // A runaway logger must not exhaust memory: after the buffer cap is
    // reached, further data is counted and dropped rather than queued.
    if (this.buffer.length + redacted.length > this.maxBufferChars * 4) {
      this.dropped += redacted.length;
      return;
    }
    this.buffer += redacted;
    if (this.buffer.length >= this.maxBufferChars) {
      void this.flush();
      return;
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.flushIntervalMs);
      // Never keep the process alive just to flush a log line.
      this.timer.unref?.();
    }
  }

  /** Flush the buffer to disk, rotating first when the cap is exceeded. */
  async flush(): Promise<void> {
    if (this.buffer.length === 0) return this.writing;
    const pending = this.buffer;
    this.buffer = '';
    const suffix = this.dropped > 0 ? `[${this.dropped} bytes dropped: log buffer full]\n` : '';
    this.dropped = 0;
    const payload = pending + suffix;

    this.writing = this.writing
      .then(async () => {
        await this.rotateIfNeeded(payload.length);
        await appendFile(this.activePath(), payload, { mode: 0o600 });
        this.writtenBytes += Buffer.byteLength(payload);
      })
      .catch(() => {
        // Logging must never take the gateway down.
      });
    return this.writing;
  }

  /** Rotate the active file when appending would exceed the cap. */
  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    if (this.writtenBytes + incomingBytes <= this.maxBytes) return;
    const active = this.activePath();
    // Shift `name.1` → `name.2`, and so on, dropping the oldest.
    for (let index = this.maxFiles; index >= 1; index -= 1) {
      const from = `${active}.${index}`;
      const to = `${active}.${index + 1}`;
      if (index === this.maxFiles) {
        await rm(from, { force: true }).catch(() => undefined);
        continue;
      }
      await rename(from, to).catch(() => undefined);
    }
    await rename(active, `${active}.1`).catch(() => undefined);
    this.writtenBytes = 0;
  }

  /** Flush and stop. */
  async close(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
    this.closed = true;
    await this.writing;
  }
}
