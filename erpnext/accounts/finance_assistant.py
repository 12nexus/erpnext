"""Server API for the Finance Assistant desk page (/app/finance-assistant).

The chat itself runs in a separate service that calls these methods with the
signed-in user's session, so every read and write goes through the normal
ERPNext permission checks and is recorded against that user. Transactions are
only ever created as drafts here; submitting one is a separate call made when
the user presses Post on the draft card. Changes to posted documents (cancel,
modify, delete) are only previewed for the assistant; apply_change runs when
the user presses Confirm on the change card.
"""

import json

import frappe
from frappe import _
from frappe.desk.doctype.tag.tag import add_tag
from frappe.query_builder.functions import Sum
from frappe.utils import flt, getdate, nowdate

from erpnext.accounts.utils import get_fiscal_year

ALLOWED_ROLES = {"Accounts Manager", "Accounts User", "System Manager"}

# Submittable transactions the assistant may prepare as drafts.
DRAFT_DOCTYPES = {"Journal Entry", "Payment Entry", "Purchase Invoice", "Sales Invoice", "Asset"}

# What the user can ask for on a document the assistant did not just draft.
CHANGE_ACTIONS = {"cancel", "modify", "delete"}

# Masters the assistant may create directly (they do not move money).
MASTER_DOCTYPES = {"Supplier", "Customer"}


def _check_access():
	if frappe.session.user == "Guest" or not ALLOWED_ROLES.intersection(frappe.get_roles()):
		frappe.throw(_("Not permitted"), frappe.PermissionError)


def _parse(value):
	if isinstance(value, str):
		value = value.strip()
		if value.startswith(("{", "[")):
			return json.loads(value)
	return value


def _company(company=None):
	return company or frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
		"Global Defaults", "default_company"
	)


@frappe.whitelist()
def context(company=None):
	"""Who is asking, which company, and the chart of accounts the assistant may post to."""
	_check_access()
	company = _company(company)
	currency = frappe.get_cached_value("Company", company, "default_currency")
	today = nowdate()
	try:
		fiscal_year = get_fiscal_year(today, company=company, as_dict=True)
		fy = {"name": fiscal_year.name, "from": str(fiscal_year.year_start_date), "to": str(fiscal_year.year_end_date)}
	except Exception:
		fy = None

	accounts = frappe.get_all(
		"Account",
		filters={"company": company, "is_group": 0, "disabled": 0},
		fields=["name", "root_type", "account_type", "parent_account", "balance_must_be", "account_currency"],
		order_by="lft",
	)
	cost_centers = frappe.get_all(
		"Cost Center", filters={"company": company, "is_group": 0, "disabled": 0}, pluck="name"
	)
	return {
		"user": frappe.session.user,
		"full_name": frappe.utils.get_fullname(frappe.session.user),
		"company": company,
		"currency": currency,
		"today": today,
		"fiscal_year": fy,
		"accounts": accounts,
		"cost_centers": cost_centers,
		"money_accounts": account_balances(company=company, account_type="Bank,Cash"),
	}


@frappe.whitelist()
def account_balances(as_of=None, company=None, accounts=None, root_type=None, account_type=None):
	"""Closing balance (debit minus credit, company currency) of leaf accounts on a date."""
	_check_access()
	company = _company(company)
	as_of = getdate(as_of or nowdate())
	accounts = _parse(accounts)

	filters = {"company": company, "is_group": 0}
	if accounts:
		filters["name"] = ["in", accounts if isinstance(accounts, list) else [accounts]]
	if root_type:
		filters["root_type"] = ["in", root_type.split(",")]
	if account_type:
		filters["account_type"] = ["in", account_type.split(",")]
	names = frappe.get_list("Account", filters=filters, pluck="name", order_by="lft")
	if not names:
		return []

	gle = frappe.qb.DocType("GL Entry")
	totals = dict(
		frappe.qb.from_(gle)
		.select(gle.account, Sum(gle.debit - gle.credit))
		.where(
			(gle.company == company)
			& (gle.is_cancelled == 0)
			& (gle.posting_date <= as_of)
			& (gle.account.isin(names))
		)
		.groupby(gle.account)
		.run()
	)
	meta = {
		a.name: a
		for a in frappe.get_all(
			"Account", filters={"name": ["in", names]}, fields=["name", "root_type", "account_type"]
		)
	}
	return [
		{
			"account": name,
			"root_type": meta[name].root_type,
			"account_type": meta[name].account_type,
			"balance": flt(totals.get(name), 2),
		}
		for name in names
	]


@frappe.whitelist(methods=["POST"])
def create_draft(doc):
	"""Insert a transaction as a draft (or a party master) and return its summary."""
	_check_access()
	doc = _parse(doc)
	doctype = doc.get("doctype")
	if doctype not in DRAFT_DOCTYPES | MASTER_DOCTYPES:
		frappe.throw(_("The assistant cannot create {0} documents").format(doctype))

	doc.pop("docstatus", None)
	doc.pop("name", None)
	if doctype in DRAFT_DOCTYPES:
		doc.setdefault("company", _company())

	new_doc = frappe.get_doc(doc)
	new_doc.insert()
	return summarize(new_doc.doctype, new_doc.name)


@frappe.whitelist(methods=["POST"])
def update_draft(doctype, name, changes):
	"""Apply field changes (child tables are replaced as a whole) to a draft."""
	_check_access()
	if doctype not in DRAFT_DOCTYPES:
		frappe.throw(_("Only assistant transaction drafts can be updated here"))
	doc = frappe.get_doc(doctype, name)
	if doc.docstatus != 0:
		frappe.throw(_("{0} {1} is already submitted; post a correcting entry instead").format(doctype, name))
	changes = _parse(changes)
	changes.pop("docstatus", None)
	changes.pop("name", None)
	doc.update(changes)
	doc.save()
	return summarize(doctype, name)


@frappe.whitelist(methods=["POST"])
def submit_draft(doctype, name):
	"""Post a draft. Called from the Post button on a draft card, never by the model."""
	_check_access()
	if doctype not in DRAFT_DOCTYPES:
		frappe.throw(_("Cannot submit {0} from the assistant").format(doctype))
	doc = frappe.get_doc(doctype, name)
	if doc.docstatus != 0:
		frappe.throw(_("{0} {1} is not a draft").format(doctype, name))
	doc.submit()
	return summarize(doctype, name)


@frappe.whitelist(methods=["POST"])
def discard_draft(doctype, name):
	"""Delete a draft the user rejected."""
	_check_access()
	if doctype not in DRAFT_DOCTYPES:
		frappe.throw(_("Cannot discard {0} from the assistant").format(doctype))
	if frappe.db.get_value(doctype, name, "docstatus") != 0:
		frappe.throw(_("{0} {1} is not a draft").format(doctype, name))
	frappe.delete_doc(doctype, name)
	return {"doctype": doctype, "name": name, "deleted": True}


def _changeable(action, doctype, name):
	if action not in CHANGE_ACTIONS:
		frappe.throw(_("Unknown change {0}").format(action))
	if doctype not in DRAFT_DOCTYPES:
		frappe.throw(_("The assistant cannot change {0} documents").format(doctype))
	doc = frappe.get_doc(doctype, name)
	if action == "cancel" and doc.docstatus != 1:
		frappe.throw(_("{0} {1} is not posted, so there is nothing to cancel").format(doctype, name))
	if action == "modify" and doc.docstatus == 0:
		frappe.throw(_("{0} {1} is still a draft; update the draft instead").format(doctype, name))
	return doc


def _amended_copy(doc, changes):
	"""Corrected copy of a cancelled document, named <name>-1 by ERPNext and carrying its tags."""
	new = frappe.copy_doc(doc)
	new.amended_from = doc.name
	changes = _parse(changes) or {}
	for field in ("docstatus", "name", "amended_from", "doctype"):
		changes.pop(field, None)
	new.update(changes)
	new.insert()
	for tag in frappe.get_all("Tag Link", filters={"document_type": doc.doctype, "document_name": doc.name}, pluck="tag"):
		add_tag(tag, new.doctype, new.name)
	return new


def _delete(doc):
	"""Delete a document, cancelling it first if posted, together with its ledger rows."""
	if doc.docstatus == 1:
		doc.cancel()
	# ERPNext only removes cancelled GL/payment ledger rows on delete when this
	# setting is on; turn it on for this delete only (same transaction).
	setting = frappe.db.get_single_value("Accounts Settings", "delete_linked_ledger_entries")
	if not setting:
		frappe.db.set_single_value("Accounts Settings", "delete_linked_ledger_entries", 1)
	frappe.delete_doc(doc.doctype, doc.name)
	if not setting:
		frappe.db.set_single_value("Accounts Settings", "delete_linked_ledger_entries", 0)


@frappe.whitelist(methods=["POST"])
def preview_change(action, doctype, name, changes=None):
	"""Check that a cancel/modify/delete can be done and show what it would look like. Writes nothing."""
	_check_access()
	doc = _changeable(action, doctype, name)
	out = {"action": action, "doctype": doctype, "name": name, "before": summarize(doctype, name)}
	try:
		if action == "modify":
			if doc.docstatus == 1:
				doc.cancel()
			new = _amended_copy(doc, changes)
			new.submit()
			out["after"] = summarize(new.doctype, new.name)
		elif action == "delete":
			_delete(frappe.get_doc(doctype, name))
		else:
			doc.cancel()
	finally:
		# Every check above really ran; undo all of it.
		frappe.db.rollback()
	return out


@frappe.whitelist(methods=["POST"])
def apply_change(action, doctype, name, changes=None):
	"""Cancel, modify (cancel + post a corrected copy) or delete. Called from the Confirm button, never by the model."""
	_check_access()
	doc = _changeable(action, doctype, name)
	out = {"action": action, "doctype": doctype, "name": name}
	if action == "cancel":
		doc.cancel()
		out["before"] = summarize(doctype, name)
	elif action == "modify":
		if doc.docstatus == 1:
			doc.cancel()
		new = _amended_copy(doc, changes)
		new.submit()
		out["before"] = summarize(doctype, name)
		out["after"] = summarize(new.doctype, new.name)
	else:
		_delete(doc)
	return out


# Documents whose Branch tag (accounting dimension) the assistant may set, posted or draft.
BRANCH_DOCTYPES = {"Journal Entry": "accounts", "Payment Entry": None, "Purchase Invoice": "items", "Sales Invoice": "items"}


@frappe.whitelist(methods=["POST"])
def set_branch(doctype, name, branch=None, accounts=None):
	"""Set (or clear) the Branch tag on a document and its ledger rows. Only the tag changes, never amounts or
	accounts, so it is allowed on posted documents. accounts: only tag the lines / ledger rows for these accounts."""
	_check_access()
	if doctype not in BRANCH_DOCTYPES:
		frappe.throw(_("Branch can only be set on {0}").format(", ".join(BRANCH_DOCTYPES)))
	if branch and not frappe.db.exists("Branch", branch):
		frappe.throw(_("No branch named {0}. Branches: {1}").format(branch, ", ".join(frappe.get_all("Branch", pluck="name"))))
	if not frappe.get_meta("GL Entry").has_field("branch"):
		frappe.throw(_("The Branch accounting dimension is not set up"))
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("read")
	accounts = set(_parse(accounts) or [])
	branch = branch or None

	lines = 0
	table = BRANCH_DOCTYPES[doctype]
	if table:
		for row in doc.get(table):
			account = row.get("account") or row.get("expense_account") or row.get("income_account")
			if accounts and account not in accounts:
				continue
			frappe.db.set_value(row.doctype, row.name, "branch", branch, update_modified=False)
			lines += 1
	if frappe.get_meta(doctype).has_field("branch") and (not table or not accounts):
		frappe.db.set_value(doctype, name, "branch", branch, update_modified=False)

	gl = frappe.qb.DocType("GL Entry")
	q = frappe.qb.update(gl).set(gl.branch, branch).where((gl.voucher_type == doctype) & (gl.voucher_no == name))
	if accounts:
		q = q.where(gl.account.isin(list(accounts)))
	q.run()
	gl_rows = frappe.db.count("GL Entry", {"voucher_type": doctype, "voucher_no": name, "branch": branch or ("is", "not set"),
		**({"account": ("in", list(accounts))} if accounts else {})})
	doc.add_comment("Info", _("Branch set to {0} by the Finance Assistant{1}").format(
		branch or _("(none)"), f" ({', '.join(sorted(accounts))})" if accounts else ""))
	return {"doctype": doctype, "name": name, "branch": branch, "lines_tagged": lines, "ledger_rows": gl_rows}


@frappe.whitelist()
def summarize(doctype, name):
	"""Compact, display-ready view of a transaction for the draft card."""
	_check_access()
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("read")
	out = {
		"doctype": doctype,
		"name": doc.name,
		"docstatus": doc.docstatus,
		"status": {0: "Draft", 1: "Posted", 2: "Cancelled"}.get(doc.docstatus),
		"posting_date": str(doc.get("posting_date") or doc.get("transaction_date") or doc.get("purchase_date") or ""),
		"remark": doc.get("user_remark") or doc.get("remarks") or "",
		"lines": [],
	}
	if doctype == "Journal Entry":
		out["reference"] = doc.cheque_no or ""
		out["lines"] = [
			{
				"account": row.account,
				"party": row.party or "",
				"debit": flt(row.debit_in_account_currency),
				"credit": flt(row.credit_in_account_currency),
			}
			for row in doc.accounts
		]
		out["total"] = flt(doc.total_debit)
	elif doctype == "Payment Entry":
		out["reference"] = doc.reference_no or ""
		out["party"] = doc.party or ""
		out["lines"] = [
			{"account": doc.paid_to, "party": "", "debit": flt(doc.received_amount), "credit": 0},
			{"account": doc.paid_from, "party": doc.party or "", "debit": 0, "credit": flt(doc.paid_amount)},
		]
		out["total"] = flt(doc.paid_amount)
	elif doctype in ("Purchase Invoice", "Sales Invoice"):
		out["party"] = doc.get("supplier") or doc.get("customer")
		out["reference"] = doc.get("bill_no") or doc.get("po_no") or ""
		out["lines"] = [
			{
				"item": row.item_name or row.item_code,
				"account": row.get("expense_account") or row.get("income_account"),
				"qty": flt(row.qty),
				"amount": flt(row.amount),
			}
			for row in doc.items
		]
		out["taxes"] = flt(doc.total_taxes_and_charges)
		out["total"] = flt(doc.grand_total)
		out["outstanding"] = flt(doc.outstanding_amount)
	elif doctype == "Asset":
		book = doc.finance_books[0] if doc.get("finance_books") else None
		plan = (
			_("{0}, {1} depreciations from {2}").format(
				book.depreciation_method, book.total_number_of_depreciations, book.depreciation_start_date
			)
			if doc.calculate_depreciation and book
			else _("No depreciation")
		)
		out["party"] = doc.asset_category
		out["reference"] = doc.location or ""
		out["lines"] = [
			{"item": doc.asset_name, "account": plan, "qty": flt(doc.asset_quantity), "amount": flt(doc.net_purchase_amount)}
		]
		out["total"] = flt(doc.net_purchase_amount)
	elif doctype in MASTER_DOCTYPES:
		out["status"] = "Created"
	out["currency"] = doc.get("currency") or frappe.get_cached_value(
		"Company", doc.get("company") or _company(), "default_currency"
	)
	return out
