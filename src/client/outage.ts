// What the client does while the server is down. The host in front of it then answers every
// request with a large error page of its own, so clients that keep asking make an outage slower
// and longer for everyone. Runs in a browser too.

/** The host answered for a server that isn't there. The server's own errors, 5xx included, are always JSON. */
export const isEdgeError = (res: Pick<Response, "status" | "headers">): boolean =>
  res.status >= 502 && !/\bjson\b/i.test(res.headers.get("content-type") ?? "");

/**
 * How long to hold off after each failure in a row: doubling from `minMs` up to `maxMs`, with the
 * second half of each wait random, so clients that failed together don't all come back together.
 */
export class OutageBackoff {
  private failures = 0;
  private failedAt = -Infinity;
  private until = 0;

  constructor(
    private readonly minMs = 2_000,
    private readonly maxMs = 5 * 60_000,
    private readonly random: () => number = Math.random,
  ) {}

  /** A request that began at `startedAt` failed. Several in flight at once count as one failure. */
  failed(startedAt = Date.now(), now = Date.now()): void {
    if (startedAt < this.failedAt) return;
    const most = Math.min(this.maxMs, this.minMs * 2 ** this.failures++);
    this.failedAt = now;
    this.until = now + most / 2 + (this.random() * most) / 2;
  }

  ok(): void {
    this.failures = 0;
    this.until = 0;
  }

  /** Milliseconds left to wait; 0 when a request may go out. */
  remaining(now = Date.now()): number {
    return Math.max(0, this.until - now);
  }
}

/** For a lost answer to a request that carried a payment. */
export const PAYMENT_MAY_HAVE_GONE_THROUGH = "The payment may have gone through, and paying again would be a second charge: check your balance first.";

/**
 * The server is down. Not an ApiError, because it is no answer from the server: when `sent` is
 * true the request may still have reached it. `warning` says what that means for a payment or a
 * message, and is part of the error's message too.
 */
export class ServerDownError extends Error {
  readonly code = "server_down";
  readonly retryAfter: number;
  warning?: string;
  constructor(
    public readonly sent: boolean,
    waitMs: number,
    status?: number,
  ) {
    const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
    super(
      sent
        ? `The server is down${status ? ` (HTTP ${status})` : ""}. Wait at least ${retryAfter} s before asking it anything, and longer after each failure.`
        : `The server was down a moment ago, so it wasn't asked again. Wait ${retryAfter} s.`,
    );
    this.retryAfter = retryAfter;
  }

  warn(warning: string): this {
    this.warning = warning;
    this.message += ` ${warning}`;
    return this;
  }

  toJSON() {
    return { error: this.code, retryAfter: this.retryAfter, message: this.message, ...(this.warning ? { warning: this.warning } : {}) };
  }
}
