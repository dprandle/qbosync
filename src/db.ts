import { MongoClient, Db, Collection, ClientSession } from "mongodb";
import { config } from "./config";
import { type qbo_object_map } from "./qbo/object_map";
import { type subc_doc, type hresource_doc } from "./vendors/subc";
import { type payroll_record_doc } from "./bills/payroll";
import { type payment_record_doc } from "./expenses/payment_record";

let client: MongoClient;
let db: Db;

async function connect(): Promise<void> {
    client = new MongoClient(config.mongo_uri, { appName: `qbosync-${config.qbo_env}` });
    await client.connect();
    db = client.db(config.mongo_db_name);
    ilog(`[startup] Connected to MongoDB: ${config.mongo_db_name}`);
}

async function disconnect(): Promise<void> {
    await client.close();
}

// Runs fn inside a multi-document transaction. withTransaction may re-invoke fn on
// transient errors, so fn must be safe to retry. Requires a replica set / mongos.
async function with_transaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return client.withSession((session) => session.withTransaction((s) => fn(s)));
}

function get_db(): Db {
    return db;
}

// No indexes are created here - Uber's mongo/mongosh_scripts/collection_meta.js is the one
// place that does. The mapping relies on its two unique indexes (type + qbo_id, type +
// our_id), so a subc can never be linked to two vendors (or a vendor to two subcs), even
// if bootstrap and the sync race or a bug double-inserts.
function get_qbo_map_objects(): Collection<qbo_object_map> {
    return db.collection<qbo_object_map>("qbo_object_map");
}

function get_subcs(): Collection<subc_doc> {
    return db.collection<subc_doc>("subcontractor");
}

function get_hresources(): Collection<hresource_doc> {
    return db.collection<hresource_doc>("hresource");
}

// Uber's subcontractor payroll records - the only ones that carry a QuickBooks bill.
// Completing a payment moves its records from the first collection to the second. The
// bill status pass finds records by "qbb.id", which Uber's collection_meta.js indexes.
const PAYROLL_SUBC_COLLECTIONS = ["payroll_record/Active-subc", "payroll_record/Completed-subc"];

function get_payroll_subc_collections(): Collection<payroll_record_doc>[] {
    return PAYROLL_SUBC_COLLECTIONS.map((name) => db.collection<payroll_record_doc>(name));
}

// Uber's payments and expenses. Expenses are only ever inserted here (expenses/import.ts).
function get_payment_records(): Collection<payment_record_doc> {
    return db.collection<payment_record_doc>("payment_record");
}

const mongo = {
    connect,
    disconnect,
    with_transaction,
    get_db,
    get_qbo_map_objects,
    get_subcs,
    get_hresources,
    get_payroll_subc_collections,
    get_payment_records,
};

export default mongo;
