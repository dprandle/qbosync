import { config } from "../config";
import { acquire_qbo_request_slot } from "./rate_limiter";
import { get_connection } from "./auth";

// Generic QBO accounting API client. Entity-specific helpers (vendors/vendor_api.ts,
// and later expenses etc.) build on these few calls, so every feature shares one
// token, one rate limiter and one error classification.

const BASE_URLS = {
    sandbox: "https://sandbox-quickbooks.api.intuit.com",
    production: "https://quickbooks.api.intuit.com",
};

// QBO caps query results at 1000 per page.
export const QUERY_PAGE_SIZE = 1000;

// QBO caps a change data capture response at 1000 objects per entity.
export const CDC_MAX_OBJECTS = 1000;

// QBO error codes that are ValidationFaults but resolve on retry. 5010 = stale
// SyncToken (someone edited the entity between our read and write).
const TRANSIENT_FAULT_CODES = new Set(["5010"]);

// What a GET of a missing id returns depends on the entity (checked against the sandbox,
// Nov 2026): Item, Employee, Bill and Purchase give the documented 610 "Object Not
// Found", but Vendor and Customer give 2010 "Request has invalid or unsupported
// property", the same generic code a malformed write gets. So read() doesn't trust the
// code at all and confirms a missing entity with a query.

// QBO caps a batch request at 30 operations.
export const BATCH_MAX_ITEMS = 30;

// One operation in a batch request: bId is ours and comes back on its response, and the
// entity body goes under its entity name (e.g. { bId, operation: "create", Bill: {...} }).
export type qbo_batch_item_request = {
    bId: string;
    operation: "create" | "update" | "delete";
    [entity: string]: unknown;
};

export type qbo_fault = {
    type?: string;
    Error?: { Message?: string; Detail?: string; code?: string }[];
};

// One operation's result: the entity under its name on success, or Fault.
export type qbo_batch_item_response = {
    bId: string;
    Fault?: qbo_fault;
    [entity: string]: unknown;
};

export function fault_str(fault: qbo_fault): string {
    const errs = fault.Error ?? [];
    const detail = errs.map((e) => `${e.code}: ${e.Message ?? ""} - ${e.Detail ?? ""}`).join("; ");
    return `${fault.type ?? "Fault"}: ${detail || "no detail"}`;
}

// Fields every QBO entity carries.
export type qbo_entity = {
    Id: string;
    SyncToken: string;
    MetaData?: { CreateTime: string; LastUpdatedTime: string };
};

// permanent: QBO rejected the data itself (validation, duplicate name) - retrying the
// same payload will fail the same way, so callers record it and move on rather than
// retrying. Everything else (network, 5xx, 429, auth, stale SyncToken) is transient.
export type qbo_api_error = Error & {
    kind: "qbo_api_error";
    status: number;
    fault_type: string;
    codes: string[];
    permanent: boolean;
};

// A real Error (message, stack) with the details tagged on, so it logs like any other.
function make_qbo_api_error(
    message: string,
    status: number,
    fault_type: string,
    codes: string[],
    permanent: boolean
): qbo_api_error {
    const err = new Error(message);
    err.name = "qbo_api_error";
    return Object.assign(err, { kind: "qbo_api_error" as const, status, fault_type, codes, permanent });
}

export function is_qbo_api_error(err: unknown): err is qbo_api_error {
    return err instanceof Error && (err as Partial<qbo_api_error>).kind === "qbo_api_error";
}

function parse_fault(status: number, method: string, path: string, text: string): qbo_api_error {
    let fault_type = "";
    let codes: string[] = [];
    let detail = text;
    try {
        const body = JSON.parse(text);
        const fault = body.Fault ?? body.fault;
        if (fault) {
            fault_type = fault.type ?? "";
            const errs: any[] = fault.Error ?? fault.error ?? [];
            codes = errs.map((e) => String(e.code ?? ""));
            detail = errs.map((e) => `${e.code}: ${e.Message ?? e.message} - ${e.Detail ?? e.detail ?? ""}`).join("; ");
        }
    } catch {
        // Non-JSON body (gateway errors etc.) - keep the raw text.
    }
    const permanent =
        status === 400 && fault_type === "ValidationFault" && !codes.some((c) => TRANSIENT_FAULT_CODES.has(c));
    return make_qbo_api_error(
        `QBO ${method} ${path} ${status} ${fault_type}: ${detail}`,
        status,
        fault_type,
        codes,
        permanent
    );
}

async function qbo_request(method: "GET" | "POST", path: string, params: Record<string, string>, body?: unknown) {
    for (let attempt = 0; ; ++attempt) {
        const conn = await get_connection(attempt > 0);
        const url = new URL(`${BASE_URLS[config.qbo_env]}/v3/company/${conn.realm_id}${path}`);
        url.searchParams.set("minorversion", config.qbo_minor_version);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

        await acquire_qbo_request_slot();
        const resp = await fetch(url.toString(), {
            method,
            headers: {
                Authorization: `Bearer ${conn.access_token}`,
                Accept: "application/json",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        // A 401 with a token we believed valid (revoked, clock skew): force one
        // refresh and retry before treating it as an error.
        if (resp.status === 401 && attempt === 0) {
            wlog(`[qbo] 401 on ${method} ${path} - forcing token refresh and retrying`);
            continue;
        }
        const text = await resp.text();
        if (!resp.ok) throw parse_fault(resp.status, method, path, text);
        return JSON.parse(text);
    }
}

// QBO query language uses single-quoted strings with backslash escapes.
export function q_str(s: string): string {
    return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

// In every function below, `entity` is the QBO entity name as it appears in responses
// ("Vendor", "Purchase", "Bill"); its lowercase form is the REST path segment.

// Returns null when the entity doesn't exist in this realm. `has_active_flag` is for
// name-list entities (Vendor, Customer, Employee, Item): their queries only return
// active rows unless asked, and an inactive entity still exists.
export async function qbo_read<T extends qbo_entity>(
    entity: string,
    id: string,
    has_active_flag = false
): Promise<T | null> {
    try {
        const res = await qbo_request("GET", `/${entity.toLowerCase()}/${encodeURIComponent(id)}`, {});
        return res[entity] as T;
    } catch (err) {
        if (!is_qbo_api_error(err)) throw err;
        // A ValidationFault on a GET is either a missing entity (see above) or a
        // genuinely bad request. A query settles it: nothing found means missing;
        // found means the original error stands. If the query itself fails its error
        // is the one thrown - a transient one (5xx, 429) then gets retried instead of
        // the GET's 400 being recorded as permanent, and a bad id gets QBO's clearer
        // "Invalid ID" message.
        if (err.status === 400 && err.fault_type === "ValidationFault") {
            const where = `${has_active_flag ? "Active in (true, false) and " : ""}Id = ${q_str(id)}`;
            const rows = await qbo_query<qbo_entity>(entity, where, 1, 1);
            if (rows.length === 0) return null;
        }
        throw err;
    }
}

export async function qbo_create<T extends qbo_entity>(entity: string, body: object): Promise<T> {
    const res = await qbo_request("POST", `/${entity.toLowerCase()}`, {}, body);
    return res[entity] as T;
}

// Sparse update: only the fields present in `body` change; everything else on the
// entity is left alone.
export async function qbo_sparse_update<T extends qbo_entity>(
    entity: string,
    id: string,
    sync_token: string,
    body: object
): Promise<T> {
    const res = await qbo_request(
        "POST",
        `/${entity.toLowerCase()}`,
        {},
        { ...body, Id: id, SyncToken: sync_token, sparse: true }
    );
    return res[entity] as T;
}

// Deletes a transaction entity (Bill, Purchase, ...). QBO refuses it when sync_token is
// stale, so a delete never goes through on an entity that changed since it was read.
export async function qbo_delete(entity: string, id: string, sync_token: string): Promise<void> {
    await qbo_request("POST", `/${entity.toLowerCase()}`, { operation: "delete" }, { Id: id, SyncToken: sync_token });
}

// One QBO batch call (up to BATCH_MAX_ITEMS operations). Each item's result comes back
// under its bId - the entity on success, or a Fault that is that item's alone. A thrown
// qbo_api_error means the batch as a whole failed and none of it can be trusted to have
// run (or not run). `params` adds query parameters (e.g. include=allowduplicatedocnum),
// and requestid lets QBO drop a resend of the same batch.
export async function qbo_batch(
    items: qbo_batch_item_request[],
    params: Record<string, string> = {}
): Promise<qbo_batch_item_response[]> {
    if (items.length > BATCH_MAX_ITEMS) throw new Error(`QBO batch of ${items.length} exceeds ${BATCH_MAX_ITEMS}`);
    const res = await qbo_request("POST", "/batch", params, { BatchItemRequest: items });
    return (res.BatchItemResponse ?? []) as qbo_batch_item_response[];
}

// Change data capture: every `entity` created, changed or deleted since `changed_since`.
// QBO only looks back 30 days and returns at most CDC_MAX_OBJECTS per call. A deleted
// entity comes back as just { Id, status: "Deleted", MetaData }, which is the only way
// to see deletes - a query simply stops returning them.
export async function qbo_cdc<T>(entity: string, changed_since: Date): Promise<T[]> {
    const res = await qbo_request("GET", "/cdc", {
        entities: entity,
        changedSince: changed_since.toISOString(),
    });
    const out: T[] = [];
    for (const r of res.CDCResponse ?? []) {
        for (const q of r.QueryResponse ?? []) out.push(...((q[entity] ?? []) as T[]));
    }
    return out;
}

export type qbo_changes<T> = {
    changed: T[]; // created or changed, as they are now
    deleted_ids: string[];
};

// Every `entity` created, changed or deleted since `since` (at most 30 days back). A full
// response is continued from the newest change in it, so an entity can be seen twice - the
// later copy wins.
export async function qbo_cdc_all<T extends qbo_entity>(entity: string, since: Date): Promise<qbo_changes<T>> {
    const by_id = new Map<string, T & { status?: string }>();
    let from = since;
    while (true) {
        const page = await qbo_cdc<T & { status?: string }>(entity, from);
        let newest = from;
        for (const e of page) {
            by_id.set(e.Id, e);
            const at = new Date(e.MetaData?.LastUpdatedTime ?? 0);
            if (at > newest) newest = at;
        }
        if (page.length < CDC_MAX_OBJECTS) break;
        if (newest <= from) throw new Error(`QBO returned ${page.length} ${entity} changes at ${from.toISOString()}`);
        from = newest;
    }
    const all = [...by_id.values()];
    return {
        changed: all.filter((e) => e.status !== "Deleted"),
        deleted_ids: all.filter((e) => e.status === "Deleted").map((e) => e.Id),
    };
}

// One query page. `where` is raw QBO query syntax (quote strings with q_str).
export async function qbo_query<T>(entity: string, where = "", start = 1, max = QUERY_PAGE_SIZE): Promise<T[]> {
    const query = `select * from ${entity}${where ? ` where ${where}` : ""} startposition ${start} maxresults ${max}`;
    const res = await qbo_request("GET", "/query", { query });
    return (res.QueryResponse?.[entity] ?? []) as T[];
}

// Every matching row, paging through QUERY_PAGE_SIZE at a time.
export async function qbo_query_all<T>(entity: string, where = ""): Promise<T[]> {
    const out: T[] = [];
    for (let start = 1; ; start += QUERY_PAGE_SIZE) {
        const page = await qbo_query<T>(entity, where, start);
        out.push(...page);
        if (page.length < QUERY_PAGE_SIZE) return out;
    }
}
