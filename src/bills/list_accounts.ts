import "../global_setup";
import { config } from "../config";
import { qbo_query_all, type qbo_entity } from "../qbo/client";

// npm run list_accounts: prints the accounts a bill can use, with the Ids that go in
// QBO_BILL_EXPENSE_ACCOUNT_ID (an Expense / Cost of Goods Sold / Other Expense account) and
// QBO_BILL_AP_ACCOUNT_ID (an Accounts Payable account), and in QBO_EXPENSE_ACCOUNT_IDS
// (the accounts expenses are imported from, each with the accounts listed under it). QuickBooks doesn't show account Ids
// for income and expense accounts anywhere in its UI. Only reads from QBO, so it is safe to
// run while the service is up.

type qbo_account = qbo_entity & {
    Name: string;
    FullyQualifiedName?: string;
    AccountType: string;
    AccountSubType?: string;
    Active: boolean;
};

const BILL_ACCOUNT_TYPES = ["Expense", "Cost of Goods Sold", "Other Expense", "Accounts Payable"];

async function main(): Promise<void> {
    ilog(`[accounts] QBO_ENV=${config.qbo_env}`);
    const accounts = await qbo_query_all<qbo_account>(
        "Account",
        `AccountType in (${BILL_ACCOUNT_TYPES.map((t) => `'${t}'`).join(", ")})`
    );
    if (accounts.length === 0) {
        ilog("[accounts] No expense or accounts payable accounts found");
        return;
    }

    const configured = new Map([
        [config.qbo_bill_expense_account_id, "<- QBO_BILL_EXPENSE_ACCOUNT_ID"],
        [config.qbo_bill_ap_account_id, "<- QBO_BILL_AP_ACCOUNT_ID"],
    ]);
    for (const id of config.qbo_expense_account_ids) {
        const mark = configured.get(id);
        configured.set(id, `${mark ? `${mark} ` : ""}<- QBO_EXPENSE_ACCOUNT_IDS`);
    }
    const id_w = Math.max(2, ...accounts.map((a) => a.Id.length));
    const name_w = Math.max(4, ...accounts.map((a) => (a.FullyQualifiedName ?? a.Name).length));
    for (const type of BILL_ACCOUNT_TYPES) {
        const rows = accounts
            .filter((a) => a.AccountType === type)
            .sort((a, b) => (a.FullyQualifiedName ?? a.Name).localeCompare(b.FullyQualifiedName ?? b.Name));
        if (rows.length === 0) continue;
        ilog(`\n${type}`);
        ilog(`  ${"Id".padEnd(id_w)}  ${"Name".padEnd(name_w)}  Sub type`);
        for (const a of rows) {
            const mark = configured.get(a.Id) ?? "";
            ilog(
                `  ${a.Id.padEnd(id_w)}  ${(a.FullyQualifiedName ?? a.Name).padEnd(name_w)}  ${a.AccountSubType ?? ""} ${mark}`.trimEnd()
            );
        }
    }
}

main().catch((err) => {
    elog("[accounts] Failed:", err);
    process.exit(1);
});
