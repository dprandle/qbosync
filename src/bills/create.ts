import { randomUUID } from "crypto";
import mongo from "../db";
import { config } from "../config";
import { qbo_client, BATCH_MAX_ITEMS, fault_str, type qbo_batch_item_request } from "../qbo/client";
import { fetch_vendors_by_ids, type qbo_vendor } from "../vendors/vendor_api";
import { fetch_bills_by_doc_numbers, get_bill_log_str, type qbo_bill, type qbo_bill_write } from "./bill_api";

// Creates bills for Uber in one request (zetrick-api's POST /quickbooks/bills). Uber sends
// one bill per subcontractor per payment, and every bill from a payment shares its
// doc_number - with the vendor that identifies the bill. A bill that already exists for
// the doc number and vendor is returned instead of created, so a resend (PTK never got
// the response, its save failed, someone clicked again) can't create a duplicate.
//
// Each bill gets its own result, in request order. Problems with one bill (no vendor,
// bad data, QBO rejecting it) are that bill's result and never fail the others.

export type bill_create_item = {
    ref: string;
    subc_id: string;
    doc_number: string;
    txn_date: string;
    due_date: string;
    amount: number;
    description: string;
    private_note: string;
};

export type bill_error_code = "NO_VENDOR" | "VENDOR_INACTIVE" | "VALIDATION" | "QBO_ERROR";

export type bill_create_result =
    | {
          ref: string;
          status: "created" | "exists";
          bill_id: string;
          doc_number: string;
          total: number;
          balance: number;
      }
    | { ref: string; status: "error"; error_code: bill_error_code; message: string };

// A request we can't act on at all (missing config) - the route answers it with a 500.
export class bill_config_error extends Error {
    constructor(message: string) {
        super(message);
        this.name = "bill_config_error";
    }
}

// QBO limits (Bill.DocNumber is 21 characters, PrivateNote 4000, line Description 4000).
const MAX_DOC_NUMBER = 21;
const MAX_NOTE = 4000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validation_error(item: bill_create_item): string | null {
    const errs: string[] = [];
    if (!item.subc_id) errs.push("subc_id is required");
    if (!item.doc_number) errs.push("doc_number is required");
    else if (item.doc_number.length > MAX_DOC_NUMBER) errs.push(`doc_number is over ${MAX_DOC_NUMBER} characters`);
    if (!DATE_RE.test(item.txn_date ?? "")) errs.push("txn_date must be yyyy-MM-dd");
    if (item.due_date && !DATE_RE.test(item.due_date)) errs.push("due_date must be yyyy-MM-dd");
    if (typeof item.amount !== "number" || !Number.isFinite(item.amount) || item.amount <= 0)
        errs.push("amount must be a positive number");
    if ((item.description ?? "").length > MAX_NOTE) errs.push(`description is over ${MAX_NOTE} characters`);
    if ((item.private_note ?? "").length > MAX_NOTE) errs.push(`private_note is over ${MAX_NOTE} characters`);
    return errs.length > 0 ? errs.join("; ") : null;
}

function round_cents(n: number): number {
    return Math.round(n * 100) / 100;
}

function bill_key(doc_number: string, vendor_id: string): string {
    return `${doc_number}\u0000${vendor_id}`;
}

function ok_result(ref: string, status: "created" | "exists", bill: qbo_bill): bill_create_result {
    return {
        ref,
        status,
        bill_id: bill.Id,
        doc_number: bill.DocNumber ?? "",
        total: bill.TotalAmt ?? 0,
        balance: bill.Balance ?? 0,
    };
}

function build_bill(item: bill_create_item, vendor: qbo_vendor): qbo_bill_write {
    const bill: qbo_bill_write = {
        VendorRef: { value: vendor.Id },
        DocNumber: item.doc_number,
        TxnDate: item.txn_date,
        DueDate: item.due_date || item.txn_date,
        PrivateNote: item.private_note || undefined,
        Line: [
            {
                DetailType: "AccountBasedExpenseLineDetail",
                Amount: round_cents(item.amount),
                Description: item.description || undefined,
                AccountBasedExpenseLineDetail: { AccountRef: { value: config.qbo_bill_expense_account_id } },
            },
        ],
    };
    if (config.qbo_bill_ap_account_id) bill.APAccountRef = { value: config.qbo_bill_ap_account_id };
    return bill;
}

// The QBO vendor linked to each subc (by subc id), active or not. A subc with no mapping,
// or whose mapped vendor no longer exists, is left out.
async function load_vendors(qbo: qbo_client, subc_ids: string[]): Promise<Map<string, qbo_vendor>> {
    const maps = await mongo
        .get_qbo_map_objects()
        .find({ type: "vendor", our_id: { $in: subc_ids } })
        .toArray();
    const vendors = await fetch_vendors_by_ids(
        qbo,
        maps.map((m) => m.qbo_id)
    );
    const by_id = new Map(vendors.map((v) => [v.Id, v]));
    const out = new Map<string, qbo_vendor>();
    for (const m of maps) {
        const v = by_id.get(m.qbo_id);
        if (v) out.set(m.our_id, v);
    }
    return out;
}

export async function create_bills(qbo: qbo_client, items: bill_create_item[]): Promise<bill_create_result[]> {
    if (!config.qbo_bill_expense_account_id) {
        throw new bill_config_error("QBO_BILL_EXPENSE_ACCOUNT_ID is not set in qbosync - bills cannot be created");
    }

    const results = new Map<string, bill_create_result>();
    const fail = (ref: string, error_code: bill_error_code, message: string) => {
        results.set(ref, { ref, status: "error", error_code, message });
        wlog(`[bills] ${ref}: ${error_code} - ${message}`);
    };

    // Per bill validation. A repeated ref is dropped so it can't create a second bill.
    const pending: bill_create_item[] = [];
    const order: string[] = [];
    for (const item of items) {
        if (results.has(item.ref) || pending.some((p) => p.ref === item.ref)) {
            wlog(`[bills] Ignoring repeated ref ${item.ref}`);
            continue;
        }
        order.push(item.ref);
        const err = validation_error(item);
        if (err) fail(item.ref, "VALIDATION", err);
        else pending.push(item);
    }

    // Vendors
    const vendors =
        pending.length > 0 ? await load_vendors(qbo, [...new Set(pending.map((i) => i.subc_id))]) : new Map();
    const with_vendor: { item: bill_create_item; vendor: qbo_vendor }[] = [];
    for (const item of pending) {
        const vendor = vendors.get(item.subc_id);
        if (!vendor) fail(item.ref, "NO_VENDOR", `No QuickBooks vendor linked to subcontractor ${item.subc_id}`);
        else if (!vendor.Active)
            fail(item.ref, "VENDOR_INACTIVE", `QuickBooks vendor "${vendor.DisplayName}" is inactive`);
        else with_vendor.push({ item, vendor });
    }

    // Bills that already exist for the doc number and vendor
    const existing = new Map<string, qbo_bill>();
    const doc_numbers = [...new Set(with_vendor.map((w) => w.item.doc_number))];
    if (doc_numbers.length > 0) {
        for (const b of await fetch_bills_by_doc_numbers(qbo, doc_numbers)) {
            if (b.DocNumber && b.VendorRef?.value) existing.set(bill_key(b.DocNumber, b.VendorRef.value), b);
        }
    }
    const to_create: { item: bill_create_item; vendor: qbo_vendor }[] = [];
    for (const w of with_vendor) {
        const b = existing.get(bill_key(w.item.doc_number, w.vendor.Id));
        if (!b) {
            to_create.push(w);
            continue;
        }
        if (round_cents(b.TotalAmt ?? 0) !== round_cents(w.item.amount)) {
            wlog(
                `[bills] ${w.item.ref}: existing ${get_bill_log_str(b)} total differs from requested ${w.item.amount}`
            );
        }
        ilog(`[bills] ${w.item.ref}: already exists as ${get_bill_log_str(b)}`);
        results.set(w.item.ref, ok_result(w.item.ref, "exists", b));
    }

    // Create the rest in batches. Every bill from a payment shares a doc number (unique per
    // vendor only), so QBO's company-wide duplicate doc number check has to be turned off -
    // the existing bill check above is what prevents duplicates.
    for (let i = 0; i < to_create.length; i += BATCH_MAX_ITEMS) {
        const chunk = to_create.slice(i, i + BATCH_MAX_ITEMS);
        const reqs: qbo_batch_item_request[] = chunk.map((w, j) => ({
            bId: String(j),
            operation: "create",
            Bill: build_bill(w.item, w.vendor),
        }));
        try {
            const resps = await qbo.batch(reqs, { requestid: randomUUID(), include: "allowduplicatedocnum" });
            const by_bid = new Map(resps.map((r) => [r.bId, r]));
            chunk.forEach((w, j) => {
                const r = by_bid.get(String(j));
                const bill = r?.Bill as qbo_bill | undefined;
                if (bill?.Id) {
                    ilog(`[bills] ${w.item.ref}: created ${get_bill_log_str(bill)}`);
                    results.set(w.item.ref, ok_result(w.item.ref, "created", bill));
                } else {
                    fail(
                        w.item.ref,
                        "QBO_ERROR",
                        r?.Fault ? fault_str(r.Fault) : "QuickBooks returned no result for this bill"
                    );
                }
            });
        } catch (err) {
            // The whole batch failed. Some of it may still have been created - a resend finds
            // those through the existing bill check, so reporting them as errors is safe.
            const msg = err instanceof Error ? err.message : String(err);
            elog(`[bills] Batch of ${chunk.length} bills failed: ${msg}`);
            for (const w of chunk) fail(w.item.ref, "QBO_ERROR", msg);
        }
    }

    return order.map((ref) => results.get(ref)!);
}
