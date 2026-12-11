// Waiting for letters in integration specs (UL-470): the spec replaces LogMailTransport.send with
// `mailbox.capture`, and every wait settles on the letter's arrival, not on a polling timer. The
// api mails after it answers, so a wait starts before the request that sends the letter
// (`nextMail()`), or matches letters that already arrived (`waitForLetter`). The deadline (WAIT)
// is only the safety net of a letter that never comes.
import type { MailMessage } from '../../../src/core/mail/mail.types.js';
import { WAIT } from './wait.js';

export interface Mailbox {
  /** Every letter captured since the last `reset()`, in arrival order. */
  readonly letters: MailMessage[];
  /** The stand-in for `LogMailTransport.prototype.send` (a plain function: pass it as is). */
  readonly capture: (message: MailMessage) => Promise<void>;
  /**
   * The next letter to arrive after this call. Call it before the request that sends the letter
   * and await it after; the error of a missing letter says how many arrived meanwhile.
   */
  nextMail(): Promise<MailMessage>;
  /** Resolves once `count` letters in all have arrived since the last `reset()`. */
  waitForCount(count: number): Promise<readonly MailMessage[]>;
  /** The first letter, already arrived or arriving, that passes `match`. */
  waitForLetter(match: (letter: MailMessage) => boolean, what: string): Promise<MailMessage>;
  /** Empties `letters` and drops pending waits without settling them (a test's leftovers). */
  reset(): void;
}

export function createMailbox(timeoutMs: number = WAIT.timeout): Mailbox {
  const letters: MailMessage[] = [];
  // Each pending wait checks itself on every arrival; `drop` cancels it without settling.
  const waiters = new Set<{ check: () => void; drop: () => void }>();

  function wait<T>(find: () => T | undefined, describe: () => string): Promise<T> {
    const found = find();
    if (found !== undefined) return Promise.resolve(found);
    const promise = new Promise<T>((resolve, reject) => {
      const waiter = {
        check: () => {
          const value = find();
          if (value === undefined) return;
          waiter.drop();
          resolve(value);
        },
        drop: () => {
          clearTimeout(timer);
          waiters.delete(waiter);
        },
      };
      // drop() runs only from callbacks, after `timer` is initialised.
      const timer = setTimeout(() => {
        waiter.drop();
        reject(new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${describe()}`));
      }, timeoutMs);
      // A pending wait never keeps the worker alive on its own.
      timer.unref();
      waiters.add(waiter);
    });
    // A wait started before a request whose test then failed earlier is never awaited: its
    // timeout must not surface as an unhandled rejection. Awaiting it still throws.
    promise.catch(() => undefined);
    return promise;
  }

  return {
    letters,
    capture(message) {
      letters.push(message);
      for (const waiter of [...waiters]) waiter.check();
      return Promise.resolve();
    },
    nextMail() {
      const index = letters.length;
      return wait(
        () => letters[index],
        () => `letter #${String(index + 1)}; got ${String(letters.length)}`,
      );
    },
    waitForCount(count) {
      return wait(
        () => (letters.length >= count ? letters : undefined),
        () => `${String(count)} letter(s); got ${String(letters.length)}`,
      );
    },
    waitForLetter(match, what) {
      return wait(
        () => letters.find(match),
        () => `${what}; got ${String(letters.length)} other letter(s)`,
      );
    },
    reset() {
      letters.length = 0;
      for (const waiter of [...waiters]) waiter.drop();
    },
  };
}
