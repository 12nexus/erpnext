// Finance Assistant: chat with an AI assistant about the books. The chat runs
// in a separate service behind /assistant-api/ (see 12nexus/assistant-bridge);
// this page only renders the conversation and the draft cards. Drafts are
// posted by the Post button here, never by the assistant. Changes to posted
// entries (cancel, modify, delete) run only when Confirm is pressed here.

frappe.pages["finance-assistant"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Finance Assistant"),
		single_column: true,
	});
	wrapper.assistant = new FinanceAssistant(page, wrapper);
};

const FA_API = "/assistant-api";
const FA_STORAGE_KEY = "finance_assistant_chat";
const FA_MAX_IMAGE_SIDE = 2000;

class FinanceAssistant {
	constructor(page, wrapper) {
		this.wrapper = wrapper;
		this.page = page;
		this.session_id = localStorage.getItem(FA_STORAGE_KEY) || null;
		this.files = [];
		this.busy = false;
		this.queue = []; // messages typed while a reply is running; sent one by one when it finishes
		this.cards = {};

		page.set_primary_action(__("New chat"), () => this.new_chat(), "add");
		page.set_secondary_action(__("Chats"), () => this.show_chats());

		this.make();
		if (this.session_id) this.load(this.session_id);
		else this.show_empty();
	}

	make() {
		this.$root = $(`
			<div class="fa-root">
				<div class="fa-messages"></div>
				<div class="fa-composer">
					<div class="fa-chips"></div>
					<div class="fa-row">
						<button class="fa-icon-btn fa-attach" title="${__("Attach invoice, receipt or statement")}">${frappe.utils.icon("attachment", "md")}</button>
						<button class="fa-icon-btn fa-camera" title="${__("Take a photo")}">${frappe.utils.icon("image", "md")}</button>
						<textarea rows="1" placeholder="${__("Ask about balances, record an expense, upload an invoice…")}"></textarea>
						<button class="fa-send" disabled>${__("Send")}</button>
					</div>
					<input type="file" class="fa-file-input" multiple accept="image/*,application/pdf,.csv,.txt" hidden>
					<input type="file" class="fa-camera-input" accept="image/*" capture="environment" hidden>
				</div>
			</div>
		`).appendTo(this.page.main);

		this.$messages = this.$root.find(".fa-messages");
		this.$chips = this.$root.find(".fa-chips");
		this.$input = this.$root.find("textarea");
		this.$send = this.$root.find(".fa-send");

		const $file = this.$root.find(".fa-file-input");
		const $camera = this.$root.find(".fa-camera-input");
		this.$root.find(".fa-attach").on("click", () => $file.trigger("click"));
		this.$root.find(".fa-camera").on("click", () => $camera.trigger("click"));
		$file.add($camera).on("change", (e) => {
			this.add_files([...e.target.files]);
			e.target.value = "";
		});

		this.$input.on("input", () => {
			this.autosize();
			this.update_send();
		});
		this.$input.on("keydown", (e) => {
			const touch = window.matchMedia("(pointer: coarse)").matches;
			if (e.key === "Enter" && !e.shiftKey && !touch) {
				e.preventDefault();
				this.send();
			}
		});
		this.$send.on("click", () => this.send());

		// Fill the screen below the page header so the composer sits at the bottom.
		const fit = () => {
			const top = this.$root.get(0).getBoundingClientRect().top + window.scrollY;
			this.$root.css("height", `${Math.max(420, window.innerHeight - top - 12)}px`);
		};
		$(window).on("resize", fit);
		setTimeout(fit, 0);
		$(this.wrapper).on("show", fit);
	}

	autosize() {
		const el = this.$input.get(0);
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
	}

	update_send() {
		this.$send.prop("disabled", !this.$input.val().trim() && !this.files.length);
		this.$send.text(this.busy ? __("Queue") : __("Send"));
	}

	scroll() {
		const el = this.$messages.get(0);
		el.scrollTop = el.scrollHeight;
	}

	// ---- chats ------------------------------------------------------------

	async api(path, options = {}) {
		const res = await fetch(`${FA_API}${path}`, {
			...options,
			headers: { "X-Frappe-CSRF-Token": frappe.csrf_token, ...(options.headers || {}) },
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(body.error || __("Request failed ({0})", [res.status]));
		return body;
	}

	new_chat() {
		if (this.busy) return;
		this.session_id = null;
		localStorage.removeItem(FA_STORAGE_KEY);
		this.cards = {};
		this.$messages.empty();
		this.show_empty();
		this.$input.trigger("focus");
	}

	async load(id) {
		this.queue = []; // queued messages belong to the chat they were typed in
		this.$messages.empty();
		this.cards = {};
		try {
			const chat = await this.api(`/sessions/${id}`);
			this.session_id = chat.id;
			localStorage.setItem(FA_STORAGE_KEY, chat.id);
			for (const event of chat.events) {
				if (event.type === "user") this.add_user(event.text, event.files);
				else if (event.type === "assistant" && event.text) this.add_assistant().set(event.text);
				else if (event.type === "draft") this.render_card(event.summary);
				else if (event.type === "change") this.render_change(event.change);
			}
			this.scroll();
			if (chat.busy && !this.busy) this.wait_and_reload(chat.id);
		} catch (e) {
			this.session_id = null;
			localStorage.removeItem(FA_STORAGE_KEY);
			this.show_empty();
		}
	}

	async show_chats() {
		const { sessions } = await this.api("/sessions");
		const dialog = new frappe.ui.Dialog({ title: __("Chats"), fields: [{ fieldtype: "HTML", fieldname: "list" }] });
		const $list = $('<div class="fa-chat-list"></div>');
		if (!sessions.length) $list.html(`<p class="text-muted">${__("No chats yet.")}</p>`);
		for (const s of sessions) {
			const $item = $(`
				<div class="fa-chat-item">
					<span class="title">${frappe.utils.escape_html(s.title)}</span>
					<span class="when">${frappe.datetime.comment_when(s.updated, true)}</span>
					<button class="fa-icon-btn" title="${__("Delete")}">${frappe.utils.icon("delete", "sm")}</button>
				</div>
			`).appendTo($list);
			$item.on("click", () => {
				dialog.hide();
				this.load(s.id);
			});
			$item.find("button").on("click", async (e) => {
				e.stopPropagation();
				await this.api(`/sessions/${s.id}`, { method: "DELETE" });
				$item.remove();
				if (s.id === this.session_id) this.new_chat();
			});
		}
		dialog.fields_dict.list.$wrapper.append($list);
		dialog.show();
	}

	show_empty() {
		const suggestions = [
			__("Show bank and cash balances"),
			__("Profit and loss for this month"),
			__("Who do we owe money to?"),
			__("Record an expense"),
			__("Move money between accounts"),
		];
		const $empty = $(`
			<div class="fa-empty">
				<h3>${__("Finance Assistant")}</h3>
				<div>${__("Ask about your books, upload invoices or statements, or tell me what to record or fix. Every entry comes back as a draft for you to post, and changes to posted entries wait for your confirmation.")}</div>
				<div class="fa-suggestions"></div>
			</div>
		`).appendTo(this.$messages);
		for (const text of suggestions) {
			$(`<button>${frappe.utils.escape_html(text)}</button>`)
				.appendTo($empty.find(".fa-suggestions"))
				.on("click", () => {
					this.$input.val(text);
					this.update_send();
					this.send();
				});
		}
	}

	// ---- messages ---------------------------------------------------------

	add_user(text, files = []) {
		const $msg = $('<div class="fa-msg user"><div class="fa-bubble"></div></div>').appendTo(this.$messages);
		this.add_user_body($msg, text, files);
		return $msg;
	}

	add_user_body($msg, text, files) {
		$msg.find(".fa-bubble").text(text || "");
		if (files.length) {
			$(`<div class="fa-files"></div>`)
				.text(`📎 ${files.join(", ")}`)
				.appendTo($msg.find(".fa-bubble"));
		}
	}

	add_assistant() {
		const $msg = $('<div class="fa-msg assistant"><div class="fa-bubble"></div></div>').appendTo(this.$messages);
		const $bubble = $msg.find(".fa-bubble");
		let text = "";
		let frame = null;
		const render = () => {
			frame = null;
			const $html = $("<div>").html(frappe.markdown(text));
			// Images could be used to send data to outside hosts; never render them.
			$html.find("img").remove();
			$html.find("a[href^='/']").removeAttr("target");
			$bubble.html($html.html());
		};
		return {
			$msg,
			append: (delta) => {
				text += delta;
				if (!frame) frame = requestAnimationFrame(render);
			},
			set: (value) => {
				text = value;
				render();
			},
			has_text: () => !!text.trim(),
		};
	}

	add_error(message) {
		$('<div class="fa-error"></div>').text(message).appendTo(this.$messages);
		this.scroll();
	}

	// ---- draft cards ------------------------------------------------------

	lines_table(summary) {
		const esc = frappe.utils.escape_html;
		const money = (v) => format_currency(v, summary.currency);
		let rows = "";
		for (const line of summary.lines || []) {
			if ("item" in line) {
				rows += `<tr><td>${esc(line.item || "")}<div class="text-muted small">${esc(line.account || "")}</div></td>
					<td class="num">${money(line.amount)}</td></tr>`;
			} else {
				rows += `<tr><td>${esc(line.account)}${line.party ? `<div class="text-muted small">${esc(line.party)}</div>` : ""}</td>
					<td class="num">${line.debit ? `Dr ${money(line.debit)}` : ""}</td>
					<td class="num">${line.credit ? `Cr ${money(line.credit)}` : ""}</td></tr>`;
			}
		}
		return rows ? `<table>${rows}</table>` : "";
	}

	doc_link(doctype, name, gone) {
		const esc = frappe.utils.escape_html;
		if (gone) return `<span class="text-muted small">${esc(name)}</span>`;
		return `<a href="/app/${frappe.router.slug(doctype)}/${encodeURIComponent(name)}">${esc(name)}</a>`;
	}

	render_card(summary) {
		const key = `${summary.doctype}::${summary.name}`;
		const esc = frappe.utils.escape_html;
		const money = (v) => format_currency(v, summary.currency);
		const color = { Draft: "orange", Posted: "green", Created: "blue", Discarded: "gray", Cancelled: "red", Deleted: "gray" }[summary.status] || "gray";
		const meta = [summary.posting_date, summary.party, summary.reference].filter(Boolean).map(esc).join(" · ");
		const discarded = summary.status === "Discarded" || summary.status === "Deleted";

		const $card = $(`
			<div class="fa-card">
				<div class="fa-card-head">
					<span>${esc(__(summary.doctype))}</span>
					${this.doc_link(summary.doctype, summary.name, discarded)}
					<span class="indicator-pill ${color}">${esc(__(summary.status || ""))}</span>
				</div>
				${meta ? `<div class="fa-card-meta">${meta}</div>` : ""}
				${summary.remark ? `<div class="fa-card-remark">${esc(summary.remark)}</div>` : ""}
				${this.lines_table(summary)}
				${summary.taxes ? `<div class="fa-card-total">${__("Taxes")} ${money(summary.taxes)}</div>` : ""}
				${summary.total ? `<div class="fa-card-total">${__("Total")} ${money(summary.total)}</div>` : ""}
				${
					summary.docstatus === 0 && summary.status === "Draft"
						? `<div class="fa-card-actions">
							<button class="btn btn-primary btn-sm fa-post">${__("Post")}</button>
							<button class="btn btn-default btn-sm fa-discard">${__("Discard")}</button>
						</div>`
						: ""
				}
				<div class="fa-card-error"></div>
			</div>
		`);

		$card.find(".fa-post").on("click", () => this.card_action($card, summary, "submit"));
		$card.find(".fa-discard").on("click", () => this.card_action($card, summary, "discard"));

		if (this.cards[key]) this.cards[key].replaceWith($card);
		else $card.appendTo(this.$messages);
		this.cards[key] = $card;
	}

	async card_action($card, summary, action) {
		$card.find(".fa-card-actions .btn").prop("disabled", true);
		$card.find(".fa-card-error").empty();
		try {
			const res = await this.api("/drafts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ session_id: this.session_id, action, doctype: summary.doctype, name: summary.name }),
			});
			this.render_card(res.summary);
			frappe.show_alert({
				message: action === "submit" ? __("{0} posted", [summary.name]) : __("Draft discarded"),
				indicator: action === "submit" ? "green" : "gray",
			});
		} catch (e) {
			$card.find(".fa-card-error").text(e.message);
			$card.find(".fa-card-actions .btn").prop("disabled", false);
		}
	}

	// ---- change cards -----------------------------------------------------

	render_change(change) {
		const key = `change::${change.id}`;
		const esc = frappe.utils.escape_html;
		const titles = { cancel: __("Cancel"), modify: __("Modify"), delete: __("Delete") };
		const color = { Pending: "orange", Done: "green", Rejected: "gray" }[change.status] || "gray";
		const status = change.status === "Pending" ? __("Waiting for you") : __(change.status);
		const explain = {
			cancel: __("The entry stays in the books as Cancelled and its effect is reversed."),
			modify: __("The entry is cancelled and replaced by the corrected version below."),
			delete: __("The entry is cancelled if posted and removed completely."),
		}[change.action];
		const before = change.before || {};
		const after = change.after;
		const gone = change.action === "delete" && change.status === "Done";

		const $card = $(`
			<div class="fa-card fa-change fa-change-${esc(change.action)}">
				<div class="fa-card-head">
					<span>${esc(titles[change.action])} ${esc(__(change.doctype))}</span>
					${this.doc_link(change.doctype, change.name, gone)}
					<span class="indicator-pill ${color}">${esc(status)}</span>
				</div>
				${change.reason ? `<div class="fa-card-remark">${esc(change.reason)}</div>` : ""}
				<div class="fa-card-meta">${esc(explain)}</div>
				${after ? `<div class="fa-change-label">${__("Now")}</div>` : ""}
				${this.lines_table(before)}
				${before.total ? `<div class="fa-card-total">${__("Total")} ${format_currency(before.total, before.currency)}</div>` : ""}
				${
					after
						? `<div class="fa-change-label">${__("Becomes")} ${this.doc_link(after.doctype, after.name, change.status !== "Done")}</div>
							${after.remark && after.remark !== before.remark ? `<div class="fa-card-remark">${esc(after.remark)}</div>` : ""}
							${after.posting_date !== before.posting_date ? `<div class="fa-card-meta">${esc(after.posting_date)}</div>` : ""}
							${this.lines_table(after)}
							${after.total ? `<div class="fa-card-total">${__("Total")} ${format_currency(after.total, after.currency)}</div>` : ""}`
						: ""
				}
				${
					change.status === "Pending"
						? `<div class="fa-card-actions">
							<button class="btn btn-sm ${change.action === "modify" ? "btn-primary" : "btn-danger"} fa-confirm">${__("Confirm")}</button>
							<button class="btn btn-default btn-sm fa-reject">${__("Reject")}</button>
						</div>`
						: ""
				}
				<div class="fa-card-error"></div>
			</div>
		`);

		$card.find(".fa-confirm").on("click", () => this.change_action($card, change, "confirm"));
		$card.find(".fa-reject").on("click", () => this.change_action($card, change, "reject"));

		if (this.cards[key]) this.cards[key].replaceWith($card);
		else $card.appendTo(this.$messages);
		this.cards[key] = $card;
	}

	async change_action($card, change, action) {
		$card.find(".fa-card-actions .btn").prop("disabled", true);
		$card.find(".fa-card-error").empty();
		try {
			const res = await this.api("/changes", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ session_id: this.session_id, id: change.id, action }),
			});
			this.render_change(res.change);
			// A draft card for the same document in this chat changes with it.
			const draft = this.cards[`${change.doctype}::${change.name}`];
			if (draft && action === "confirm") {
				this.render_card(res.change.before || { doctype: change.doctype, name: change.name, status: "Deleted", lines: [] });
			}
			frappe.show_alert({
				message: action === "confirm" ? __("{0} done", [change.name]) : __("Change rejected"),
				indicator: action === "confirm" ? "green" : "gray",
			});
		} catch (e) {
			$card.find(".fa-card-error").text(e.message);
			$card.find(".fa-card-actions .btn").prop("disabled", false);
		}
	}

	// ---- uploads ----------------------------------------------------------

	async add_files(files) {
		for (const file of files) {
			const prepared = file.type.startsWith("image/") ? await this.shrink_image(file) : file;
			this.files.push(prepared);
		}
		this.render_chips();
	}

	// Phone photos are often over the 5 MB image limit; scale them down first.
	async shrink_image(file) {
		try {
			const bitmap = await createImageBitmap(file);
			const scale = Math.min(1, FA_MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
			if (scale === 1 && file.size < 1.5 * 1024 * 1024 && file.type !== "image/heic") return file;
			const canvas = document.createElement("canvas");
			canvas.width = Math.round(bitmap.width * scale);
			canvas.height = Math.round(bitmap.height * scale);
			canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
			const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
			return new File([blob], name, { type: "image/jpeg" });
		} catch (e) {
			return file;
		}
	}

	render_chips() {
		this.$chips.empty();
		this.files.forEach((file, i) => {
			const $chip = $(`<span class="fa-chip"><span></span><button>×</button></span>`).appendTo(this.$chips);
			$chip.find("span").text(file.name);
			$chip.find("button").on("click", () => {
				this.files.splice(i, 1);
				this.render_chips();
			});
		});
		this.update_send();
	}

	// ---- sending ----------------------------------------------------------

	send() {
		const text = this.$input.val().trim();
		if (!text && !this.files.length) return;

		this.$messages.find(".fa-empty").remove();
		const item = { text, files: this.files };
		item.$msg = this.add_user(text, item.files.map((f) => f.name));
		this.files = [];
		this.render_chips();
		this.$input.val("");
		this.autosize();

		if (this.busy) {
			// a reply is still running: hold this message and send it when the reply finishes
			item.$msg.addClass("queued");
			$(`<div class="fa-queued-note">${__("Queued")} · <a href="#">${__("remove")}</a></div>`)
				.appendTo(item.$msg.find(".fa-bubble"))
				.find("a")
				.on("click", (e) => {
					e.preventDefault();
					this.queue = this.queue.filter((x) => x !== item);
					item.$msg.remove();
				});
			this.queue.push(item);
			this.update_send();
			this.scroll();
			return;
		}
		this.dispatch(item);
	}

	// The connection dropped (or the chat was reopened) while the assistant was working. The server finishes the
	// reply on its own and saves it, so check every few seconds and reload the chat once it is done.
	async wait_and_reload(id, keep_busy = false) {
		const was_busy = this.busy;
		this.busy = true;
		this.update_send();
		const $status = $(`<div class="fa-status"><span class="fa-dot"></span><span>${__("Connection dropped. The assistant is still working; the reply will show here when it's done")}…</span></div>`).appendTo(this.$messages);
		this.scroll();
		const queued = this.queue;
		try {
			for (let i = 0; i < 400; i++) { // up to ~20 minutes
				await new Promise((r) => setTimeout(r, 3000));
				if (this.session_id !== id) return; // user opened another chat
				let chat;
				try {
					chat = await this.api(`/sessions/${id}`);
				} catch (e) {
					continue; // still offline: try again
				}
				if (!chat.busy) {
					await this.load(id);
					this.queue = queued; // keep messages queued before the drop and show them again
					for (const item of queued) item.$msg.appendTo(this.$messages);
					return;
				}
			}
			this.add_error(__("The assistant is taking very long. Reopen this chat later to see the reply."));
		} finally {
			$status.remove();
			if (!keep_busy) {
				this.busy = was_busy;
				this.update_send();
				const next = !this.busy && this.queue.shift();
				if (next) {
					next.$msg.removeClass("queued").find(".fa-queued-note").remove();
					next.$msg.appendTo(this.$messages);
					this.dispatch(next);
				}
			}
		}
	}

	async dispatch(item) {
		const form = new FormData();
		form.append("text", item.text);
		if (this.session_id) form.append("session_id", this.session_id);
		for (const file of item.files) form.append("files", file, file.name);

		this.busy = true;
		this.update_send();

		// the status line goes right after this message, before any messages still queued
		const $status = $(`<div class="fa-status"><span class="fa-dot"></span><span>${__("Thinking")}</span></div>`).insertAfter(item.$msg);
		this.scroll();
		let reply = null;

		try {
			const res = await fetch(`${FA_API}/chat`, {
				method: "POST",
				body: form,
				headers: { "X-Frappe-CSRF-Token": frappe.csrf_token },
			});
			if (!res.ok || !res.body) {
				const body = await res.json().catch(() => ({}));
				throw new Error(body.error || __("Request failed ({0})", [res.status]));
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let idx;
				while ((idx = buffer.indexOf("\n\n")) >= 0) {
					const chunk = buffer.slice(0, idx);
					buffer = buffer.slice(idx + 2);
					if (!chunk.startsWith("data: ")) continue;
					const event = JSON.parse(chunk.slice(6));

					if (event.type === "session") {
						this.session_id = event.id;
						localStorage.setItem(FA_STORAGE_KEY, event.id);
					} else if (event.type === "status") {
						$status.find("span:last").text(`${event.text}…`);
					} else if (event.type === "text") {
						if (!reply) reply = this.add_assistant();
						reply.append(event.delta);
						reply.$msg.insertBefore($status);
					} else if (event.type === "draft") {
						this.render_card(event.summary);
						this.cards[`${event.summary.doctype}::${event.summary.name}`].insertBefore($status);
						reply = null; // text after a card starts a new bubble
					} else if (event.type === "change") {
						this.render_change(event.change);
						this.cards[`change::${event.change.id}`].insertBefore($status);
						reply = null;
					} else if (event.type === "error") {
						this.add_error(event.text);
					}
					this.scroll();
				}
			}
		} catch (e) {
			if (this.session_id && !(e instanceof SyntaxError) && !/^Request failed|Still working/.test(e.message)) {
				$status.remove();
				await this.wait_and_reload(this.session_id, true);
			} else this.add_error(e.message);
		} finally {
			$status.remove();
			this.busy = false;
			this.update_send();
			this.scroll();
			const next = this.queue.shift();
			if (next) {
				next.$msg.removeClass("queued").find(".fa-queued-note").remove();
				next.$msg.appendTo(this.$messages); // after this reply
				this.dispatch(next);
			}
		}
	}
}
