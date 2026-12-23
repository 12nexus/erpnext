// Finance Assistant service for the ERPNext desk page /app/finance-assistant.
//
// Runs on the host (not in the ERPNext containers) so it can use the Claude
// login of the account it runs as, through the Claude Agent SDK. nginx
// proxies /assistant-api/ on the ERPNext site to it; every request carries the
// user's ERPNext session cookie and CSRF token, which are forwarded unchanged
// to ERPNext for every read and write.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { Erp, ErpError } from "./erp.mjs";
import { buildErpServer, TOOL_LABELS, TOOL_NAMES } from "./tools.mjs";

const PORT = Number(process.env.PORT || 8095);
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
const RULES_FILE = process.env.RULES_FILE || path.join(DATA_DIR, "rules.md");
const MODEL = process.env.ASSISTANT_MODEL || "claude-opus-5-5";
const EFFORT = process.env.ASSISTANT_EFFORT || "high";
const MAX_TURNS = Number(process.env.ASSISTANT_MAX_TURNS || 40);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 30 * 1024 * 1024;

// Bump when BASE_PROMPT or the tools change, so older chats pick up the new prompt.
const PROMPT_VERSION = 5;

const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const WORK_DIR = path.join(DATA_DIR, "work");
for (const dir of [SESSIONS_DIR, UPLOADS_DIR, WORK_DIR]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const busy = new Set();

// ---------------------------------------------------------------------------
// Chat storage: one JSON file per chat, owned by one ERPNext user.

const sessionPath = (id) => path.join(SESSIONS_DIR, `${id}.json`);
const validId = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);

function loadSession(id, user) {
	if (!validId(id) || !fs.existsSync(sessionPath(id))) return null;
	const session = JSON.parse(fs.readFileSync(sessionPath(id), "utf8"));
	return session.user === user && !session.deleted ? session : null;
}

function saveSession(session) {
	session.updated = new Date().toISOString();
	const tmp = `${sessionPath(session.id)}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
	fs.renameSync(tmp, sessionPath(session.id));
}

function listSessions(user) {
	return fs
		.readdirSync(SESSIONS_DIR)
		.filter((f) => f.endsWith(".json"))
		.map((f) => JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), "utf8")))
		.filter((s) => s.user === user && !s.deleted)
		.sort((a, b) => b.updated.localeCompare(a.updated))
		.map(({ id, title, updated }) => ({ id, title, updated }));
}

function upsertChange(session, change) {
	const key = `change::${change.id}`;
	const existing = session.events.find((e) => e.type === "change" && e.key === key);
	if (existing) existing.change = { ...existing.change, ...change };
	else session.events.push({ type: "change", key, change });
}

function upsertDraft(session, summary) {
	const key = `${summary.doctype}::${summary.name}`;
	const existing = session.events.find((e) => e.type === "draft" && e.key === key);
	if (existing) existing.summary = { ...existing.summary, ...summary };
	else session.events.push({ type: "draft", key, summary });
}

// ---------------------------------------------------------------------------
// System prompt: fixed instructions + the owner's house rules + the chart of
// accounts, captured once per chat so the prompt stays stable (and cached).

const BASE_PROMPT = `You are the finance assistant inside this company's nERP, the ERP by 12Nexus. Always call the system nERP; if someone asks what software it is built on, point them to its open-source licences page, /licences. You talk with the signed-in user about their books and do the accounting work they ask for: answering questions about balances, cash, payables, P&L and investors; reading uploaded invoices, receipts and bank statements; and preparing entries for money transfers between accounts, money introduced, expenses, purchases, sales, loans, investments and corrections.

How you work:
- Look things up with the tools instead of guessing. Use exact account names from the chart of accounts below. Quote amounts with the currency and thousands separators.
- Every transaction you prepare is a DRAFT. The user sees it as a card with Post and Discard buttons and posts it themselves. You cannot post anything yourself. Never say an entry is recorded or posted until the user has pressed Post (you are told when they do).
- When something fixed is bought (equipment, furniture, devices), record the payment entry to the fixed-asset account and also draft the matching Asset record (doctype Asset), copying the fields of the company's earlier Asset records in the same category (look one up with get_document).
- Before drafting, make sure you know the date, amount, source and destination accounts, party, and purpose. If something material is unclear (which account the money came from, whether a payment is personal or business, the expense category), ask one short question rather than guessing. If the user is clear, draft straight away.
- Write a plain-English user_remark on every entry explaining what happened and why, and set a short unique reference key in cheque_no (and title), e.g. EXP-INTERNET-2026-10-27 or TRF-UBL-ALFALAH-2026-10-27.
- For uploaded invoices or receipts: read the vendor, date, invoice number, line items, taxes and total; check whether it is already in the books (search by amount, date and supplier) before drafting; then draft the entry and attach the file to it with attach_upload.
- For bank statements: compare against the books and list what is missing or different before proposing entries.
- To change a posted entry, first ask the user which way they want it, in one short question with the options that make sense: (1) modify it in place: it is replaced by a corrected version named <name>-1 and the original stays as Cancelled, (2) cancel it and draft a fresh entry, (3) leave it and post a small correcting entry, or (4) delete it entirely. Do not choose for them. Then use propose_change (for 1, 2's cancel step, and 4) or create_draft (for 2's new entry and 3). The user confirms each change on its card; never say a change is done until you are told they confirmed it. Check that money accounts still stay positive after a change.
- For foreign-currency receipts and conversions (Payoneer withdrawals, USD received), use get_exchange_rates for the conversion date. The effective rate is PKR that landed divided by the foreign amount converted (say whether fees are included). Compare it with the open-market buying rate (what an exchange company would have paid), the interbank buying rate and the mid-market rate, and give the PKR difference on the amount.
- Prefer a Journal Entry for transfers between the company's own money accounts, expenses paid directly, money introduced, loans and reclasses. Use a Purchase Invoice when the user wants to track a supplier bill and its payment.
- Every entry line can carry a Branch tag (accounting dimension 'branch'). Put branch on the accounts rows of new drafts when you know which branch the money belongs to, and use set_branch to tag posted entries when the user asks (only the tag changes). The company's rules below say which branch is which; ask when it is unclear.
- Keep answers short and suited to a phone screen. Use small tables for figures. No preamble.`;

function readRules() {
	try {
		return fs.readFileSync(RULES_FILE, "utf8").trim();
	} catch {
		return "";
	}
}

function buildSystemPrompt(ctx) {
	const accounts = ctx.accounts
		.map((a) => `${a.name} | ${a.root_type}${a.account_type ? ` | ${a.account_type}` : ""}${a.balance_must_be ? ` | must stay ${a.balance_must_be}` : ""}`)
		.join("\n");
	const rules = readRules();
	return [
		BASE_PROMPT,
		rules ? `# House rules from the owner (follow these)\n\n${rules}` : "",
		`# Company\n\nCompany: ${ctx.company}\nCurrency: ${ctx.currency}\nFiscal year: ${ctx.fiscal_year ? `${ctx.fiscal_year.name} (${ctx.fiscal_year.from} to ${ctx.fiscal_year.to})` : "unknown"}\nCost centers: ${ctx.cost_centers.join(", ")}`,
		`# Chart of accounts (posting accounts: name | root type | account type | balance rule)\n\n${accounts}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

// ---------------------------------------------------------------------------
// HTTP helpers

function sendJson(res, status, body) {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
}

async function readJson(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function readForm(req) {
	const request = new Request(`http://local${req.url}`, {
		method: req.method,
		headers: req.headers,
		body: Readable.toWeb(req),
		duplex: "half",
	});
	return request.formData();
}

async function authenticate(req) {
	const csrf = req.headers["x-frappe-csrf-token"];
	if (!req.headers.cookie || !csrf) throw new ErpError("Not signed in", 401);
	const erp = new Erp({ cookie: req.headers.cookie, csrf });
	const user = await erp.whoami();
	if (!user || user === "Guest") throw new ErpError("Not signed in", 401);
	return { user, erp };
}

// ---------------------------------------------------------------------------
// Uploads

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const TEXT_TYPES = new Set(["text/csv", "text/plain", "application/csv"]);

async function saveUploads(session, files) {
	const blocks = [];
	const names = [];
	for (const file of files) {
		const buffer = Buffer.from(await file.arrayBuffer());
		const mime = file.type || "application/octet-stream";
		const filename = path.basename(file.name || "upload").replace(/[^\w.\- ]+/g, "_").slice(-120);
		const id = crypto.randomBytes(4).toString("hex");

		if (IMAGE_TYPES.has(mime)) {
			if (buffer.length > MAX_IMAGE_BYTES) throw new ErpError(`${filename} is larger than 5 MB`, 413);
			blocks.push({ type: "image", source: { type: "base64", media_type: mime, data: buffer.toString("base64") } });
		} else if (mime === "application/pdf") {
			if (buffer.length > MAX_PDF_BYTES) throw new ErpError(`${filename} is larger than 30 MB`, 413);
			blocks.push({ type: "document", source: { type: "base64", media_type: mime, data: buffer.toString("base64") }, title: filename });
		} else if (TEXT_TYPES.has(mime) || /\.(csv|txt)$/i.test(filename)) {
			blocks.push({ type: "text", text: `Contents of ${filename}:\n\n${buffer.toString("utf8").slice(0, 200000)}` });
		} else {
			throw new ErpError(`${filename}: only images, PDFs, CSV and text files are supported`, 415);
		}

		const dir = path.join(UPLOADS_DIR, session.id);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const filePath = path.join(dir, `${id}__${filename}`);
		fs.writeFileSync(filePath, buffer, { mode: 0o600 });
		session.uploads[id] = { filename, mime, path: filePath };
		blocks.push({ type: "text", text: `(The file above is ${filename}; upload id ${id}.)` });
		names.push(filename);
	}
	return { blocks, names };
}

// ---------------------------------------------------------------------------
// Chat turn

async function handleChat(req, res) {
	const { user, erp } = await authenticate(req);
	const form = await readForm(req);
	const text = String(form.get("text") || "").trim();
	const files = form.getAll("files").filter((f) => typeof f === "object" && f.size > 0);
	if (!text && !files.length) return sendJson(res, 400, { error: "Empty message" });

	let session = form.get("session_id") ? loadSession(String(form.get("session_id")), user) : null;
	if (!session) {
		const ctx = await erp.call("erpnext.accounts.finance_assistant.context");
		session = {
			id: crypto.randomUUID(),
			user,
			title: (text || files[0].name).slice(0, 70),
			created: new Date().toISOString(),
			system_prompt: buildSystemPrompt(ctx),
			prompt_version: PROMPT_VERSION,
			sdk_session_id: null,
			pending_notes: [],
			uploads: {},
			events: [],
		};
	}
	if (busy.has(session.id)) return sendJson(res, 409, { error: "Still working on the previous message" });
	if (session.prompt_version !== PROMPT_VERSION) {
		session.system_prompt = buildSystemPrompt(await erp.call("erpnext.accounts.finance_assistant.context"));
		session.prompt_version = PROMPT_VERSION;
		session.pending_notes.push(
			"Your instructions and tools were updated since earlier in this chat: entries now have a Branch tag (accounting dimension 'branch': 'AI Studio' or 'Virtual Assistance'). Put branch on the accounts rows of new drafts, and tag posted entries yourself with set_branch (only the tag changes, no admin needed). You can also draft Asset records, propose changes to posted documents (propose_change) and look up exchange rates (get_exchange_rates). Follow the current instructions, not what you said earlier about being blocked."
		);
	}
	busy.add(session.id);

	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache, no-transform",
		"X-Accel-Buffering": "no",
	});
	let open = true;
	res.on("close", () => {
		open = false;
	});
	const send = (event) => open && res.write(`data: ${JSON.stringify(event)}\n\n`);
	const heartbeat = setInterval(() => open && res.write(": ping\n\n"), 15000);

	// Assistant text is stored in segments split by draft cards, so a reopened
	// chat shows text and cards in the order they happened.
	let segment = null;
	const appendText = (delta) => {
		if (!segment) {
			segment = { type: "assistant", text: "" };
			session.events.push(segment);
		}
		segment.text += delta;
		send({ type: "text", delta });
	};
	try {
		const { blocks, names } = await saveUploads(session, files);
		session.events.push({ type: "user", text, files: names });
		send({ type: "session", id: session.id, title: session.title });

		const today = new Date().toLocaleDateString("en-CA", { timeZone: process.env.TZ || "Asia/Karachi" });
		const notes = session.pending_notes.splice(0);
		const header = [`[Today is ${today}.]`, ...notes.map((n) => `[${n}]`)].join("\n");
		const content = [...blocks, { type: "text", text: `${header}\n\n${text || "(see attached)"}` }];

		const emit = (event) => {
			if (event.type === "draft") {
				upsertDraft(session, event.summary);
				segment = null;
			} else if (event.type === "change") {
				upsertChange(session, event.change);
				segment = null;
			}
			send(event);
		};
		const getUpload = (id) => {
			const u = session.uploads[id];
			return u && { ...u, buffer: fs.readFileSync(u.path) };
		};

		async function* prompt() {
			yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
		}

		const q = query({
			prompt: prompt(),
			options: {
				model: MODEL,
				effort: EFFORT,
				cwd: WORK_DIR,
				settingSources: [],
				tools: [],
				mcpServers: { erp: buildErpServer({ erp, emit, getUpload }) },
				allowedTools: TOOL_NAMES,
				permissionMode: "dontAsk",
				systemPrompt: session.system_prompt,
				resume: session.sdk_session_id || undefined,
				includePartialMessages: true,
				maxTurns: MAX_TURNS,
			},
		});

		for await (const m of q) {
			if (m.type === "system" && m.subtype === "init") {
				session.sdk_session_id = m.session_id;
			} else if (m.type === "stream_event" && !m.parent_tool_use_id) {
				const ev = m.event;
				if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
					const name = ev.content_block.name.replace("mcp__erp__", "");
					send({ type: "status", text: TOOL_LABELS[name] || "Working" });
				} else if (ev.type === "content_block_start" && ev.content_block.type === "text" && segment?.text) {
					appendText("\n\n");
				} else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
					appendText(ev.delta.text);
				}
			} else if (m.type === "result") {
				console.log(`turn user=${user} chat=${session.id} ${m.subtype} turns=${m.num_turns} ms=${m.duration_ms}`);
				if (m.subtype !== "success") send({ type: "error", text: `The assistant stopped early (${m.subtype}).` });
			}
		}
	} catch (err) {
		console.error(`chat error user=${user} chat=${session.id}:`, err.message);
		send({ type: "error", text: err.message || "Something went wrong" });
		session.events.push({ type: "assistant", text: `_Error: ${err.message}_` });
	} finally {
		clearInterval(heartbeat);
		busy.delete(session.id);
		saveSession(session);
		send({ type: "done" });
		if (open) res.end();
	}
}

async function handleDraftAction(req, res) {
	const { user, erp } = await authenticate(req);
	const { session_id, action, doctype, name } = await readJson(req);
	const session = loadSession(session_id, user);
	if (!session) return sendJson(res, 404, { error: "Chat not found" });
	if (!session.events.some((e) => e.type === "draft" && e.key === `${doctype}::${name}`)) {
		return sendJson(res, 404, { error: "That draft is not part of this chat" });
	}
	const method = { submit: "submit_draft", discard: "discard_draft" }[action];
	if (!method) return sendJson(res, 400, { error: "Unknown action" });

	const result = await erp.call(`erpnext.accounts.finance_assistant.${method}`, { doctype, name });
	const summary = action === "submit" ? result : { doctype, name, status: "Discarded", lines: [] };
	upsertDraft(session, summary);
	session.pending_notes.push(
		action === "submit"
			? `The user pressed Post: ${doctype} ${name} is now posted.`
			: `The user discarded draft ${doctype} ${name}; it no longer exists.`
	);
	saveSession(session);
	sendJson(res, 200, { summary: session.events.find((e) => e.key === `${doctype}::${name}`).summary });
}

const CHANGE_DONE = {
	cancel: (c) => `The user confirmed: ${c.doctype} ${c.name} is now cancelled.`,
	modify: (c) => `The user confirmed: ${c.doctype} ${c.name} was cancelled and replaced by ${c.after?.name}, now posted.`,
	delete: (c) => `The user confirmed: ${c.doctype} ${c.name} was deleted and no longer exists.`,
};

// Confirm or reject a change the assistant proposed. The stored proposal is
// applied, not anything sent by the browser, so the user confirms exactly
// what the card showed.
async function handleChangeAction(req, res) {
	const { user, erp } = await authenticate(req);
	const { session_id, id, action } = await readJson(req);
	const session = loadSession(session_id, user);
	if (!session) return sendJson(res, 404, { error: "Chat not found" });
	const event = session.events.find((e) => e.type === "change" && e.key === `change::${id}`);
	if (!event) return sendJson(res, 404, { error: "That change is not part of this chat" });
	const change = event.change;
	if (change.status !== "Pending") return sendJson(res, 409, { error: `This change is already ${change.status.toLowerCase()}` });

	if (action === "reject") {
		upsertChange(session, { id, status: "Rejected" });
		session.pending_notes.push(`The user rejected the proposed ${change.action} of ${change.doctype} ${change.name}; nothing was changed.`);
	} else if (action === "confirm") {
		const result = await erp.call("erpnext.accounts.finance_assistant.apply_change", {
			action: change.action,
			doctype: change.doctype,
			name: change.name,
			changes: change.changes,
		});
		upsertChange(session, { ...result, id, status: "Done" });
		// Keep any draft card for the same document in step.
		const key = `${change.doctype}::${change.name}`;
		if (session.events.some((e) => e.type === "draft" && e.key === key)) {
			upsertDraft(session, result.before || { doctype: change.doctype, name: change.name, status: "Deleted", lines: [] });
		}
		session.pending_notes.push(CHANGE_DONE[change.action]({ ...change, ...result }));
	} else {
		return sendJson(res, 400, { error: "Unknown action" });
	}
	saveSession(session);
	sendJson(res, 200, { change: event.change });
}

// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, "http://local");
	const route = url.pathname.replace(/^\/assistant-api/, "");
	try {
		if (req.method === "POST" && route === "/chat") return await handleChat(req, res);
		if (req.method === "POST" && route === "/drafts") return await handleDraftAction(req, res);
		if (req.method === "POST" && route === "/changes") return await handleChangeAction(req, res);

		const { user } = await authenticate(req);
		if (req.method === "GET" && route === "/sessions") return sendJson(res, 200, { sessions: listSessions(user) });

		const match = route.match(/^\/sessions\/([a-f0-9-]{36})$/);
		if (match) {
			const session = loadSession(match[1], user);
			if (!session) return sendJson(res, 404, { error: "Chat not found" });
			if (req.method === "GET") {
				return sendJson(res, 200, { id: session.id, title: session.title, events: session.events, busy: busy.has(session.id) });
			}
			if (req.method === "DELETE") {
				session.deleted = true;
				saveSession(session);
				return sendJson(res, 200, { ok: true });
			}
		}
		sendJson(res, 404, { error: "Not found" });
	} catch (err) {
		const status = err instanceof ErpError && err.status >= 400 && err.status < 600 ? err.status : 500;
		if (status >= 500) console.error(err);
		if (!res.headersSent) sendJson(res, status, { error: err.message || "Server error" });
		else res.end();
	}
});

server.listen(PORT, HOST, () => console.log(`finance assistant listening on ${HOST}:${PORT}, model ${MODEL}`));
