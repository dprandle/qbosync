import { createHash } from "crypto";
import mongo from "../db";
import { type change_info, make_ci_now, INVALID_DATETIME } from "../uobj_common";
import { BILL_STATUS_NONE, BILL_STATUS_CREATED, BILL_STATUS_PARTIALLY_PAID } from "./bill_api";

// The part of Uber's payroll records (payroll_record.h) the bill status pass touches.
// There is one record per worker per payment, and Uber copies a subc's bill onto every
// active record of that subc in the payment - so a bill is always updated on all the
// records that carry its id.
//
// Uber saves whole records from memory and only pulls records whose last_update moved,
// so every write here also sets last_update.

export type payroll_bill = {
    status: number; // Uber's qbo_bill_status - see BILL_STATUS_* in bill_api.ts
    id: string; // QBO bill id, "" when there is no bill
    last_pulled: Date; // when the status last changed
};

export type payroll_record_doc = {
    _id: string; // "<payroll prefix>/<worker>"
    subc_id: string;
    qbb?: payroll_bill; // missing on records older than the field
    archived_info: change_info;
    last_update: change_info;
};

export type payroll_bill_record = Pick<payroll_record_doc, "_id" | "subc_id"> & { qbb: payroll_bill };

const NOT_ARCHIVED = { "archived_info.on": { $lte: INVALID_DATETIME } };
const BILL_PROJECTION = { _id: 1, subc_id: 1, qbb: 1 };

// The payment a record belongs to - everything before the worker part of its id.
export function payroll_prefix(record_id: string): string {
    const slash = record_id.indexOf("/");
    return slash < 0 ? record_id : record_id.slice(0, slash);
}

// Uber's make_qbo_bill_docnum: "PTK" + the pay period's end date (yyMMdd) + "-" + the
// first 8 hex digits of the prefix's SHA1. The prefix starts "yyyyMMdd-yyyyMMdd".
export function make_bill_docnum(prefix: string): string {
    const hash = createHash("sha1").update(prefix, "utf8").digest("hex").slice(0, 8);
    return `PTK${prefix.slice(11, 17)}-${hash}`;
}

// Active records carrying any of `bill_ids`.
export async function load_records_for_bills(bill_ids: string[]): Promise<payroll_bill_record[]> {
    const out: payroll_bill_record[] = [];
    for (const col of mongo.get_payroll_subc_collections()) {
        const docs = await col
            .find({ "qbb.id": { $in: bill_ids }, ...NOT_ARCHIVED }, { projection: BILL_PROJECTION })
            .toArray();
        out.push(...(docs as payroll_bill_record[]));
    }
    return out;
}

// Ids of the bills Uber thinks are still owed (on active records).
export async function load_open_bill_ids(): Promise<string[]> {
    const ids = new Set<string>();
    for (const col of mongo.get_payroll_subc_collections()) {
        const found = await col.distinct("qbb.id", {
            "qbb.status": { $in: [BILL_STATUS_CREATED, BILL_STATUS_PARTIALLY_PAID] },
            ...NOT_ARCHIVED,
        });
        for (const id of found) if (id) ids.add(id);
    }
    return [...ids];
}

// Sets the bill's status on its records that don't have it yet. Returns how many changed.
export async function set_bill_status(bill_id: string, status: number): Promise<number> {
    let n = 0;
    for (const col of mongo.get_payroll_subc_collections()) {
        const now_ci = make_ci_now();
        const res = await col.updateMany(
            { "qbb.id": bill_id, "qbb.status": { $ne: status }, ...NOT_ARCHIVED },
            { $set: { "qbb.status": status, "qbb.last_pulled": now_ci.on, last_update: now_ci } }
        );
        n += res.modifiedCount;
    }
    return n;
}

// Takes a bill that no longer exists off its records - what Uber saves after deleting one.
export async function clear_bill(bill_id: string): Promise<number> {
    let n = 0;
    for (const col of mongo.get_payroll_subc_collections()) {
        const res = await col.updateMany(
            { "qbb.id": bill_id, ...NOT_ARCHIVED },
            {
                $set: {
                    qbb: { status: BILL_STATUS_NONE, id: "", last_pulled: INVALID_DATETIME },
                    last_update: make_ci_now(),
                },
            }
        );
        n += res.modifiedCount;
    }
    return n;
}
