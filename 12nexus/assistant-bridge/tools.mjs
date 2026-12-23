// Tools the finance assistant may use. Reads go through ERPNext's own APIs;
// writes only ever create or change drafts. There is deliberately no tool that
// submits (posts) a transaction: posting happens when the user presses Post.
// Changes to posted documents are only proposed here; they run when the user
// presses Confirm on the change card.

import crypto from "node:crypto";

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { exchangeRates } from "./rates.mjs";

const FA = "erpnext.accounts.finance_assistant";
const MAX_RESULT_CHARS = 60000;

export const TOOL_LABELS = {
	get_balances: "Checking balances",
	run_report: "Running report",
	list_documents: "Searching records",
	get_document: "Opening record",
	create_draft: "Preparing draft",
	update_draft: "Updating draft",
	discard_draft: "Discarding draft",
	attach_upload: "Attaching file",
	tag_document: "Tagging entry",
	set_branch: "Tagging branch",
	propose_change: "Preparing change",
	get_exchange_rates: "Checking exchange rates",
};

function ok(data) {
	let text = typeof data === "string" ? data : JSON.stringify(data);
	if (text.length > MAX_RESULT_CHARS) {
		text = `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated; narrow the filters or date range]`;
	}
	return { content: [{ type: "text", text }] };
}

function fail(err) {
	return { content: [{ type: "text", text: `Error: ${err.message || err}` }], isError: true };
}

const guarded = (fn) => async (args) => {
	try {
		return ok(await fn(args));
	} catch (err) {
		return fail(err);
	}
};

function compactReport(result, maxRows) {
	const columns = (result.columns || []).map((c) =>
		typeof c === "string" ? { label: c.split(":")[0], fieldname: c.split(":")[0] } : c
	);
	const keys = columns.map((c) => c.fieldname || c.label);
	const rows = (result.result || []).slice(0, maxRows).map((row) => {
		const values = Array.isArray(row) ? row : keys.map((k) => row[k]);
		const out = {};
		values.forEach((v, i) => {
			if (v !== null && v !== undefined && v !== "" && keys[i]) out[columns[i].label || keys[i]] = v;
		});
		return out;
	});
	return {
		columns: columns.map((c) => c.label || c.fieldname),
		rows,
		total_rows: (result.result || []).length,
		truncated: (result.result || []).length > maxRows,
	};
}

/**
 * @param {object} ctx
 * @param {import("./erp.mjs").Erp} ctx.erp - ERPNext client acting as the user
 * @param {(event: object) => void} ctx.emit - pushes a UI event (draft cards)
 * @param {(id: string) => object|undefined} ctx.getUpload - looks up a file the user uploaded in this chat
 */
export function buildErpServer({ erp, emit, getUpload }) {
	const draftResult = (summary) => {
		emit({ type: "draft", summary });
		return summary;
	};

	return createSdkMcpServer({
		name: "erp",
		version: "1.0.0",
		tools: [
			tool(
				"get_balances",
				"Closing balances (debit minus credit, company currency) of leaf accounts as of a date. Bank/cash, payables and capital accounts follow normal sign: assets positive, liabilities/equity/income negative.",
				{
					as_of: z.string().optional().describe("YYYY-MM-DD, default today"),
					accounts: z.array(z.string()).optional().describe("Exact account names"),
					root_type: z.string().optional().describe("Comma list of Asset, Liability, Equity, Income, Expense"),
					account_type: z.string().optional().describe("Comma list, e.g. Bank,Cash or Payable,Receivable"),
				},
				guarded((a) => erp.call(`${FA}.account_balances`, a, { get: true }))
			),
			tool(
				"run_report",
				"Run an ERPNext report (standard or custom query report) and return its rows. Useful: 'General Ledger' (filters company, from_date, to_date, account [list], party_type, party, group_by e.g. 'Group by Voucher (Consolidated)'), 'Trial Balance' (company, fiscal_year, from_date, to_date), 'Profit and Loss Statement' and 'Balance Sheet' (company, filter_based_on 'Date Range', period_start_date, period_end_date, periodicity 'Monthly'|'Yearly'), 'Accounts Payable' / 'Accounts Receivable' (company, report_date), plus the site's custom reports on the Finance dashboard.",
				{
					report_name: z.string(),
					filters: z.record(z.string(), z.any()).default({}),
					max_rows: z.number().int().min(1).max(1000).default(300),
				},
				guarded(async ({ report_name, filters, max_rows }) => {
					const result = await erp.call("frappe.desk.query_report.run", {
						report_name,
						filters: JSON.stringify(filters || {}),
						ignore_prepared_report: true,
					});
					return compactReport(result || {}, max_rows);
				})
			),
			tool(
				"list_documents",
				"Search any ERPNext doctype the user can read (Journal Entry, Journal Entry Account, GL Entry, Payment Entry, Purchase Invoice, Sales Invoice, Supplier, Customer, Account, Asset, Tag Link, ...). Filters use Frappe syntax, e.g. [[\"posting_date\",\">=\",\"2026-10-01\"],[\"docstatus\",\"=\",1]]. Child rows (e.g. Journal Entry Account) can be queried directly with parent in fields.",
				{
					doctype: z.string(),
					fields: z.array(z.string()).default(["name"]),
					filters: z.any().optional(),
					order_by: z.string().optional(),
					limit: z.number().int().min(1).max(500).default(50),
				},
				guarded(({ doctype, fields, filters, order_by, limit }) =>
					erp.call("frappe.client.get_list", { doctype, fields, filters, order_by, limit_page_length: limit })
				)
			),
			tool(
				"get_document",
				"Read one document in full (including child tables), e.g. a Journal Entry with its account rows.",
				{ doctype: z.string(), name: z.string() },
				guarded(({ doctype, name }) => erp.call("frappe.client.get", { doctype, name }, { get: true }))
			),
			tool(
				"create_draft",
				"Create a DRAFT transaction (Journal Entry, Payment Entry, Purchase Invoice, Sales Invoice), a draft fixed Asset record, or a new Supplier/Customer. Drafts are shown to the user as a card with Post and Discard buttons; nothing reaches the books until the user presses Post. Pass the full document as ERPNext field names, e.g. {doctype:'Journal Entry', voucher_type:'Journal Entry', posting_date, cheque_no, cheque_date, title, user_remark, accounts:[{account, debit_in_account_currency, credit_in_account_currency, party_type, party, user_remark}]}.",
				{ doc: z.record(z.string(), z.any()).describe("Document with doctype") },
				guarded(async ({ doc }) => draftResult(await erp.call(`${FA}.create_draft`, { doc })))
			),
			tool(
				"update_draft",
				"Change fields of a draft you created (child tables such as accounts or items are replaced as a whole). Use when the user asks for a correction before posting.",
				{ doctype: z.string(), name: z.string(), changes: z.record(z.string(), z.any()) },
				guarded(async (a) => draftResult(await erp.call(`${FA}.update_draft`, a)))
			),
			tool(
				"discard_draft",
				"Delete a draft that should not be posted (e.g. the user changed their mind or you are replacing it).",
				{ doctype: z.string(), name: z.string() },
				guarded(async (a) => {
					const res = await erp.call(`${FA}.discard_draft`, a);
					emit({ type: "draft", summary: { doctype: a.doctype, name: a.name, status: "Discarded", lines: [] } });
					return res;
				})
			),
			tool(
				"propose_change",
				"Propose cancelling, modifying or deleting a POSTED (or cancelled) document: Journal Entry, Payment Entry, Purchase/Sales Invoice or Asset. Only call this after the user has told you which way they want it. ERPNext checks the change fully (nothing is saved) and the user sees a card with the before/after and Confirm/Reject buttons; nothing changes until they press Confirm. action 'cancel': the document stays in the books as Cancelled (its effect is reversed). 'modify': the document is cancelled and a corrected copy named <name>-1 is posted in its place, with the same tags and attachments; pass changes like update_draft (child tables such as accounts are replaced as a whole). 'delete': the document is cancelled if posted and then removed entirely, with no trace in the ledger.",
				{
					action: z.enum(["cancel", "modify", "delete"]),
					doctype: z.string(),
					name: z.string(),
					changes: z.record(z.string(), z.any()).optional().describe("Only for modify"),
					reason: z.string().describe("One plain sentence shown on the card: what is wrong and what this fixes"),
				},
				guarded(async ({ action, doctype, name, changes, reason }) => {
					const preview = await erp.call(`${FA}.preview_change`, { action, doctype, name, changes: changes || null });
					const change = { id: crypto.randomUUID(), action, doctype, name, changes: changes || null, reason, status: "Pending", ...preview };
					emit({ type: "change", change });
					return { shown_to_user: true, status: "Waiting for the user to press Confirm", ...preview };
				})
			),
			tool(
				"get_exchange_rates",
				"Market exchange rates against PKR on a given date (PKR per 1 unit): Pakistan open market (exchange companies' buying and selling, from forex.pk), interbank (buying/selling), and the global mid-market rate. Use it to compare the rate Payoneer or a bank actually gave (PKR received / foreign amount converted) with the market that day. For a weekend or holiday the open market shows the last published day; the result says which.",
				{
					date: z.string().optional().describe("YYYY-MM-DD, default today"),
					currencies: z.array(z.string()).optional().describe("ISO codes, default ['USD']"),
				},
				guarded((a) => exchangeRates(a))
			),
			tool(
				"attach_upload",
				"Attach a file the user uploaded in this chat (by its upload id) to an ERPNext document, e.g. the invoice image to its Purchase Invoice or Journal Entry. Files are stored privately.",
				{ upload_id: z.string(), doctype: z.string(), name: z.string() },
				guarded(async ({ upload_id, doctype, name }) => {
					const upload = getUpload(upload_id);
					if (!upload) throw new Error(`No upload with id ${upload_id} in this chat`);
					const file = await erp.uploadFile({ ...upload, doctype, name });
					return { attached: file.file_name, file_url: file.file_url, to: `${doctype} ${name}` };
				})
			),
			tool(
				"set_branch",
				"Set the Branch tag (accounting dimension) on a Journal Entry, Payment Entry, Purchase Invoice or Sales Invoice, posted or draft. Only the tag changes, never amounts or accounts, so no confirmation card is needed. Pass accounts to tag only those lines (e.g. the expense or income line, not the bank line); leave it out to tag the whole document. Pass branch null to clear. For new drafts, put branch on each accounts row instead.",
				{
					doctype: z.string(),
					name: z.string(),
					branch: z.string().nullable().describe("Exact Branch name, e.g. 'AI Studio' or 'Virtual Assistance'"),
					accounts: z.array(z.string()).optional().describe("Only tag lines for these exact account names"),
				},
				guarded((a) => erp.call(`${FA}.set_branch`, a))
			),
			tool(
				"tag_document",
				"Add a tag to a document (tags such as 'Wire Money' or 'Blank Money' drive dashboard reports).",
				{ doctype: z.string(), name: z.string(), tag: z.string() },
				guarded(({ doctype, name, tag }) =>
					erp.call("frappe.desk.doctype.tag.tag.add_tag", { tag, dt: doctype, dn: name })
				)
			),
		],
	});
}

export const TOOL_NAMES = Object.keys(TOOL_LABELS).map((n) => `mcp__erp__${n}`);
