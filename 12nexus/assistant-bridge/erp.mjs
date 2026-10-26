// Calls ERPNext on behalf of the signed-in user by forwarding their session
// cookie and CSRF token, so ERPNext enforces that user's permissions.

const ERP_URL = process.env.ERP_URL || "http://127.0.0.1:8085";

export class ErpError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

function errorMessage(body, status) {
	try {
		if (body._server_messages) {
			const msgs = JSON.parse(body._server_messages).map((m) => {
				try {
					return JSON.parse(m).message;
				} catch {
					return m;
				}
			});
			return msgs.join(" ").replace(/<[^>]+>/g, "");
		}
		if (body.exception) return String(body.exception).split("\n").pop().replace(/<[^>]+>/g, "");
		if (body.message) return String(body.message);
	} catch {
		// fall through
	}
	return `ERPNext returned HTTP ${status}`;
}

export class Erp {
	constructor({ cookie, csrf }) {
		this.cookie = cookie || "";
		this.csrf = csrf || "";
	}

	headers(extra = {}) {
		return {
			Accept: "application/json",
			Cookie: this.cookie,
			"X-Frappe-CSRF-Token": this.csrf,
			...extra,
		};
	}

	async call(method, args = {}, { get = false } = {}) {
		let url = `${ERP_URL}/api/method/${method}`;
		const init = { headers: this.headers() };
		if (get) {
			const qs = new URLSearchParams();
			for (const [k, v] of Object.entries(args)) {
				if (v === undefined || v === null) continue;
				qs.set(k, typeof v === "string" ? v : JSON.stringify(v));
			}
			url += `?${qs}`;
		} else {
			init.method = "POST";
			init.headers["Content-Type"] = "application/json";
			init.body = JSON.stringify(args);
		}
		const res = await fetch(url, init);
		const body = await res.json().catch(() => ({}));
		if (!res.ok || body.exc_type) throw new ErpError(errorMessage(body, res.status), res.status);
		return body.message;
	}

	// Validates the session and CSRF token (POST is CSRF-checked by Frappe).
	async whoami() {
		return this.call("frappe.auth.get_logged_user");
	}

	async uploadFile({ buffer, filename, mime, doctype, name }) {
		const form = new FormData();
		form.append("file", new Blob([buffer], { type: mime }), filename);
		form.append("is_private", "1");
		form.append("doctype", doctype);
		form.append("docname", name);
		const res = await fetch(`${ERP_URL}/api/method/upload_file`, {
			method: "POST",
			headers: this.headers(),
			body: form,
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok || body.exc_type) throw new ErpError(errorMessage(body, res.status), res.status);
		return body.message;
	}
}
