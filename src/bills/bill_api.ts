import { qbo_read, qbo_query_all, qbo_query, qbo_cdc, q_str, CDC_MAX_OBJECTS, type qbo_entity } from "../qbo/client";

// The subset of the QBO Bill entity we read or write.
export type qbo_bill = qbo_entity & {
    VendorRef: { value: string; name?: string };
    DocNumber?: string;
    TxnDate?: string;
    DueDate?: string;
    TotalAmt?: number;
    Balance?: number;
    PrivateNote?: string;
    APAccountRef?: { value: string; name?: string };
    Line: qbo_bill_line[];
    // Payments (BillPaymentCheck, BillPaymentCreditCard) and other transactions linked to
    // the bill. Read only for us.
    LinkedTxn?: { TxnId: string; TxnType: string }[];
};

export type qbo_bill_line = {
    DetailType: "AccountBasedExpenseLineDetail";
    Amount: number;
    Description?: string;
    AccountBasedExpenseLineDetail: { AccountRef: { value: string } };
};

export type qbo_bill_write = Omit<qbo_bill, "Id" | "SyncToken" | "MetaData" | "TotalAmt" | "Balance" | "LinkedTxn">;

// Returns null when the bill doesn't exist (deleted, or wrong realm).
export function get_bill(id: string): Promise<qbo_bill | null> {
    return qbo_read<qbo_bill>("Bill", id);
}

// Whether anything has been paid on the bill - a payment linked to it, or a balance below
// its total (a vendor credit applied to it lowers the balance too).
export function bill_has_payment(b: qbo_bill): boolean {
    const paid_link = (b.LinkedTxn ?? []).some((t) => t.TxnType.startsWith("BillPayment"));
    return paid_link || to_cents(b.TotalAmt) !== to_cents(b.Balance);
}

// Bills with any of `doc_numbers` (every vendor). One query per doc number - an Uber
// request normally has a single one (every bill from a payment shares it), and "=" is the
// filter QBO is sure to support on DocNumber. Callers match on VendorRef, since a doc
// number is only unique per vendor.
export async function fetch_bills_by_doc_numbers(doc_numbers: string[]): Promise<qbo_bill[]> {
    const out: qbo_bill[] = [];
    for (const dn of doc_numbers) {
        out.push(...(await qbo_query_all<qbo_bill>("Bill", `DocNumber = ${q_str(dn)}`)));
    }
    return out;
}

// Uber's qbo_bill_status (payroll_record.h), stored as an int on its payroll records - so
// the values must stay as they are there.
export const BILL_STATUS_NONE = 0;
export const BILL_STATUS_CREATED = 1;
export const BILL_STATUS_PAID = 2;
export const BILL_STATUS_ERROR = 3;
export const BILL_STATUS_PARTIALLY_PAID = 4;
// Set by a user in Uber, never from the bill.
export const BILL_STATUS_MANUAL_PAID = 5;

// A QBO amount in whole cents, for comparing.
export function to_cents(amount: number | undefined): number {
    return Math.round((amount ?? 0) * 100);
}

// The status Uber shows for a bill that exists - the same rule as its
// qbo_bill_status_from_amounts.
export function bill_status_from_bill(b: qbo_bill): number {
    if (to_cents(b.Balance) <= 0) return BILL_STATUS_PAID;
    return bill_has_payment(b) ? BILL_STATUS_PARTIALLY_PAID : BILL_STATUS_CREATED;
}

// Bills with any of `ids`. An id that isn't returned doesn't exist (deleted).
export async function fetch_bills_by_ids(ids: string[]): Promise<qbo_bill[]> {
    const out: qbo_bill[] = [];
    for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        out.push(...(await qbo_query<qbo_bill>("Bill", `Id in (${chunk.map(q_str).join(", ")})`)));
    }
    return out;
}

export type bill_changes = {
    changed: qbo_bill[]; // created or changed, as they are now
    deleted_ids: string[];
};

// Every bill created, changed or deleted since `since` (at most 30 days back). A full
// response is continued from the newest change in it, so a bill can be seen twice - the
// later copy wins.
export async function fetch_bill_changes(since: Date): Promise<bill_changes> {
    const by_id = new Map<string, qbo_bill & { status?: string }>();
    let from = since;
    while (true) {
        const page = await qbo_cdc<qbo_bill & { status?: string }>("Bill", from);
        let newest = from;
        for (const b of page) {
            by_id.set(b.Id, b);
            const at = new Date(b.MetaData?.LastUpdatedTime ?? 0);
            if (at > newest) newest = at;
        }
        if (page.length < CDC_MAX_OBJECTS) break;
        if (newest <= from) throw new Error(`QBO returned ${page.length} bill changes at ${from.toISOString()}`);
        from = newest;
    }
    const all = [...by_id.values()];
    return {
        changed: all.filter((b) => b.status !== "Deleted"),
        deleted_ids: all.filter((b) => b.status === "Deleted").map((b) => b.Id),
    };
}

export function get_bill_log_str(b: qbo_bill): string {
    return `bill ${b.Id} (${b.DocNumber ?? "no doc number"}, vendor ${b.VendorRef?.value}, total ${b.TotalAmt})`;
}
