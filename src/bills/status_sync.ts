import mongo from "../db";
import { get_sync_state, save_bill_state, CURSOR_EPOCH } from "../sync_state";
import { track_cursor_floor } from "../alerts";
import { get_connection, is_qbo_not_connected_error } from "../qbo/auth";
import {
    type qbo_bill,
    fetch_bill_changes,
    fetch_bills_by_ids,
    bill_status_from_bill,
    get_bill_log_str,
    to_cents,
    BILL_STATUS_MANUAL_PAID,
} from "./bill_api";
import {
    type payroll_bill_record,
    type payroll_bill_state,
    bill_state_matches,
    payroll_prefix,
    make_bill_docnum,
    load_records_for_bills,
    load_reconcile_bill_ids,
    set_bill_state,
    clear_bill,
} from "./payroll";

// Keeps the bill on Uber's payroll records in step with QuickBooks: its status (paid,
// partly paid, payment removed, or the bill deleted in QuickBooks) and its total and
// balance. Uber sees the writes through its change streams.
//
// Each pass asks QBO for the bills that changed since the last pass and writes a record
// only when its status or amounts differ from the bill's. That is also why the bills Uber creates
// and deletes through us need no special handling: by the time QBO reports them, Uber's
// records either already say the same thing or don't carry the bill id (yet, or any
// more), and nothing is written. Bills that no record carries aren't ours and are ignored.

// Changes are pulled from a little before the last pass, so one that QBO stamped just
// before the pass but hadn't made visible yet isn't missed. Seeing a bill twice is free.
const OVERLAP_MS = 5 * 60 * 1000;

// QBO's change data capture only looks back 30 days. Past this the cursor is useless and
// the pass reconciles instead.
const MAX_CURSOR_AGE_MS = 29 * 24 * 60 * 60 * 1000;

// Whether `bill` is the bill these records expect: the doc number Uber derives from their
// payment, on their subc's linked vendor (the check delete_bill makes). A bill id is only
// unique within a QBO company, so this is what stops a record that came from a different
// company's data (a restored database, the wrong realm) taking another bill's status.
function is_records_bill(bill: qbo_bill, records: payroll_bill_record[], vendor_ids: Map<string, string>): boolean {
    return records.every(
        (r) =>
            bill.DocNumber === make_bill_docnum(payroll_prefix(r._id)) &&
            bill.VendorRef?.value === vendor_ids.get(r.subc_id)
    );
}

async function apply_bill_changes(bills: qbo_bill[], deleted_ids: string[]): Promise<void> {
    const ids = [...bills.map((b) => b.Id), ...deleted_ids];
    if (ids.length === 0) return;

    const by_bill = new Map<string, payroll_bill_record[]>();
    for (const r of await load_records_for_bills(ids)) {
        const list = by_bill.get(r.qbb.id);
        if (list) list.push(r);
        else by_bill.set(r.qbb.id, [r]);
    }
    if (by_bill.size === 0) return;

    const subc_ids = [...new Set([...by_bill.values()].flat().map((r) => r.subc_id))];
    const maps = await mongo
        .get_qbo_map_objects()
        .find({ type: "vendor", our_id: { $in: subc_ids } })
        .toArray();
    const vendor_ids = new Map(maps.map((m) => [m.our_id, m.qbo_id]));

    for (const bill of bills) {
        const records = by_bill.get(bill.Id);
        if (!records) continue;
        if (!is_records_bill(bill, records, vendor_ids)) {
            wlog(
                `[bills] ${get_bill_log_str(bill)} isn't the bill payroll ${payroll_prefix(records[0]._id)} subc ${records[0].subc_id} expects - status left alone`
            );
            continue;
        }
        // A status a user set by hand stays; the amounts are still kept current.
        const manual = records.some((r) => r.qbb.status === BILL_STATUS_MANUAL_PAID);
        const state: payroll_bill_state = {
            status: manual ? BILL_STATUS_MANUAL_PAID : bill_status_from_bill(bill),
            total: to_cents(bill.TotalAmt) / 100,
            balance: to_cents(bill.Balance) / 100,
        };
        if (records.every((r) => bill_state_matches(r.qbb, state))) continue;
        const n = await set_bill_state(bill.Id, state);
        const was = records[0].qbb;
        ilog(
            `[bills] ${get_bill_log_str(bill)}: status ${was.status} -> ${state.status}, total ${was.total ?? "unset"} -> ${state.total}, balance ${was.balance ?? "unset"} -> ${state.balance} on ${n} payroll records`
        );
    }

    for (const id of deleted_ids) {
        const records = by_bill.get(id);
        if (!records) continue;
        const n = await clear_bill(id);
        ilog(
            `[bills] Bill ${id} no longer exists in QuickBooks - removed from ${n} payroll records (payroll ${payroll_prefix(records[0]._id)} subc ${records[0].subc_id})`
        );
    }
}

// Checks every bill Uber still shows as owed against QuickBooks. The delta pass can't
// repair a status after the fact - an Uber client saving a stale copy of a record puts
// the old status back, and QBO won't report that bill again - and it has nothing to go on
// at all without a usable cursor. Bills with no amounts recorded (saved before Uber kept
// them) are checked too, which fills them in.
async function reconcile_open_bills(): Promise<void> {
    const ids = await load_reconcile_bill_ids();
    if (ids.length === 0) return;
    const bills = await fetch_bills_by_ids(ids);
    const found = new Set(bills.map((b) => b.Id));
    await apply_bill_changes(
        bills,
        ids.filter((id) => !found.has(id))
    );
    ilog(`[bills] Reconciled ${ids.length} bills`);
}

// The bills feature's cleanup pass.
export async function run_bill_reconcile(): Promise<void> {
    await reconcile_open_bills();
}

// The bills feature's sync pass. The cursor only moves once a pass has finished, and to
// the time that pass started, so a failed pass is simply repeated.
export async function update_bill_statuses(): Promise<void> {
    // Not connected: leave the cursor where it is and try again next tick. qbo_auth has
    // already alerted.
    try {
        await get_connection();
    } catch (err) {
        if (is_qbo_not_connected_error(err)) {
            wlog(`[bills] ${err.message} - skipping pass`);
            return;
        }
        throw err;
    }

    const started = new Date();
    const cursor = get_sync_state().bills.last_synced;
    try {
        if (!cursor || started.getTime() - cursor.getTime() > MAX_CURSOR_AGE_MS) {
            ilog(
                `[bills] ${cursor ? "Status cursor is too old for QBO's change log" : "No status cursor yet"} - reconciling`
            );
            await reconcile_open_bills();
        } else {
            const { changed, deleted_ids } = await fetch_bill_changes(new Date(cursor.getTime() - OVERLAP_MS));
            await apply_bill_changes(changed, deleted_ids);
        }
    } catch (err) {
        // The cursor stays put and the next tick repeats the pass. A pass that keeps
        // failing is a cursor stuck on the same value, which track_cursor_floor emails
        // about after enough passes in a row.
        await track_cursor_floor("bills", {
            latest_resolved: cursor ?? CURSOR_EPOCH,
            earliest_unresolved: cursor ?? CURSOR_EPOCH,
            earliest_unresolved_detail: `bill status pass failing: ${err instanceof Error ? err.message : String(err)}`,
        });
        throw err;
    }
    save_bill_state({ last_synced: started });
    await track_cursor_floor("bills", { latest_resolved: started, earliest_unresolved: null });
}
