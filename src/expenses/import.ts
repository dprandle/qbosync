import mongo from "../db";
import { config } from "../config";
import { get_sync_state, save_expense_state, CURSOR_EPOCH } from "../sync_state";
import { track_cursor_floor } from "../alerts";
import { get_connection, is_qbo_not_connected_error } from "../qbo/auth";
import { create_qbo_object_map_item } from "../qbo/object_map";
import {
    type qbo_purchase,
    fetch_purchase_changes,
    fetch_purchases_from,
    load_expense_accounts,
    get_purchase_log_str,
} from "./purchase_api";
import { type payment_record_doc, make_expense_record, parse_txn_date } from "./payment_record";

// Imports QuickBooks purchases charged to the configured accounts (QBO_EXPENSE_ACCOUNT_IDS
// and everything under them) into Uber as expenses that need review: one payment record
// per matching line, with no contract. A user in Uber assigns the contract/s and marks the
// expense reviewed, and until then Uber leaves it out of its analytics.
//
// A purchase is imported once and that is all we ever do with it. Its payment records are
// Uber's from then on - they are never updated or removed here, whatever happens to the
// purchase in QuickBooks afterwards, and the user may change or delete them freely. What
// stops a second import is a qbo_object_map row per purchase (type "expense"), not the
// payment records themselves, which Uber gives a new id when their date is edited.
//
// A purchase with no line on our accounts leaves no row, so it is imported if it is later
// recategorised onto one. The other way round is not picked up: a line added to a purchase
// that has already been imported.

// Changes are pulled from a little before the last pass, so one that QBO stamped just
// before the pass but hadn't made visible yet isn't missed. Seeing a purchase twice is free.
const OVERLAP_MS = 5 * 60 * 1000;

// QBO's change data capture only looks back 30 days. Past this the cursor is useless and
// the pass looks at everything from the start date instead.
const MAX_CURSOR_AGE_MS = 29 * 24 * 60 * 60 * 1000;

const DUPLICATE_KEY = 11000;

function is_duplicate_key_error(err: unknown): boolean {
    return (err as { code?: number } | null)?.code === DUPLICATE_KEY;
}

// The payment records for `purchase`: one per non-zero line on an account in `accounts`
// (account id -> name).
function make_records(purchase: qbo_purchase, accounts: Map<string, string>): payment_record_doc[] {
    const applied_to = parse_txn_date(purchase.TxnDate);
    if (!applied_to) return [];
    const out: payment_record_doc[] = [];
    for (const line of purchase.Line ?? []) {
        const account_id = line.AccountBasedExpenseLineDetail?.AccountRef?.value;
        const category = account_id ? accounts.get(account_id) : undefined;
        if (category === undefined || Math.round(line.Amount * 100) === 0) continue;
        out.push(make_expense_record(purchase, line, applied_to, category));
    }
    return out;
}

// Imports the ones of `purchases` that haven't been. Returns how many were.
async function import_purchases(purchases: qbo_purchase[], accounts: Map<string, string>): Promise<number> {
    // The change feed returns every purchase that changed, of any date
    const in_range = purchases.filter((p) => (p.TxnDate ?? "") >= config.qbo_expense_start_date);
    if (in_range.length === 0) return 0;

    const map_col = mongo.get_qbo_map_objects();
    const done = await map_col
        .find({ type: "expense", qbo_id: { $in: in_range.map((p) => p.Id) } }, { projection: { qbo_id: 1 } })
        .toArray();
    const imported = new Set(done.map((m) => m.qbo_id));

    let n = 0;
    for (const purchase of in_range) {
        if (imported.has(purchase.Id)) continue;
        const records = make_records(purchase, accounts);
        if (records.length === 0) continue;

        const map_item = create_qbo_object_map_item(
            purchase.Id,
            records[0]._id,
            "expense",
            new Date(purchase.MetaData?.LastUpdatedTime ?? Date.now()),
            ""
        );
        try {
            // Together or not at all: records without the row would be imported again, and
            // the row without the records would mean they never are.
            await mongo.with_transaction(async (session) => {
                await map_col.insertOne(map_item, { session });
                await mongo.get_payment_records().insertMany(records, { session });
            });
        } catch (err) {
            // The unique index on type + qbo_id: something else imported it first
            if (is_duplicate_key_error(err)) {
                wlog(`[expenses] ${get_purchase_log_str(purchase)} was already imported - skipping`);
                continue;
            }
            throw err;
        }
        ++n;
        ilog(
            `[expenses] Imported ${get_purchase_log_str(purchase)} as ${records.length} payment record(s): ${records.map((r) => `${r._id} ${r.category} ${r.amount.valueOf()}`).join(", ")}`
        );
    }
    return n;
}

// The expenses feature's sync pass. The cursor only moves once a pass has finished, and to
// the time that pass started, so a failed pass is simply repeated - what it did import is
// skipped the next time.
export async function import_expenses(): Promise<void> {
    // Not connected: leave the cursor where it is and try again next tick. qbo_auth has
    // already alerted.
    try {
        await get_connection();
    } catch (err) {
        if (is_qbo_not_connected_error(err)) {
            wlog(`[expenses] ${err.message} - skipping pass`);
            return;
        }
        throw err;
    }

    const started = new Date();
    const state = get_sync_state().expenses;
    const cursor = state.last_synced;
    const start_date = config.qbo_expense_start_date;
    try {
        const accounts = await load_expense_accounts(config.qbo_expense_account_ids);
        let purchases: qbo_purchase[];
        if (!cursor || state.start_date !== start_date || started.getTime() - cursor.getTime() > MAX_CURSOR_AGE_MS) {
            const why = !cursor
                ? "No import cursor yet"
                : state.start_date !== start_date
                  ? `Start date changed from ${state.start_date || "unset"} to ${start_date}`
                  : "Import cursor is too old for QBO's change log";
            ilog(`[expenses] ${why} - checking every purchase from ${start_date} (${accounts.size} accounts)`);
            purchases = await fetch_purchases_from(start_date);
        } else {
            purchases = await fetch_purchase_changes(new Date(cursor.getTime() - OVERLAP_MS));
        }
        const n = await import_purchases(purchases, accounts);
        if (n > 0) ilog(`[expenses] Imported ${n} of ${purchases.length} purchase(s) looked at`);
    } catch (err) {
        // The cursor stays put and the next tick repeats the pass. A pass that keeps
        // failing is a cursor stuck on the same value, which track_cursor_floor emails
        // about after enough passes in a row.
        await track_cursor_floor("expenses", {
            latest_resolved: cursor ?? CURSOR_EPOCH,
            earliest_unresolved: cursor ?? CURSOR_EPOCH,
            earliest_unresolved_detail: `expense import pass failing: ${err instanceof Error ? err.message : String(err)}`,
        });
        throw err;
    }
    save_expense_state({ last_synced: started, start_date });
    await track_cursor_floor("expenses", { latest_resolved: started, earliest_unresolved: null });
}
