import { qbo_query_all, qbo_cdc_all, q_str, type qbo_entity } from "../qbo/client";

export type qbo_ref = { value: string; name?: string };

// One line of a purchase. Only account lines say which account they were charged to - an
// item line (ItemBasedExpenseLineDetail) goes to whatever account its item is set up with.
export type qbo_purchase_line = {
    Id?: string;
    Amount: number;
    Description?: string;
    DetailType: string;
    AccountBasedExpenseLineDetail?: { AccountRef: qbo_ref };
};

// The subset of the QBO Purchase entity we read: a cash, check or credit card expense.
export type qbo_purchase = qbo_entity & {
    TxnDate?: string; // yyyy-MM-dd
    PaymentType?: string; // Cash, Check or CreditCard
    AccountRef?: qbo_ref; // the bank or card account that paid - not what it was spent on
    EntityRef?: qbo_ref; // the payee
    Credit?: boolean; // a credit card refund: the amounts are money coming back
    DocNumber?: string;
    PrivateNote?: string;
    TotalAmt?: number;
    Line?: qbo_purchase_line[];
};

type qbo_account = qbo_entity & {
    Name: string;
    FullyQualifiedName?: string;
    ParentRef?: qbo_ref;
};

// Every purchase created or changed since `since` (at most 30 days back). Deleted ones
// are left out - an imported expense is never taken back.
export async function fetch_purchase_changes(since: Date): Promise<qbo_purchase[]> {
    return (await qbo_cdc_all<qbo_purchase>("Purchase", since)).changed;
}

// Every purchase dated on or after `date` (yyyy-MM-dd).
export function fetch_purchases_from(date: string): Promise<qbo_purchase[]> {
    return qbo_query_all<qbo_purchase>("Purchase", `TxnDate >= ${q_str(date)}`);
}

// The accounts with any of `root_ids` and every account under them, however deep, as
// account id -> the account's own name ("Airfare", not "Travel:Airfare"). Inactive
// accounts are included: what was charged to one before it was made inactive still counts.
// A transaction only ever names the exact account it was charged to, never a parent.
export async function load_expense_accounts(root_ids: string[]): Promise<Map<string, string>> {
    const accounts = await qbo_query_all<qbo_account>("Account", "Active in (true, false)");
    const by_id = new Map(accounts.map((a) => [a.Id, a]));
    const missing = root_ids.filter((id) => !by_id.has(id));
    if (missing.length > 0) {
        throw new Error(`QBO_EXPENSE_ACCOUNT_IDS has no such account in QuickBooks: ${missing.join(", ")}`);
    }

    const roots = new Set(root_ids);
    const out = new Map<string, string>();
    for (const a of accounts) {
        // Up through the parents until one of ours is found. `seen` is only there so bad
        // data can't loop forever.
        const seen = new Set<string>();
        for (
            let cur: qbo_account | undefined = a;
            cur && !seen.has(cur.Id);
            cur = by_id.get(cur.ParentRef?.value ?? "")
        ) {
            if (roots.has(cur.Id)) {
                out.set(a.Id, a.Name);
                break;
            }
            seen.add(cur.Id);
        }
    }
    return out;
}

export function get_purchase_log_str(p: qbo_purchase): string {
    return `purchase ${p.Id} (${p.TxnDate ?? "no date"}, ${p.EntityRef?.name ?? "no payee"}, total ${p.TotalAmt})`;
}
