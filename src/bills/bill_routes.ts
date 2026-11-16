import { FastifyInstance } from "fastify";
import { qbo_client, qbo_api_error } from "../qbo/client";
import { qbo_not_connected_error } from "../qbo/auth";
import { create_bills, type bill_create_item } from "./create";
import { delete_bill, type bill_delete_request } from "./delete";
import { run_bill_write } from "./lock";

// Bill routes behind zetrick-api's /quickbooks/bills, which authenticates Uber and
// relays the status and body back unchanged. Registered under the /bills prefix by
// api_server.ts.

const qbo = new qbo_client();

// Only the envelope is checked here. Each bill's fields are validated by create_bills so a
// bad bill is that bill's error rather than a 400 for the whole request.
const create_body_schema = {
    type: "object",
    required: ["bills"],
    properties: {
        requested_by: { type: "string" },
        bills: {
            type: "array",
            maxItems: 500,
            items: {
                type: "object",
                required: ["ref"],
                properties: {
                    ref: { type: "string", minLength: 1 },
                    subc_id: { type: "string" },
                    doc_number: { type: "string" },
                    txn_date: { type: "string" },
                    due_date: { type: "string" },
                    amount: { type: "number" },
                    description: { type: "string" },
                    private_note: { type: "string" },
                },
            },
        },
    },
} as const;

const delete_body_schema = {
    type: "object",
    required: ["bill_id", "doc_number", "subc_id"],
    properties: {
        bill_id: { type: "string", minLength: 1 },
        doc_number: { type: "string", minLength: 1 },
        subc_id: { type: "string", minLength: 1 },
        requested_by: { type: "string" },
    },
} as const;

export async function bill_routes(app: FastifyInstance): Promise<void> {
    // 200 with one result per bill whenever the request itself was processed - see
    // create.ts for the result shapes. Non-2xx with { message } when it couldn't be.
    app.post<{ Body: { bills: bill_create_item[]; requested_by?: string } }>(
        "/",
        { schema: { body: create_body_schema } },
        async (req, reply) => {
            const { bills } = req.body;
            const by = req.body.requested_by || "unknown user";
            ilog(`[api] Creating ${bills.length} bills for ${by}`);
            try {
                return { results: await run_bill_write(() => create_bills(qbo, bills)) };
            } catch (err) {
                if (err instanceof qbo_not_connected_error) {
                    return reply.code(503).send({ message: err.message });
                }
                elog(`[api] Bill creation failed: ${err}`);
                const status = err instanceof qbo_api_error ? 502 : 500;
                return reply.code(status).send({ message: String(err instanceof Error ? err.message : err) });
            }
        }
    );

    // 200 with { result, message } whenever the bill was looked at - see delete.ts. Only
    // "deleted" removed anything. Non-2xx with { message } when it couldn't be checked.
    app.post<{ Body: bill_delete_request }>("/delete", { schema: { body: delete_body_schema } }, async (req, reply) => {
        ilog(`[api] Deleting bill ${req.body.bill_id} for ${req.body.requested_by || "unknown user"}`);
        try {
            return await run_bill_write(() => delete_bill(qbo, req.body));
        } catch (err) {
            if (err instanceof qbo_not_connected_error) {
                return reply.code(503).send({ message: err.message });
            }
            elog(`[api] Bill delete failed: ${err}`);
            const status = err instanceof qbo_api_error ? 502 : 500;
            return reply.code(status).send({ message: String(err instanceof Error ? err.message : err) });
        }
    });
}
