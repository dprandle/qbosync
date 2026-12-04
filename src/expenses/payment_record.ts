import { randomUUID } from "crypto";
import { Double } from "mongodb";
import { type change_info, make_ci, make_ci_now, INVALID_DATETIME } from "../uobj_common";
import { type qbo_purchase, type qbo_purchase_line } from "./purchase_api";

// Uber's payment_record (bi/payment_record.h), as its client stores one. The app loads and
// saves these documents itself, so everything here has to be exactly what it would have
// written: every field present, dates as dates, the amount a double even when it is whole.

// Uber's payment_record_type - PAY_REC_TYPE_EXPENSE.
const PAY_REC_TYPE_EXPENSE = 0;

// Uber's CURRENT_PAYREC_SCHEMA_VERSION.
const PAYREC_SCHEMA_VERSION = 2;

export type payment_record_doc = {
    // "<yyyy/MMMM/dd_ddd of applied_to>/<uuid>" - Uber loads a day's payments by this prefix
    _id: string;
    amount: Double; // dollars
    applied_to: Date; // midnight UTC of the day the payment counts on
    archived_info: change_info;
    category: string; // expenses only
    children_payments: string[];
    cont_id: string; // the contract charged, "" for none yet
    created: change_info;
    custom_params: Record<string, string>;
    last_update: change_info;
    // Set on what we import. Uber leaves the payment out of its analytics until a user has
    // reviewed it, and clears this when they have.
    needs_review: boolean;
    parent_payment: string;
    record_type: number;
    remarks: string;
    schema_version: number;
};

const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// A yyyy-MM-dd date as midnight UTC, or null when it isn't one.
export function parse_txn_date(txn_date: string | undefined): Date | null {
    if (!txn_date || !/^\d{4}-\d{2}-\d{2}$/.test(txn_date)) return null;
    const d = new Date(`${txn_date}T00:00:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d;
}

// Uber's prec_generate_prefix: Qt's "yyyy/MMMM/dd_ddd", e.g. "2026/December/04_Fri".
export function payment_prefix(date: Date): string {
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${date.getUTCFullYear()}/${MONTHS[date.getUTCMonth()]}/${day}_${DAYS[date.getUTCDay()]}`;
}

// What the reviewer has to go on: who was paid, what the line and the transaction say it
// was for, and which card or account paid (which usually says who was travelling).
function make_remarks(purchase: qbo_purchase, line: qbo_purchase_line): string {
    const parts: string[] = [];
    const add = (s: string | undefined) => {
        const t = (s ?? "").trim();
        if (t && !parts.includes(t)) parts.push(t);
    };
    add(purchase.EntityRef?.name);
    add(line.Description);
    add(purchase.PrivateNote);
    if (purchase.AccountRef?.name) add(`Paid from ${purchase.AccountRef.name}`);
    return parts.join(" | ");
}

// The expense one account line of a purchase becomes: no contract yet, and needing review.
// `applied_to` is the purchase's date and `category` the name of the line's account.
export function make_expense_record(
    purchase: qbo_purchase,
    line: qbo_purchase_line,
    applied_to: Date,
    category: string
): payment_record_doc {
    const now_ci = make_ci_now();
    // A credit card refund is money back
    const cents = Math.round(line.Amount * 100) * (purchase.Credit ? -1 : 1);
    return {
        _id: `${payment_prefix(applied_to)}/${randomUUID()}`,
        amount: new Double(cents / 100),
        applied_to,
        archived_info: make_ci("", INVALID_DATETIME),
        category,
        children_payments: [],
        cont_id: "",
        created: now_ci,
        // Uber carries these along when the payment is edited, so the payment can always
        // be traced back to its QuickBooks transaction
        custom_params: { qbo_purchase_id: purchase.Id, qbo_line_id: line.Id ?? "" },
        // Uber only pulls payments whose last_update is after its last look at that day
        last_update: now_ci,
        needs_review: true,
        parent_payment: "",
        record_type: PAY_REC_TYPE_EXPENSE,
        remarks: make_remarks(purchase, line),
        schema_version: PAYREC_SCHEMA_VERSION,
    };
}
