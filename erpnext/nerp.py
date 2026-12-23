"""nERP branding: the names, logos and links a site shows.

The look itself is in public/nerp (nerp.css, nerp-web.css, nerp.js) and the wording in
translations/en.csv. apply_branding() runs after install and after every migrate, so a new
copy comes up branded and an upgrade cannot bring the stock names back. It only fills in
branding that is still stock or empty: a logo or name set by the site's owner is left alone.

nERP is based on ERPNext (GPL-3.0) and the Frappe Framework (MIT), © Frappe Technologies
Pvt. Ltd. and contributors. Their notices stay in license.txt, in the source headers and on
the /licences page, which Help > About links to.
"""

import re

import frappe

APP_NAME = "nERP"
LOGO = "/assets/erpnext/nerp/nerp-logo.svg"
ICON = "/assets/erpnext/nerp/nerp-icon.svg"
SUPPORT_URL = "https://12nexus.net/contact"

STOCK_NAMES = {None, "", "Frappe", "ERPNext", "Frappe Framework"}
STOCK_HELP_HOSTS = ("frappe.io", "erpnext.com", "frappeframework.com", "github.com/frappe", "frappe.school")


def apply_branding():
	if frappe.db.get_single_value("System Settings", "app_name") in STOCK_NAMES:
		frappe.db.set_single_value("System Settings", "app_name", APP_NAME)

	website = frappe.get_single("Website Settings")
	if website.app_name in STOCK_NAMES:
		frappe.db.set_single_value("Website Settings", "app_name", APP_NAME)
	if not website.app_logo:
		frappe.db.set_single_value("Website Settings", "app_logo", LOGO)
	if not website.favicon:
		frappe.db.set_single_value("Website Settings", "favicon", ICON)
	if not website.splash_image:
		frappe.db.set_single_value("Website Settings", "splash_image", LOGO)

	# Usage telemetry is removed from the code (12nexus/patches/apply.py); keep the old
	# setting off as well. Adverts for the upstream vendor's other products are off too.
	for field, value in (("enable_telemetry", 0), ("disable_product_suggestion", 1)):
		frappe.db.set_single_value("System Settings", field, value)
		frappe.db.set_default(field, value)

	_help_menu()
	_upstream_docs()
	frappe.clear_cache()


def _upstream_docs():
	"""Drop the links to the upstream manuals from forms, lists and reports."""
	for doctype, field in (("DocType", "documentation"), ("DocField", "documentation_url"), ("Report", "documentation_url")):
		if not frappe.db.has_column(doctype, field):
			continue
		for host in STOCK_HELP_HOSTS:
			frappe.db.set_value(doctype, {field: ("like", f"%{host}%")}, field, "", update_modified=False)

	# Getting-started steps: their videos are the upstream vendor's and load from YouTube.
	for step in frappe.get_all("Onboarding Step", fields=["name", "description", "intro_video_url", "video_url"]):
		description = re.sub(r"\s*See \[[^\]]+\]\(https?://[^)]+\)\.?", "", step.description or "")
		description = re.sub(r"\[([^\]]+)\]\(https?://[^)]+\)", r"\1", description).replace("ERPNext", APP_NAME)
		values = {}
		if description != (step.description or ""):
			values["description"] = description
		for field in ("intro_video_url", "video_url"):
			if step[field] and "youtu" in step[field]:
				values[field] = ""
		if values:
			frappe.db.set_value("Onboarding Step", step.name, values, update_modified=False)


def _help_menu():
	"""Hide the upstream help links and offer 12Nexus support instead."""
	rows = frappe.get_all("Navbar Item", filters={"parentfield": "help_dropdown"}, fields=["name", "route", "hidden"])
	for row in rows:
		if not row.hidden and any(host in (row.route or "") for host in STOCK_HELP_HOSTS):
			frappe.db.set_value("Navbar Item", row.name, "hidden", 1, update_modified=False)
	if not any(row.route == SUPPORT_URL for row in rows):
		settings = frappe.get_single("Navbar Settings")
		settings.append("help_dropdown", {"item_label": "nERP Support", "item_type": "Route", "route": SUPPORT_URL})
		settings.flags.ignore_permissions = True
		settings.save()
