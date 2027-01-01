/**
 * Serialises refresh rounds and coalesces everything that arrives while one is
 * in flight into a single follow-up round.
 *
 * Background triggers (alarms, tab loads, WAF cookie writes) and the popup's
 * manual refresh all go through here. Previously a caller that arrived during
 * a round received the in-flight promise and its own (possibly forced) request
 * was dropped, so the popup could render numbers from before the change it was
 * reacting to.
 *
 * @template T
 * @param {(options: {forceToken: boolean}) => Promise<T>} run
 */
export function createRefreshQueue(run) {
  let active = null;
  let pending = null;

  function start(forceToken) {
    let round;
    try {
      round = Promise.resolve(run({ forceToken }));
    } catch (error) {
      round = Promise.reject(error);
    }
    active = round;
    return round.finally(() => {
      if (active !== round) return;
      active = null;
      const next = pending;
      pending = null;
      if (!next) return;
      const followUp = start(next.forceToken);
      for (const waiter of next.waiters) followUp.then(waiter.resolve, waiter.reject);
    });
  }

  return {
    request({ forceToken = false } = {}) {
      return new Promise((resolve, reject) => {
        if (active) {
          if (!pending) pending = { forceToken: false, waiters: [] };
          pending.forceToken = pending.forceToken || Boolean(forceToken);
          pending.waiters.push({ resolve, reject });
          return;
        }
        start(Boolean(forceToken)).then(resolve, reject);
      });
    },
    get busy() {
      return Boolean(active);
    },
  };
}
