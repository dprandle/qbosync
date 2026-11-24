import { config } from "../config";

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Sliding-window rate limiter (same as qbtsync's). QBO throttles per realm (500
// requests/min) and answers 429 past that; we self-throttle below the ceiling.

// Times of the requests made inside the current window, oldest first.
const hits: number[] = [];

// Blocks the caller until a request slot frees up rather than dropping the request.
export async function acquire_qbo_request_slot(): Promise<void> {
    const max_requests = config.qbo_rate_limit_max_requests;
    const window_ms = config.qbo_rate_limit_window_ms;
    for (;;) {
        const now = Date.now();
        const cutoff = now - window_ms;
        while (hits.length > 0 && hits[0] <= cutoff) {
            hits.shift();
        }
        if (hits.length < max_requests) {
            hits.push(now);
            return;
        }
        const wait_ms = hits[0] + window_ms - now + 1;
        wlog(`[qbo-rate-limit] At ${max_requests} req/${window_ms}ms cap — pausing ${wait_ms}ms`);
        await sleep(wait_ms);
    }
}
