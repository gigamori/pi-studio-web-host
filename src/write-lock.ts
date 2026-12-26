/**
 * Restricted access: the write lock of each session, kept in this process's memory. One connection
 * at a time holds a session and may change it (the writer); the others that show it are viewers.
 * The states and the events that move between them are the ones of the Browser Access design
 * (connections, locks and sessions). Nothing here outlives the process: after a restart the first
 * connection to open a session takes it, whatever token it brings.
 */

/** The lock of one session. A session with no entry is free. */
export type WriteLockState =
  /** Nobody holds the session and it does not run. */
  | { readonly kind: "free" }
  /** `connection` is the writer. */
  | {
      readonly kind: "held";
      readonly connection: string;
      readonly user: string;
      readonly token: string;
    }
  /** The writer's connection dropped; the same tab (`user` and `token`) may take it back until `until`. */
  | {
      readonly kind: "grace";
      readonly user: string;
      readonly token: string;
      readonly until: number;
    }
  /** The writer left while a run went on; only `user`, who started it, may take it. */
  | { readonly kind: "running"; readonly user: string };

/** A connection asking for the lock of the session it shows. */
export interface WriteClaim {
  readonly connection: string;
  readonly user: string;
  readonly token: string;
}

/** What a claim gave the connection: the lock (taken now, or taken back in the grace period), or not. */
export type ClaimResult = "took" | "retook" | "viewer";

export interface WriteLockHooks {
  /** Whether `sessionId` runs now (a response, or its abort, not finished yet). */
  readonly isRunning: (sessionId: string) => boolean;
  /** The lock of `sessionId` changed: the connections that show it are told. */
  readonly changed: (sessionId: string, state: WriteLockState) => void;
  /** The writer of `sessionId` is gone for good: its pending questions are cancelled. */
  readonly cancelQuestions: (sessionId: string) => void;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

const FREE: WriteLockState = { kind: "free" };

/** How a page's token must look; any other value is replaced with one this process makes. */
export const WRITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** The write locks of the sessions of one Restricted access process. */
export class WriteLocks {
  private readonly states = new Map<string, WriteLockState>();
  private readonly timers = new Map<string, unknown>();
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(
    private readonly graceMs: number,
    private readonly hooks: WriteLockHooks,
  ) {
    this.now = hooks.now ?? Date.now;
    this.setTimer = hooks.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer =
      hooks.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  state(sessionId: string): WriteLockState {
    return this.states.get(sessionId) ?? FREE;
  }

  /** The connection that holds `sessionId`, if one does. */
  writer(sessionId: string): string | undefined {
    const state = this.state(sessionId);
    return state.kind === "held" ? state.connection : undefined;
  }

  /** The member shown to viewers as the writer: the holder, the one in grace, or the run's starter. */
  writerUser(sessionId: string): string | undefined {
    const state = this.state(sessionId);
    return state.kind === "free" ? undefined : state.user;
  }

  /** Whether `claim` would get the lock of `sessionId` now. */
  canTake(sessionId: string, claim: Omit<WriteClaim, "connection">): boolean {
    const state = this.state(sessionId);
    switch (state.kind) {
      case "free":
        return true;
      case "held":
        return false;
      case "grace":
        return state.user === claim.user && state.token === claim.token;
      case "running":
        return state.user === claim.user;
    }
  }

  /**
   * A connection opens `sessionId`, or asks again (retry). The first one handled gets it: a free
   * session, the same tab in the grace period, or the member whose run goes on with no writer.
   * Anyone else is a viewer. The holder asking again keeps it.
   */
  claim(sessionId: string, claim: WriteClaim): ClaimResult {
    const state = this.state(sessionId);
    if (state.kind === "held") return state.connection === claim.connection ? "took" : "viewer";
    if (!this.canTake(sessionId, claim)) return "viewer";
    this.stopTimer(sessionId);
    this.set(sessionId, {
      kind: "held",
      connection: claim.connection,
      user: claim.user,
      token: claim.token,
    });
    return state.kind === "grace" ? "retook" : "took";
  }

  /**
   * The writer leaves `sessionId` on purpose (it closes the session in the page, or its connection
   * moves to another session): the lock goes to its run, if one goes on, else it is free. Its
   * pending questions are cancelled. A connection that is not the writer changes nothing.
   */
  leave(sessionId: string, connection: string): void {
    const state = this.state(sessionId);
    if (state.kind !== "held" || state.connection !== connection) return;
    this.release(sessionId, state.user);
  }

  /**
   * The writer's connection dropped: the same tab may take the lock back for the grace period.
   * The run goes on and the pending questions are kept. A connection that is not the writer
   * changes nothing.
   */
  drop(sessionId: string, connection: string): void {
    const state = this.state(sessionId);
    if (state.kind !== "held" || state.connection !== connection) return;
    this.stopTimer(sessionId);
    this.set(sessionId, {
      kind: "grace",
      user: state.user,
      token: state.token,
      until: this.now() + this.graceMs,
    });
    this.timers.set(
      sessionId,
      this.setTimer(() => this.expire(sessionId), this.graceMs),
    );
  }

  /** The grace period of `sessionId` ended with nobody back. */
  private expire(sessionId: string): void {
    this.timers.delete(sessionId);
    const state = this.state(sessionId);
    if (state.kind !== "grace") return;
    this.release(sessionId, state.user);
  }

  /** A run of `sessionId` ended (or its abort completed): a lock no writer holds is free again. */
  runEnded(sessionId: string): void {
    if (this.state(sessionId).kind !== "running" || this.hooks.isRunning(sessionId)) return;
    this.set(sessionId, FREE);
  }

  /** The session closed: its lock is gone. */
  forget(sessionId: string): void {
    this.stopTimer(sessionId);
    this.states.delete(sessionId);
  }

  /** The process stops: every lock is gone. */
  clear(): void {
    for (const timer of this.timers.values()) this.clearTimer(timer);
    this.timers.clear();
    this.states.clear();
  }

  private release(sessionId: string, user: string): void {
    this.stopTimer(sessionId);
    this.set(sessionId, this.hooks.isRunning(sessionId) ? { kind: "running", user } : FREE);
    this.hooks.cancelQuestions(sessionId);
  }

  private set(sessionId: string, state: WriteLockState): void {
    if (state.kind === "free") this.states.delete(sessionId);
    else this.states.set(sessionId, state);
    this.hooks.changed(sessionId, state);
  }

  private stopTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer === undefined) return;
    this.clearTimer(timer);
    this.timers.delete(sessionId);
  }
}
