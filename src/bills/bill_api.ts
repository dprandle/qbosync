import { qbo_client, q_str, type qbo_entity } from "../qbo/client";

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
export function get_bill(qbo: qbo_client, id: string): Promise<qbo_bill | null> {
    return qbo.read<qbo_bill>("Bill", id);
}

// Whether anything has been paid on the bill - a payment linked to it, or a balance below
// its total (a vendor credit applied to it lowers the balance too).
export function bill_has_payment(b: qbo_bill): boolean {
    const paid_link = (b.LinkedTxn ?? []).some((t) => t.TxnType.startsWith("BillPayment"));
    return paid_link || Math.round((b.TotalAmt ?? 0) * 100) !== Math.round((b.Balance ?? 0) * 100);
}

// Bills with any of `doc_numbers` (every vendor). One query per doc number - an Uber
// request normally has a single one (every bill from a payment shares it), and "=" is the
// filter QBO is sure to support on DocNumber. Callers match on VendorRef, since a doc
// number is only unique per vendor.
export async function fetch_bills_by_doc_numbers(qbo: qbo_client, doc_numbers: string[]): Promise<qbo_bill[]> {
    const out: qbo_bill[] = [];
    for (const dn of doc_numbers) {
        out.push(...(await qbo.query_all<qbo_bill>("Bill", `DocNumber = ${q_str(dn)}`)));
    }
    return out;
}

export function get_bill_log_str(b: qbo_bill): string {
    return `bill ${b.Id} (${b.DocNumber ?? "no doc number"}, vendor ${b.VendorRef?.value}, total ${b.TotalAmt})`;
}
