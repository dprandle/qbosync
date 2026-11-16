// Bill writes (creates and deletes) run one at a time. Creating a bill is check-then-act:
// look for an existing bill with the doc number and vendor, then create one if there
// isn't. Two requests for the same payment at once (two users clicking Create Bills, or a
// PTK retry while the first request is still running) would both find nothing and both
// create, so they're queued instead - the second one's check then sees the first one's
// bills and reports them as "exists".
//
// This is an in-process queue, which is enough because qbosync is the only thing that
// creates bills and runs as a single process.

let tail: Promise<unknown> = Promise.resolve();

// Runs fn after every bill write queued before it has finished (succeeded or failed).
// fn's own result or error is passed straight back to the caller.
export function run_bill_write<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    // The next write waits for this one either way - one failing mustn't block the queue
    tail = run.catch(() => undefined);
    return run;
}
