import mongo from "../db";
import { qbo_client } from "../qbo/client";
import { get_bill, bill_has_payment, get_bill_log_str } from "./bill_api";

// Deletes one bill Uber created (zetrick-api's POST /quickbooks/bills/delete), but only
// while nothing has been paid on it. Uber only offers the delete for bills it last saw as
// unpaid, but its status can be stale, so the check that counts is the one here against
// the live bill. QBO also refuses the delete if the bill changes (a payment is applied)
// between our read and the delete, since the delete carries the SyncToken we read.
//
// The request names the doc number and subc it expects the bill to belong to, and the
// bill must match both - so an Uber bill id that went wrong can never delete some other
// bill in the books.

export type bill_delete_request = {
    bill_id: string;
    doc_number: string;
    subc_id: string;
    // "Full Name <email>" of the Uber user asking, for the log
    requested_by?: string;
};

// deleted:   the bill was deleted
// not_found: there is no such bill (already deleted) - nothing to do
// paid:      something has been paid on the bill - not deleted; total and balance are set
// mismatch:  the bill isn't the one described (doc number or vendor differ) - not deleted
export type bill_delete_result = {
    result: "deleted" | "not_found" | "paid" | "mismatch";
    message: string;
    total?: number;
    balance?: number;
};

export async function delete_bill(qbo: qbo_client, req: bill_delete_request): Promise<bill_delete_result> {
    const bill = await get_bill(qbo, req.bill_id);
    if (!bill) {
        ilog(`[bills] Delete of bill ${req.bill_id}: not found`);
        return { result: "not_found", message: `QuickBooks bill ${req.bill_id} does not exist` };
    }

    const mapping = await mongo.get_qbo_map_objects().findOne({ type: "vendor", our_id: req.subc_id });
    if (bill.DocNumber !== req.doc_number || !mapping || bill.VendorRef?.value !== mapping.qbo_id) {
        wlog(
            `[bills] Refusing delete of ${get_bill_log_str(bill)}: expected doc number ${req.doc_number} for subc ${req.subc_id} (vendor ${mapping?.qbo_id ?? "none"})`
        );
        return {
            result: "mismatch",
            message: `QuickBooks bill ${req.bill_id} does not belong to this payment and subcontractor - it was not deleted`,
        };
    }

    if (bill_has_payment(bill)) {
        ilog(`[bills] Refusing delete of paid ${get_bill_log_str(bill)} (balance ${bill.Balance})`);
        return {
            result: "paid",
            message: `QuickBooks bill ${req.bill_id} has payments applied (balance ${bill.Balance} of ${bill.TotalAmt}) - it was not deleted`,
            total: bill.TotalAmt ?? 0,
            balance: bill.Balance ?? 0,
        };
    }

    await qbo.delete("Bill", bill.Id, bill.SyncToken);
    ilog(`[bills] Deleted ${get_bill_log_str(bill)} for ${req.requested_by || "unknown user"}`);
    return { result: "deleted", message: `Deleted QuickBooks bill ${req.bill_id}` };
}
